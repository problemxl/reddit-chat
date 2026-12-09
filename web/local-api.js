let worker;
let nextRequestId = 1;
const pending = new Map();

function getWorker() {
  if (worker) return worker;
  worker = new Worker('./local-worker.js', { type: 'module' });
  worker.addEventListener('message', (event) => {
    const message = event.data || {};
    if (message.type === 'ready') {
      if (!message.fts5) {
        for (const request of pending.values()) request.reject(new Error('This browser does not provide SQLite FTS5'));
        pending.clear();
      }
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    if (message.type === 'progress') {
      request.onProgress?.(message.stage, message.progress);
      return;
    }
    pending.delete(message.id);
    if (message.ok) request.resolve(message.data);
    else request.reject(new Error(message.error || 'Local database operation failed'));
  });
  worker.addEventListener('error', (event) => {
    const error = new Error(event.message || 'Local database worker stopped');
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    worker = undefined;
  });
  return worker;
}

function request(type, payload = {}, transfer = [], onProgress = null) {
  return new Promise((resolve, reject) => {
    const id = nextRequestId++;
    pending.set(id, { resolve, reject, onProgress });
    try {
      getWorker().postMessage({ id, type, ...payload }, transfer);
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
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
    // File.arrayBuffer() gives a full, transferable buffer. Only copy views
    // that do not cover their entire backing buffer; this avoids a redundant
    // copy for the normal picker path while keeping subarray callers safe.
    // The full-buffer path intentionally transfers ownership to the worker.
    const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.slice().buffer;
    payloadFiles.push({ name: file.name || 'selected file', bytes: buffer });
    transferable.push(buffer);
  }
  return request('import', { files: payloadFiles, readMs }, transferable, onProgress);
}

export function clearLocalData() {
  return request('clear');
}
