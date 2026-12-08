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
  return Promise.all(selectedFiles.map(async ({ name, file }) => ({ name, bytes: new Uint8Array(await file.arrayBuffer()) })));
}

importButton.addEventListener('click', async () => {
  importButton.disabled = true;
  clearButton.disabled = true;
  progress.hidden = false;
  progress.value = 15;
  status.textContent = 'Parsing and indexing locally…';
  try {
    const files = await readSelectedFiles();
    progress.value = 45;
    const stats = await importFiles(files);
    progress.value = 100;
    status.textContent = `Imported ${new Intl.NumberFormat().format(stats.messages)} messages in memory.`;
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
