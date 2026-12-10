let worker;
let semanticWorker;
let nextRequestId = 1;
const pending = new Map();
const semanticPending = new Map();
const activeSemanticRequests = new Set();

function handleMessage(message, requests, onWorkerError) {
  if (message.type === 'ready') {
    if (!message.fts5) {
      for (const request of requests.values()) request.reject(new Error('This browser does not provide SQLite FTS5'));
      requests.clear();
    }
    return;
  }
  const request = requests.get(message.id);
  if (!request) return;
  if (message.type === 'progress') {
    request.onProgress?.(message.stage, message.progress, message.detail);
    return;
  }
  requests.delete(message.id);
  if (message.ok) request.resolve(message.data);
  else request.reject(new Error(message.error || 'Local operation failed'));
  onWorkerError?.(message);
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker('./local-worker.js', { type: 'module' });
  worker.addEventListener('message', (event) => handleMessage(event.data || {}, pending));
  worker.addEventListener('error', (event) => {
    const error = new Error(event.message || 'Local database worker stopped');
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    worker = undefined;
  });
  return worker;
}

function getSemanticWorker() {
  if (semanticWorker) return semanticWorker;
  semanticWorker = new Worker('./semantic-worker.js', { type: 'module' });
  semanticWorker.addEventListener('message', (event) => handleMessage(event.data || {}, semanticPending));
  semanticWorker.addEventListener('error', (event) => {
    const error = new Error(event.message || 'Meaning-search worker stopped');
    for (const request of semanticPending.values()) request.reject(error);
    semanticPending.clear();
    semanticWorker = undefined;
  });
  return semanticWorker;
}

function requestWith(workerGetter, requests, type, payload = {}, transfer = [], onProgress = null, onRequestId = null) {
  return new Promise((resolve, reject) => {
    const id = nextRequestId++;
    onRequestId?.(id);
    requests.set(id, { resolve, reject, onProgress });
    try {
      workerGetter().postMessage({ id, type, ...payload }, transfer);
    } catch (error) {
      requests.delete(id);
      reject(error);
    }
  });
}

function request(type, payload = {}, transfer = [], onProgress = null) {
  return requestWith(getWorker, pending, type, payload, transfer, onProgress);
}

function semanticRequest(type, payload = {}, onProgress = null) {
  let requestId = 0;
  const request = requestWith(
    getSemanticWorker,
    semanticPending,
    type,
    payload,
    [],
    onProgress,
    (id) => {
      requestId = id;
      activeSemanticRequests.add(id);
    },
  );
  return request.finally(() => activeSemanticRequests.delete(requestId));
}

export function localApi(path, params = {}) {
  const localPath = String(path).replace(/^\/api/u, '');
  return request('api', { path: localPath, params });
}

export async function importFiles(files, readMs = 0, onProgress = null) {
  const transferable = [];
  const payloadFiles = [];
  for (const file of files) {
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
    const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.slice().buffer;
    payloadFiles.push({ name: file.name || 'selected file', bytes: buffer });
    transferable.push(buffer);
  }
  return request('import', { files: payloadFiles, readMs }, transferable, onProgress);
}

export function clearLocalData() {
  const semanticClear = semanticWorker ? semanticRequest('clear') : Promise.resolve(null);
  return Promise.all([
    request('clear'),
    semanticClear,
  ]).then(([stats]) => stats);
}

export function clearSemanticData() {
  return semanticWorker ? semanticRequest('clear') : Promise.resolve(null);
}

export function semanticSnapshot() {
  return request('semanticSnapshot');
}

export function semanticLoad(onProgress = null, backendMode = 'auto') {
  return semanticRequest('load', { backendMode }, onProgress);
}

export function semanticIndex(messages, onProgress = null, options = {}) {
  return semanticRequest('index', { messages, options }, onProgress);
}

export function semanticQuery(query, filters, options = {}, onProgress = null) {
  return semanticRequest('query', { query, filters, options }, onProgress);
}

export function cancelSemantic(requestId = 0) {
  if (!semanticWorker) return;
  const ids = requestId ? [requestId] : [...activeSemanticRequests];
  for (const id of ids) semanticWorker.postMessage({ id, type: 'cancel' });
}
