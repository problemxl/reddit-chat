let worker;
let nextRequestId = 1;
const pending = new Map();
const activeRequests = new Set();

function handleMessage(message) {
  if (message.type === 'progress') {
    const request = pending.get(message.id);
    request?.onProgress?.(message.stage, message.progress, message.detail);
    return;
  }

  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  activeRequests.delete(message.id);
  if (message.ok) request.resolve(message.data);
  else request.reject(new Error(message.error || 'Reddit data operation failed'));
}

function rejectPending(error) {
  for (const request of pending.values()) request.reject(error);
  pending.clear();
  activeRequests.clear();
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker('./reddit-data-worker.js', { type: 'module' });
  worker.addEventListener('message', (event) => handleMessage(event.data || {}));
  worker.addEventListener('error', (event) => {
    rejectPending(new Error(event.message || 'Reddit data worker stopped'));
    worker = undefined;
  });
  return worker;
}

function request(type, payload = {}, transfer = [], onProgress = null, onRequestId = null) {
  return new Promise((resolve, reject) => {
    const id = nextRequestId++;
    onRequestId?.(id);
    pending.set(id, { resolve, reject, onProgress });
    activeRequests.add(id);
    try {
      getWorker().postMessage({ id, type, ...payload }, transfer);
    } catch (error) {
      pending.delete(id);
      activeRequests.delete(id);
      reject(error);
    }
  });
}

function bytesForFile(file) {
  if (file?.bytes instanceof Uint8Array) return file.bytes;
  if (file?.bytes instanceof ArrayBuffer) return new Uint8Array(file.bytes);
  if (file?.data instanceof Uint8Array) return file.data;
  if (file?.data instanceof ArrayBuffer) return new Uint8Array(file.data);
  if (file instanceof Uint8Array) return file;
  if (file instanceof ArrayBuffer) return new Uint8Array(file);
  if (ArrayBuffer.isView(file)) return new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
  throw new TypeError('Reddit data imports require files with bytes');
}

/** Send a low-level operation to the dedicated Reddit data worker. */
export function redditDataApi(type, payload = {}, onProgress = null) {
  return request(type, payload, [], onProgress);
}

/**
 * Import ZIP/CSV bytes into a replacement, session-only Reddit data model.
 * Buffers are transferred to the worker and therefore are detached locally.
 */
export async function importRedditData(files, options = {}, onProgress = null) {
  const transferable = [];
  const payloadFiles = [];
  for (const file of files || []) {
    const bytes = bytesForFile(file);
    const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.slice().buffer;
    payloadFiles.push({ name: file?.name || 'selected file', bytes: buffer });
    transferable.push(buffer);
  }
  return request('import', { files: payloadFiles, options }, transferable, onProgress);
}

export function clearRedditData() {
  return request('clear');
}

export function queryRedditData(options = {}, filters, queryOptions = {}, onProgress = null) {
  if (typeof options === 'string') {
    const requestOptions = { ...queryOptions, query: options };
    if (filters !== undefined) requestOptions.filters = filters;
    return request('query', { options: requestOptions }, [], onProgress);
  }
  if (typeof filters === 'function') {
    return request('query', { options }, [], filters);
  }
  if (filters !== undefined) {
    return request('query', { options: { ...queryOptions, ...options, filters } }, [], onProgress);
  }
  return request('query', { options }, [], onProgress);
}

export function redditDataStats() {
  return request('stats');
}

export function cancelRedditData(requestId = 0) {
  if (!worker) return;
  const ids = requestId ? [requestId] : [...activeRequests];
  for (const id of ids) worker.postMessage({ id, type: 'cancel' });
}

// Descriptive aliases keep the API convenient for callers that mirror the
// parser/model names while retaining one implementation and one worker.
export const redditDataRequest = redditDataApi;
export const requestRedditData = redditDataApi;
export const importRedditDataFiles = importRedditData;
export const importRedditFiles = importRedditData;
export const clearRedditDataModel = clearRedditData;
export const queryRedditRecords = queryRedditData;
export const getRedditDataStats = redditDataStats;
export const cancelRedditDataRequest = cancelRedditData;

export default {
  redditDataApi,
  redditDataRequest,
  requestRedditData,
  importRedditData,
  importRedditDataFiles,
  clearRedditData,
  clearRedditDataModel,
  queryRedditData,
  queryRedditRecords,
  redditDataStats,
  getRedditDataStats,
  cancelRedditData,
  cancelRedditDataRequest,
};
