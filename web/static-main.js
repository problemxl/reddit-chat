import { importFiles, clearLocalData, localApi } from './local-api.js';

window.__localApi = (path, params) => localApi(path, params);
await import('./app.js');

const input = document.getElementById('archive-input');
const importButton = document.getElementById('import-archive');
const clearButton = document.getElementById('clear-archive');
const selection = document.getElementById('import-selection');
const progress = document.getElementById('import-progress');
const status = document.getElementById('import-status');
let selectedFiles = [];

function describeFiles(files) {
  if (!files.length) return 'No files selected.';
  return `${files.length} file${files.length === 1 ? '' : 's'} selected: ${files.map((file) => file.name).join(', ')}`;
}

input.addEventListener('change', () => {
  selectedFiles = [...input.files].map((file) => ({ name: file.name, bytes: undefined, file }));
  selection.textContent = describeFiles(selectedFiles);
  importButton.disabled = !selectedFiles.length;
  status.textContent = '';
});

async function readSelectedFiles() {
  const started = performance.now();
  const files = await Promise.all(selectedFiles.map(async ({ name, file }) => ({ name, bytes: new Uint8Array(await file.arrayBuffer()) })));
  return { files, readMs: performance.now() - started };
}

importButton.addEventListener('click', async () => {
  importButton.disabled = true;
  clearButton.disabled = true;
  progress.hidden = false;
  progress.value = 15;
  status.textContent = 'Parsing and indexing locally…';
  try {
    const { files, readMs } = await readSelectedFiles();
    progress.value = 45;
    const stats = await importFiles(files, readMs, (stage, value) => {
      progress.value = Math.max(progress.value, Math.min(95, value));
      status.textContent = stage === 'parse' ? 'Reading and parsing locally…' : 'Building the local search index…';
    });
    progress.value = 100;
    const timings = stats.timings || {};
    status.textContent = `Imported ${new Intl.NumberFormat().format(stats.messages)} messages in memory · read ${Math.round(timings.read_ms ?? readMs)} ms · parse ${Math.round(timings.parse_ms ?? 0)} ms · index ${Math.round(timings.index_ms ?? 0)} ms.`;
    selectedFiles = [];
    input.value = '';
    selection.textContent = 'No files selected.';
    window.dispatchEvent(new Event('local-data-changed'));
  } catch (error) {
    status.textContent = `Import failed: ${error.message}`;
    progress.value = 0;
  } finally {
    importButton.disabled = !selectedFiles.length;
    clearButton.disabled = false;
    window.setTimeout(() => { progress.hidden = true; }, 900);
  }
});

clearButton.addEventListener('click', async () => {
  clearButton.disabled = true;
  importButton.disabled = true;
  try {
    const stats = await clearLocalData();
    status.textContent = 'Archive cleared from this browser session.';
    selectedFiles = [];
    input.value = '';
    selection.textContent = 'No files selected.';
    window.location.hash = '';
    window.dispatchEvent(new Event('local-data-changed'));
    if (!stats) status.textContent = 'Archive cleared from this browser session.';
  } catch (error) {
    status.textContent = `Could not clear archive: ${error.message}`;
  } finally {
    clearButton.disabled = false;
  }
});
