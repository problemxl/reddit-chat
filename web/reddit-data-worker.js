import { parseRedditDataFiles } from './reddit-data-import.js';
import {
  REDDIT_CATEGORIES,
  buildRedditDataModel,
  queryRedditRecords,
} from './reddit-data.js';

// This worker deliberately keeps the explorer separate from the chat worker.
// The model is session-only and is never written to OPFS, IndexedDB, or a
// server.  An import replaces the current snapshot only after parsing and
// model construction both succeed.
let records = [];
let model = buildRedditDataModel([]);
let accountName = null;
let generation = 0;
let operationQueue = Promise.resolve();
const cancelled = new Set();
const inFlight = new Set();

function response(id, ok, data, error = '') {
  self.postMessage({ id, ok, ...(ok ? { data } : { error }) });
}

function progress(id, stage, value, detail = '') {
  self.postMessage({ id, type: 'progress', stage, progress: value, detail });
}

function cancellationError() {
  return new Error('Reddit data operation canceled');
}

function ensureActive(id, operationGeneration) {
  if (cancelled.has(id) || operationGeneration !== generation) throw cancellationError();
}

function categoryCounts() {
  return Object.fromEntries(REDDIT_CATEGORIES.map((category) => [
    category,
    model.categories[category]?.length || 0,
  ]));
}

function stats() {
  const counts = categoryCounts();
  return {
    total: model.total,
    records: model.total,
    counts,
    categories: counts,
    accountName,
    generation,
  };
}

function reset() {
  generation += 1;
  records = [];
  model = buildRedditDataModel([]);
  accountName = null;
}

function normalizeQueryOptions(data) {
  const options = data?.options && typeof data.options === 'object'
    ? { ...data.options }
    : {};
  if (options.query === undefined && data?.query !== undefined) options.query = data.query;
  if (options.filters === undefined && data?.filters !== undefined) options.filters = data.filters;
  if (options.sort === undefined && data?.sort !== undefined) options.sort = data.sort;
  if (options.limit === undefined && data?.limit !== undefined) options.limit = data.limit;
  if (options.offset === undefined && data?.offset !== undefined) options.offset = data.offset;
  if (options.page === undefined && data?.page !== undefined) options.page = data.page;
  return options;
}

function enqueue(id, operationGeneration, operation) {
  const run = operationQueue.then(async () => {
    ensureActive(id, operationGeneration);
    return operation(operationGeneration);
  });
  // Keep the queue usable after a rejected request.  The individual request
  // still receives the original error below.
  operationQueue = run.catch(() => undefined);
  return run;
}

async function importData(id, data, operationGeneration) {
  ensureActive(id, operationGeneration);
  progress(id, 'parse', 0, 'Parsing Reddit export files locally…');
  const files = (data?.files || []).map((file) => ({
    name: file?.name || 'selected file',
    bytes: new Uint8Array(file?.bytes || new ArrayBuffer(0)),
  }));
  const parsed = parseRedditDataFiles(files, data?.options || {});
  ensureActive(id, operationGeneration);
  progress(id, 'parse', 100, `Parsed ${parsed.records.length} Reddit records.`);

  // Construct both candidates before changing the live snapshot.  A failed
  // import, or one invalidated by a newer request, leaves the old model intact.
  const candidateRecords = parsed.records.slice();
  const candidateModel = buildRedditDataModel(candidateRecords);
  ensureActive(id, operationGeneration);
  records = candidateModel.records;
  model = candidateModel;
  accountName = parsed.accountName || null;
  progress(id, 'index', 100, `Loaded ${model.total} Reddit records.`);

  return {
    ...stats(),
    importedCounts: parsed.counts,
    ignoredFiles: parsed.ignoredFiles,
  };
}

function runRequest(id, operationGeneration, operation) {
  inFlight.add(id);
  enqueue(id, operationGeneration, operation)
    .then((data) => {
      if (!cancelled.has(id)) response(id, true, data);
    })
    .catch((error) => {
      if (!cancelled.has(id)) response(id, false, null, error?.message || 'Reddit data operation failed');
    })
    .finally(() => {
      inFlight.delete(id);
      cancelled.delete(id);
    });
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const { id, type } = data;

  if (type === 'cancel') {
    if (id) {
      cancelled.add(id);
      response(id, false, null, 'Reddit data operation canceled');
    } else {
      generation += 1;
      for (const requestId of inFlight) {
        cancelled.add(requestId);
        response(requestId, false, null, 'Reddit data operation canceled');
      }
    }
    return;
  }

  if (type === 'clear') {
    reset();
    response(id, true, { ...stats(), cleared: true });
    return;
  }

  if (type === 'import') {
    // A replacement invalidates queued queries and imports immediately.  The
    // candidate is committed only if this generation is still current.
    const operationGeneration = ++generation;
    runRequest(id, operationGeneration, (activeGeneration) => importData(id, data, activeGeneration));
    return;
  }

  if (type === 'query') {
    const operationGeneration = generation;
    runRequest(id, operationGeneration, () => queryRedditRecords(records, normalizeQueryOptions(data)));
    return;
  }

  if (type === 'stats') {
    const operationGeneration = generation;
    runRequest(id, operationGeneration, () => stats());
    return;
  }

  response(id, false, null, 'Unknown Reddit data operation');
});
