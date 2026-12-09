import { env, pipeline } from '@huggingface/transformers';
import {
  SEMANTIC_MODEL,
  chunkMessages,
  rankSemanticResults,
} from './semantic-search.js';
import { prepareModelChunks } from './semantic-chunking.js';
import { buildLengthBatches, deduplicateTextEntries, extractNormalizedRows } from './semantic-batching.js';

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
const BATCH_OPTIONS = Object.freeze({ maxBatchSize: 8, maxBatchTokens: 1024 });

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

async function embedPreparedChunks(prepared, id, operationGeneration, metrics) {
  const { entries: unique, byText: uniqueByText } = deduplicateTextEntries(prepared);
  const batches = buildLengthBatches(unique.map((entry) => ({
    ...entry,
    tokenCount: metrics.tokenCounter.count(entry.text),
  })), BATCH_OPTIONS);
  const uniqueVectors = [];
  let processed = 0;
  let firstEmbeddingMs = 0;
  const embeddingStarted = performance.now();
  for (const batch of batches) {
    ensureActive(id, operationGeneration);
    const batchStarted = performance.now();
    const output = await extractor(batch.map((entry) => entry.text), { pooling: 'mean', normalize: true });
    const rows = extractNormalizedRows(output, batch.length, SEMANTIC_MODEL.dimensions);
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
  const output = await extractor(String(text || ''), { pooling: 'mean', normalize: true });
  ensureActive(id, operationGeneration);
  return extractNormalizedRows(output, 1, SEMANTIC_MODEL.dimensions)[0];
}

async function loadModel(id, operationGeneration) {
  ensureActive(id, operationGeneration);
  if (extractor) return { ...SEMANTIC_MODEL, cached: true, load_ms: 0 };
  const started = performance.now();
  progress(id, 'model', 0, `Downloading approximately ${Math.ceil(SEMANTIC_MODEL.maxWeightBytes / 1e6)} MB of public model weights plus tokenizer files…`);
  extractor = await pipeline('feature-extraction', SEMANTIC_MODEL.id, {
    revision: SEMANTIC_MODEL.revision,
    dtype: SEMANTIC_MODEL.dtype,
    device: 'wasm',
    progress_callback: (event) => {
      const total = Number(event.total) || SEMANTIC_MODEL.maxWeightBytes;
      const loaded = Number(event.loaded) || 0;
      const value = Math.max(0, Math.min(100, total ? (loaded / total) * 100 : 0));
      progress(id, 'model', value, event.file || 'model files');
    },
  });
  ensureActive(id, operationGeneration);
  // Keep the app's budget explicit even if a future tokenizer config changes.
  if (extractor.tokenizer) extractor.tokenizer.model_max_length = SEMANTIC_MODEL.maxInputTokens;
  return { ...SEMANTIC_MODEL, cached: false, load_ms: Math.round(performance.now() - started) };
}

function yieldToWorker() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function prepareChunksCooperatively(rawChunks, tokenCounter, id, operationGeneration) {
  const prepared = [];
  for (let index = 0; index < rawChunks.length; index += 1) {
    ensureActive(id, operationGeneration);
    const pieces = prepareModelChunks([rawChunks[index]], tokenCounter, SEMANTIC_MODEL.maxInputTokens);
    prepared.push(...pieces);
    if (index % 16 === 15) await yieldToWorker();
  }
  return prepared;
}

async function buildIndex(id, messages, operationGeneration) {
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
  const nextVectors = await embedPreparedChunks(nextChunks, id, operationGeneration, metrics);
  ensureActive(id, operationGeneration);
  chunks = nextChunks;
  vectors = nextVectors;
  const indexMs = Math.round(performance.now() - started);
  return {
    chunks: chunks.length,
    messages: new Set(chunks.flatMap((chunk) => chunk.message_ids)).size,
    index_ms: indexMs,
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
    if (type === 'load') response(id, true, await enqueueOperation(id, (operationGeneration) => loadModel(id, operationGeneration)));
    else if (type === 'index') response(id, true, await enqueueOperation(id, (operationGeneration) => buildIndex(id, event.data.messages || [], operationGeneration)));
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
