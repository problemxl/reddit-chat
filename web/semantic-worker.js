import { env, pipeline } from '@huggingface/transformers';
import {
  SEMANTIC_MODEL,
  chunkMessages,
  normalizeVector,
  rankSemanticResults,
} from './semantic-search.js';
import { prepareModelChunks } from './semantic-chunking.js';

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
const cancelled = new Set();

function response(id, ok, data, error = '') {
  self.postMessage({ id, ok, ...(ok ? { data } : { error }) });
}

function progress(id, stage, value, detail = '') {
  self.postMessage({ id, type: 'progress', stage, progress: value, detail });
}

function canceled(id) {
  return cancelled.has(id);
}

function outputVector(output) {
  const data = output?.data || output?.tolist?.()?.[0] || [];
  return normalizeVector(data);
}

function tokenCount(text) {
  const encoded = extractor.tokenizer(String(text || ''), { padding: false, truncation: false });
  const ids = encoded?.input_ids;
  return Number(ids?.data?.length || ids?.tolist?.()?.flat?.().length || 0);
}


async function embed(text, id) {
  if (canceled(id)) throw new Error('Meaning index canceled');
  // The chunker bounds input to an explicit 256-token budget in the model
  // configuration. Transformers.js also applies tokenizer truncation to the
  // model's declared limit as a final safety boundary.
  const output = await extractor(String(text || ''), { pooling: 'mean', normalize: true });
  if (canceled(id)) throw new Error('Meaning index canceled');
  return outputVector(output);
}

async function loadModel(id) {
  if (extractor) return { ...SEMANTIC_MODEL, cached: true };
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
  // Keep the app's budget explicit even if a future tokenizer config changes.
  if (extractor.tokenizer) extractor.tokenizer.model_max_length = SEMANTIC_MODEL.maxInputTokens;
  return { ...SEMANTIC_MODEL, cached: false, load_ms: Math.round(performance.now() - started) };
}

async function buildIndex(id, messages) {
  const localGeneration = generation;
  const started = performance.now();
  const nextChunks = prepareModelChunks(chunkMessages(messages), tokenCount, SEMANTIC_MODEL.maxInputTokens);
  const nextVectors = [];
  for (let index = 0; index < nextChunks.length; index += 1) {
    if (localGeneration !== generation || canceled(id)) throw new Error('Meaning index canceled');
    nextVectors.push(await embed(nextChunks[index].text, id));
    if (index === 0 || index + 1 === nextChunks.length || index % 4 === 0) {
      progress(id, 'index', ((index + 1) / Math.max(1, nextChunks.length)) * 100, `${index + 1} of ${nextChunks.length} passages`);
    }
  }
  if (localGeneration !== generation || canceled(id)) throw new Error('Meaning index canceled');
  chunks = nextChunks;
  vectors = nextVectors;
  return {
    chunks: chunks.length,
    messages: new Set(chunks.flatMap((chunk) => chunk.message_ids)).size,
    index_ms: Math.round(performance.now() - started),
  };
}

async function query(id, queryText, filters, options) {
  if (!extractor || !vectors.length) throw new Error('Meaning index is not ready');
  const vector = await embed(queryText, id);
  return rankSemanticResults(chunks, vectors, vector, filters, options);
}

self.addEventListener('message', async (event) => {
  const { id, type } = event.data || {};
  if (type === 'cancel') {
    cancelled.add(id);
    generation += 1;
    return;
  }
  try {
    if (type === 'load') response(id, true, await loadModel(id));
    else if (type === 'index') response(id, true, await buildIndex(id, event.data.messages || []));
    else if (type === 'query') response(id, true, await query(id, event.data.query, event.data.filters, event.data.options));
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
