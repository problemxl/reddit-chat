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

function request(type, payload = {}, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = nextRequestId++;
    pending.set(id, { resolve, reject });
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

export async function importFiles(files) {
  const transferable = [];
  const payloadFiles = [];
  for (const file of files) {
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
    const copy = bytes.slice();
    payloadFiles.push({ name: file.name || 'selected file', bytes: copy.buffer });
    transferable.push(copy.buffer);
  }
  return request('import', { files: payloadFiles }, transferable);
}

export function clearLocalData() {
  return request('clear');
}
