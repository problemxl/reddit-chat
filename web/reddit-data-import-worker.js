import { parseRedditDataFiles } from './reddit-data-import.js';

self.addEventListener('message', (event) => {
  const { id, files, options } = event.data || {};
  try {
    const parsed = parseRedditDataFiles((files || []).map((file) => ({
      name: file?.name || 'selected file',
      bytes: new Uint8Array(file?.bytes || new ArrayBuffer(0)),
    })), options || {});
    self.postMessage({ id, ok: true, data: parsed });
  } catch (error) {
    self.postMessage({ id, ok: false, error: error?.message || 'Reddit data import failed' });
  }
});
