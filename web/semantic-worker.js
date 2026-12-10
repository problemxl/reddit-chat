import { env, pipeline } from '@huggingface/transformers';
import {
  SEMANTIC_GPU_MODEL,
  SEMANTIC_GPU_Q8_MODEL,
  SEMANTIC_MODEL,
  chunkMessages,
  rankSemanticResults,
} from './semantic-search.js';
import { prepareModelChunks } from './semantic-chunking.js';
import { buildLengthBatches, deduplicateTextEntries, extractNormalizedRows } from './semantic-batching.js';
import { adapterDetails, normalizeBackendMode, probeWebGPU } from './semantic-backend.js';

// This worker is the only code path that can contact the public model host.
// It receives synthetic/plain message text from the page and never uploads it.
env.allowLocalModels = false;
env.allowRemoteModels = true;
env.useFS = false;
env.useFSCache = false;
env.useBrowserCache = true;
env.remoteHost = 'https://huggingface.co/';
env.remotePathTemplate = '{model}/resolve/{revision}/';
env.backends.onnx.wasm.numThreads = 1;
env.backends.onnx.wasm.wasmPaths = new URL('./transformers/', import.meta.url).href;

let extractor;
let chunks = [];
let vectors = [];
let generation = 0;
let operationQueue = Promise.resolve();
const cancelled = new Set();
const CPU_BATCH_OPTIONS = Object.freeze({ maxBatchSize: 8, maxBatchTokens: 1024 });
// GPU batches are intentionally larger, but remain token bounded so a long
// passage cannot turn an opt-in GPU into an unbounded allocation.
const GPU_BATCH_OPTIONS = Object.freeze({ maxBatchSize: 32, maxBatchTokens: 4096 });
let backendState = {
  requested: 'auto',
  selected: 'wasm',
  model: SEMANTIC_MODEL,
  adapter: null,
  adapterInfo: null,
  fallbackReason: '',
  smokeMs: 0,
  deviceLost: null,
};

function response(id, ok, data, error = '') {
  self.postMessage({ id, ok, ...(ok ? { data } : { error }) });
}

function progress(id, stage, value, detail = '') {
  self.postMessage({ id, type: 'progress', stage, progress: value, detail });
}

function canceled(id, operationGeneration = generation) {
  return cancelled.has(id) || operationGeneration !== generation;
}

function cancellationError() {
  return new Error('Meaning operation canceled');
}

function ensureActive(id, operationGeneration) {
  if (canceled(id, operationGeneration)) throw cancellationError();
}

function backendInfo() {
  return {
    requested: backendState.requested,
    selected: backendState.selected,
    model: backendState.model,
    adapter: backendState.adapterInfo,
    fallback_reason: backendState.fallbackReason || '',
    smoke_ms: Math.round(backendState.smokeMs || 0),
    device_lost: backendState.deviceLost || '',
  };
}

async function disposeExtractor(candidate = extractor) {
  try { await candidate?.dispose?.(); } catch { /* release is best effort */ }
  if (candidate === extractor) extractor = null;
}

function modelForMode(mode) {
  if (mode === 'webgpu-fp16') return SEMANTIC_GPU_MODEL;
  if (mode === 'webgpu' || mode === 'auto') return SEMANTIC_GPU_Q8_MODEL;
  return SEMANTIC_MODEL;
}

function requestedUsesGpu(mode) {
  return mode === 'auto' || mode === 'webgpu' || mode === 'webgpu-fp16';
}

async function createPipeline(model, id, operationGeneration, label = 'model') {
  ensureActive(id, operationGeneration);
  progress(id, 'model', 0, `Downloading approximately ${Math.ceil(model.maxWeightBytes / 1e6)} MB of ${model.dtype} public model weights plus tokenizer files for ${label}…`);
  const candidate = await pipeline('feature-extraction', model.id, {
    revision: model.revision,
    dtype: model.dtype,
    device: model.device,
    progress_callback: (event) => {
      const total = Number(event.total) || model.maxWeightBytes;
      const loaded = Number(event.loaded) || 0;
      const value = Math.max(0, Math.min(100, total ? (loaded / total) * 100 : 0));
      progress(id, 'model', value, event.file || 'model files');
    },
  });
  ensureActive(id, operationGeneration);
  if (candidate.tokenizer) candidate.tokenizer.model_max_length = model.maxInputTokens;
  return candidate;
}

async function smokeTest(candidate, model, id, operationGeneration) {
  const started = performance.now();
  const output = await candidate('Local meaning-search backend smoke test.', { pooling: 'mean', normalize: true });
  ensureActive(id, operationGeneration);
  extractNormalizedRows(output, 1, model.dimensions);
  return performance.now() - started;
}

function watchGpuDevice(device, id) {
  if (!device?.lost?.then) return;
  device.lost.then((info) => {
    backendState.deviceLost = String(info?.message || info?.reason || 'WebGPU device was lost');
    if (!canceled(id)) progress(id, 'backend', 0, `${backendState.deviceLost}; future work will fall back to WASM CPU.`);
  }).catch(() => undefined);
}

async function loadWasmFallback(id, operationGeneration, reason = '') {
  ensureActive(id, operationGeneration);
  await disposeExtractor();
  const model = SEMANTIC_MODEL;
  const candidate = await createPipeline(model, id, operationGeneration, 'WASM CPU fallback');
  const smokeMs = await smokeTest(candidate, model, id, operationGeneration);
  extractor = candidate;
  backendState = {
    ...backendState,
    selected: 'wasm',
    model,
    adapter: null,
    adapterInfo: backendState.adapterInfo,
    fallbackReason: reason || backendState.fallbackReason,
    deviceLost: backendState.deviceLost,
    smokeMs,
  };
  return extractor;
}

async function loadGpuModel(mode, id, operationGeneration) {
  const probe = await probeWebGPU(self);
  if (!probe.available) throw new Error(probe.reason || 'WebGPU is unavailable');
  const model = modelForMode(mode);
  env.backends.onnx.webgpu.adapter = probe.adapter;
  let candidate;
  try {
    candidate = await createPipeline(model, id, operationGeneration, 'WebGPU');
    const smokeMs = await smokeTest(candidate, model, id, operationGeneration);
    extractor = candidate;
    backendState = {
      requested: mode,
      selected: 'webgpu',
      model,
      adapter: probe.adapter,
      adapterInfo: probe.details || adapterDetails(probe.adapter),
      fallbackReason: '',
      smokeMs,
      deviceLost: null,
    };
    const gpuDevice = await env.backends.onnx.webgpu.device;
    watchGpuDevice(gpuDevice, id);
    return extractor;
  } catch (error) {
    await disposeExtractor(candidate);
    throw error;
  }
}

async function runExtractor(input, options, id, operationGeneration) {
  ensureActive(id, operationGeneration);
  if (backendState.selected === 'webgpu' && backendState.deviceLost) {
    await loadWasmFallback(id, operationGeneration, backendState.deviceLost);
  }
  try {
    return await extractor(input, options);
  } catch (error) {
    if (backendState.selected !== 'webgpu') throw error;
    const reason = `WebGPU inference failed: ${error?.message || error}`;
    await loadWasmFallback(id, operationGeneration, reason);
    return extractor(input, options);
  }
}

function batchOptions(options = {}) {
  const gpu = backendState.selected === 'webgpu';
  const defaults = gpu ? GPU_BATCH_OPTIONS : CPU_BATCH_OPTIONS;
  const requestedSize = Number(options.batchSize ?? options.batch_size);
  return {
    maxBatchSize: Number.isFinite(requestedSize) && requestedSize > 0
      ? Math.min(64, Math.floor(requestedSize)) : defaults.maxBatchSize,
    maxBatchTokens: gpu ? GPU_BATCH_OPTIONS.maxBatchTokens : CPU_BATCH_OPTIONS.maxBatchTokens,
  };
}

function createTokenCounter(metrics) {
  const cache = new Map();
  return {
    count(value) {
      const text = String(value || '');
      const cached = cache.get(text);
      if (cached !== undefined) {
        metrics.token_count_cache_hits += 1;
        return cached;
      }
      const encoded = extractor.tokenizer(text, {
        padding: false,
        truncation: false,
        return_tensor: false,
      });
      const ids = encoded?.input_ids;
      const list = ids?.tolist?.();
      let count = 0;
      if (Array.isArray(ids)) {
        count = ids.length;
      } else {
        count = Number(ids?.data?.length || (Array.isArray(list) ? list.flat(Infinity).length : 0));
      }
      cache.set(text, count);
      metrics.token_count_calls += 1;
      return count;
    },
  };
}

async function embedPreparedChunks(prepared, id, operationGeneration, metrics, options = {}) {
  const { entries: unique, byText: uniqueByText } = deduplicateTextEntries(prepared);
  const batches = buildLengthBatches(unique.map((entry) => ({
    ...entry,
    tokenCount: metrics.tokenCounter.count(entry.text),
  })), batchOptions(options));
  const uniqueVectors = [];
  let processed = 0;
  let firstEmbeddingMs = 0;
  const embeddingStarted = performance.now();
  for (const batch of batches) {
    ensureActive(id, operationGeneration);
    const batchStarted = performance.now();
    const output = await runExtractor(batch.map((entry) => entry.text), { pooling: 'mean', normalize: true }, id, operationGeneration);
    const rows = extractNormalizedRows(output, batch.length, backendState.model.dimensions);
    const elapsed = performance.now() - batchStarted;
    if (!firstEmbeddingMs) firstEmbeddingMs = elapsed;
    metrics.embedding_batches += 1;
    for (let index = 0; index < batch.length; index += 1) uniqueVectors[batch[index].index] = rows[index];
    processed += batch.reduce((total, entry) => total + entry.occurrences, 0);
    progress(id, 'index', (processed / Math.max(1, prepared.length)) * 100, `${processed} of ${prepared.length} passages · batch ${metrics.embedding_batches}`);
    ensureActive(id, operationGeneration);
  }
  metrics.embedding_ms = Math.round(performance.now() - embeddingStarted);
  metrics.first_embedding_ms = Math.round(firstEmbeddingMs);
  metrics.unique_texts = unique.length;
  metrics.duplicate_chunks = prepared.length - unique.length;
  return prepared.map((chunk) => uniqueVectors[uniqueByText.get(String(chunk.text || '')).index]);
}

async function embedQuery(text, id, operationGeneration) {
  ensureActive(id, operationGeneration);
  const output = await runExtractor(String(text || ''), { pooling: 'mean', normalize: true }, id, operationGeneration);
  ensureActive(id, operationGeneration);
  return extractNormalizedRows(output, 1, backendState.model.dimensions)[0];
}

async function loadModel(id, operationGeneration, requestedMode = 'auto') {
  ensureActive(id, operationGeneration);
  const mode = normalizeBackendMode(requestedMode);
  if (extractor && mode === 'auto' && backendState.selected === 'wasm' && backendState.fallbackReason) {
    backendState = { ...backendState, requested: mode };
    return { ...backendState.model, ...backendInfo(), cached: true, load_ms: 0 };
  }
  const desiredModel = modelForMode(mode);
  if (extractor && backendState.model.device === desiredModel.device && backendState.model.dtype === desiredModel.dtype) {
    backendState = {
      ...backendState,
      requested: mode,
      fallbackReason: mode === 'wasm' ? '' : backendState.fallbackReason,
    };
    return { ...backendState.model, ...backendInfo(), cached: true, load_ms: 0 };
  }
  if (extractor) await disposeExtractor();
  const started = performance.now();
  backendState = { ...backendState, requested: mode, fallbackReason: '', deviceLost: null };
  if (mode === 'wasm' || requestedUsesGpu(mode)) {
    if (requestedUsesGpu(mode)) {
      try {
        await loadGpuModel(mode, id, operationGeneration);
      } catch (error) {
        if (canceled(id, operationGeneration)) throw error;
        const reason = `WebGPU setup failed: ${error?.message || error}`;
        progress(id, 'backend', 0, `${reason}; using WASM CPU fallback with the pinned q8 model.`);
        await loadWasmFallback(id, operationGeneration, reason);
      }
    } else {
      await loadWasmFallback(id, operationGeneration);
    }
  }
  ensureActive(id, operationGeneration);
  return {
    ...backendState.model,
    ...backendInfo(),
    cached: false,
    load_ms: Math.round(performance.now() - started),
  };
}

function yieldToWorker() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function prepareChunksCooperatively(rawChunks, tokenCounter, id, operationGeneration) {
  const prepared = [];
  for (let index = 0; index < rawChunks.length; index += 1) {
    ensureActive(id, operationGeneration);
    const pieces = prepareModelChunks([rawChunks[index]], tokenCounter, backendState.model.maxInputTokens);
    prepared.push(...pieces);
    if (index % 16 === 15) await yieldToWorker();
  }
  return prepared;
}

async function buildIndex(id, messages, operationGeneration, options = {}) {
  ensureActive(id, operationGeneration);
  const started = performance.now();
  const metrics = {
    raw_chunks: 0,
    prepared_chunks: 0,
    token_count_calls: 0,
    token_count_cache_hits: 0,
    embedding_batches: 0,
    unique_texts: 0,
    duplicate_chunks: 0,
    chunk_ms: 0,
    model_chunk_ms: 0,
    embedding_ms: 0,
    first_embedding_ms: 0,
  };
  const rawStarted = performance.now();
  const rawChunks = chunkMessages(messages);
  metrics.raw_chunks = rawChunks.length;
  metrics.chunk_ms = Math.round(performance.now() - rawStarted);
  const tokenCounter = createTokenCounter(metrics);
  metrics.tokenCounter = tokenCounter;
  const modelChunkStarted = performance.now();
  const nextChunks = await prepareChunksCooperatively(rawChunks, tokenCounter.count, id, operationGeneration);
  metrics.prepared_chunks = nextChunks.length;
  metrics.model_chunk_ms = Math.round(performance.now() - modelChunkStarted);
  ensureActive(id, operationGeneration);
  progress(id, 'index', 0, `Prepared ${nextChunks.length} passages from ${messages.length} messages; batching embeddings…`);
  const nextVectors = await embedPreparedChunks(nextChunks, id, operationGeneration, metrics, options);
  ensureActive(id, operationGeneration);
  chunks = nextChunks;
  vectors = nextVectors;
  const indexMs = Math.round(performance.now() - started);
  return {
    chunks: chunks.length,
    messages: new Set(chunks.flatMap((chunk) => chunk.message_ids)).size,
    index_ms: indexMs,
    backend: backendInfo(),
    timings: {
      chunk_ms: metrics.chunk_ms,
      model_chunk_ms: metrics.model_chunk_ms,
      embedding_ms: metrics.embedding_ms,
      first_embedding_ms: metrics.first_embedding_ms,
      index_ms: indexMs,
    },
    counts: {
      raw_chunks: metrics.raw_chunks,
      prepared_chunks: metrics.prepared_chunks,
      unique_texts: metrics.unique_texts,
      duplicate_chunks: metrics.duplicate_chunks,
      embedding_batches: metrics.embedding_batches,
      token_count_calls: metrics.token_count_calls,
      token_count_cache_hits: metrics.token_count_cache_hits,
    },
  };
}

async function query(id, queryText, filters, options, operationGeneration) {
  if (!extractor || !vectors.length) throw new Error('Meaning index is not ready');
  const embeddingStarted = performance.now();
  const vector = await embedQuery(queryText, id, operationGeneration);
  const queryEmbedMs = Math.round(performance.now() - embeddingStarted);
  ensureActive(id, operationGeneration);
  const rankStarted = performance.now();
  const result = rankSemanticResults(chunks, vectors, vector, filters, options);
  const rankMs = Math.round(performance.now() - rankStarted);
  return {
    ...result,
    backend: backendInfo(),
    timings: {
      query_embed_ms: queryEmbedMs,
      rank_ms: rankMs,
      query_ms: queryEmbedMs + rankMs,
    },
  };
}

function enqueueOperation(id, operation) {
  const operationGeneration = generation;
  const run = operationQueue.then(async () => {
    ensureActive(id, operationGeneration);
    return operation(operationGeneration);
  });
  operationQueue = run.catch(() => undefined);
  return run;
}

self.addEventListener('message', async (event) => {
  const { id, type } = event.data || {};
  if (type === 'cancel') {
    if (id) cancelled.add(id);
    generation += 1;
    return;
  }
  try {
    if (type === 'load') response(id, true, await enqueueOperation(id, (operationGeneration) => loadModel(id, operationGeneration, event.data.backendMode)));
    else if (type === 'index') response(id, true, await enqueueOperation(id, (operationGeneration) => buildIndex(id, event.data.messages || [], operationGeneration, event.data.options || {})));
    else if (type === 'query') response(id, true, await enqueueOperation(id, (operationGeneration) => query(id, event.data.query, event.data.filters, event.data.options, operationGeneration)));
    else if (type === 'clear') {
      generation += 1;
      chunks = [];
      vectors = [];
      response(id, true, { cleared: true });
    } else throw new Error('Unknown meaning-search operation');
  } catch (error) {
    response(id, false, null, error.message || 'Meaning search failed');
  } finally {
    cancelled.delete(id);
  }
});
