import {
  importFiles, clearLocalData, clearSemanticData, localApi, semanticSnapshot, semanticLoad, semanticIndex, semanticQuery, cancelSemantic,
} from './local-api.js';
import { initLinkLibrary } from './link-library-ui.js';
import { initRedditDataExplorer } from './reddit-data-ui.js';

window.__localApi = (path, params) => localApi(path, params);
window.__semanticQuery = semanticQuery;
window.__semanticLoad = semanticLoad;
window.__semanticIndex = semanticIndex;
window.__semanticSnapshot = semanticSnapshot;
window.__reciprocalRankFusion = (await import('./semantic-search.js')).reciprocalRankFusion;
await import('./app.js');
initLinkLibrary({ getSnapshot: semanticSnapshot });
initRedditDataExplorer();

const input = document.getElementById('archive-input');
const importButton = document.getElementById('import-archive');
const clearButton = document.getElementById('clear-archive');
const selection = document.getElementById('import-selection');
const progress = document.getElementById('import-progress');
const status = document.getElementById('import-status');
const enableMeaning = document.getElementById('enable-meaning');
const cancelMeaning = document.getElementById('cancel-meaning');
const meaningProgress = document.getElementById('meaning-progress');
const meaningStatus = document.getElementById('meaning-status');
const meaningBackend = document.getElementById('meaning-backend');
const meaningBackendStatus = document.getElementById('meaning-backend-status');
const searchMode = document.getElementById('search-mode');
let selectedFiles = [];
let meaningGeneration = 0;
let meaningBusy = false;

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
    selectedFiles = [];
    input.value = '';
    selection.textContent = 'No files selected.';
    await clearSemanticData();
    meaningGeneration += 1;
    meaningBusy = false;
    searchMode.value = 'keywords';
    searchMode.options[1].disabled = true;
    searchMode.options[2].disabled = true;
    meaningStatus.textContent = 'Meaning index is not built for this replacement archive.';
    meaningBackendStatus.textContent = 'Backend is not selected until meaning search is enabled.';
    status.textContent = `Imported ${new Intl.NumberFormat().format(stats.messages)} messages in memory · read ${Math.round(timings.read_ms ?? readMs)} ms · parse ${Math.round(timings.parse_ms ?? 0)} ms · index ${Math.round(timings.index_ms ?? 0)} ms.`;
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
    meaningGeneration += 1;
    meaningBusy = false;
    searchMode.value = 'keywords';
    searchMode.options[1].disabled = true;
    searchMode.options[2].disabled = true;
    meaningStatus.textContent = '';
    meaningBackendStatus.textContent = 'Backend is not selected until meaning search is enabled.';
    window.dispatchEvent(new Event('local-data-changed'));
    if (!stats) status.textContent = 'Archive cleared from this browser session.';
  } catch (error) {
    status.textContent = `Could not clear archive: ${error.message}`;
  } finally {
    clearButton.disabled = false;
  }
});

enableMeaning.addEventListener('click', async () => {
  if (meaningBusy) return;
  const generation = ++meaningGeneration;
  meaningBusy = true;
  enableMeaning.disabled = true;
  cancelMeaning.hidden = false;
  meaningProgress.hidden = false;
  meaningProgress.value = 0;
  meaningStatus.textContent = 'Starting local model…';
  try {
    const modelStarted = performance.now();
    const modelStats = await semanticLoad((stage, value, detail) => {
      if (generation !== meaningGeneration) return;
      meaningProgress.value = Math.round(value || 0);
      meaningStatus.textContent = detail || (stage === 'model' ? 'Downloading model files…' : 'Preparing meaning search…');
    }, meaningBackend.value);
    if (generation !== meaningGeneration) return;
    const backend = modelStats?.selected || 'wasm';
    const adapter = modelStats?.adapter;
    meaningBackendStatus.textContent = modelStats?.fallback_reason
      ? `Selected ${backend.toUpperCase()} after fallback: ${modelStats.fallback_reason}`
      : `Selected ${backend.toUpperCase()} · smoke ${Math.round(modelStats?.smoke_ms || 0)} ms${adapter?.hardwareClaim ? ` · ${adapter.hardwareClaim}` : ''}`;
    const snapshotStarted = performance.now();
    const snapshot = await semanticSnapshot();
    const snapshotMs = Math.round(performance.now() - snapshotStarted);
    const indexStats = await semanticIndex(snapshot, (_, value, detail) => {
      if (generation !== meaningGeneration) return;
      meaningProgress.value = Math.round(value || 0);
      meaningStatus.textContent = detail || 'Building a session-only meaning index…';
    });
    if (generation !== meaningGeneration) return;
    searchMode.options[1].disabled = false;
    searchMode.options[2].disabled = false;
    searchMode.value = 'meaning';
    meaningProgress.value = 100;
    window.__semanticBenchmark = {
      model: { ...modelStats, wall_ms: Math.round(performance.now() - modelStarted) },
      backend: indexStats?.backend || modelStats?.selected || 'wasm',
      snapshot_ms: snapshotMs,
      index: indexStats,
    };
    if (indexStats?.backend) {
      const selected = String(indexStats.backend.selected || backend).toUpperCase();
      const fallback = indexStats.backend.fallback_reason;
      meaningBackendStatus.textContent = fallback
        ? `Selected ${selected} after fallback: ${fallback}`
        : `Selected ${selected} · smoke ${Math.round(indexStats.backend.smoke_ms || modelStats?.smoke_ms || 0)} ms${indexStats.backend.adapter?.hardwareClaim ? ` · ${indexStats.backend.adapter.hardwareClaim}` : ''}`;
    }
    const indexTimings = indexStats?.timings || {};
    const indexCounts = indexStats?.counts || {};
    meaningStatus.textContent = `Meaning index ready: ${indexStats?.chunks || 0} passages · ${Math.round(indexTimings.embedding_ms || 0)} ms embedding · ${indexCounts.embedding_batches || 0} batches${indexCounts.duplicate_chunks ? ` · reused ${indexCounts.duplicate_chunks} duplicate passages` : ''}. Messages and vectors remain in this session.`;
    window.dispatchEvent(new Event('search-mode-changed'));
  } catch (error) {
    if (generation === meaningGeneration) {
      meaningBackendStatus.textContent = `Meaning backend unavailable; keywords remain available (${error.message}).`;
      meaningStatus.textContent = `Meaning search unavailable: ${error.message}. Keywords remain available.`;
    }
  } finally {
    if (generation === meaningGeneration) {
      meaningBusy = false;
      enableMeaning.disabled = false;
      cancelMeaning.hidden = true;
      window.setTimeout(() => { if (!meaningBusy) meaningProgress.hidden = true; }, 1000);
    }
  }
});

cancelMeaning.addEventListener('click', () => {
  cancelSemantic();
  meaningGeneration += 1;
  meaningBusy = false;
  searchMode.value = 'keywords';
  searchMode.options[1].disabled = true;
  searchMode.options[2].disabled = true;
  meaningStatus.textContent = 'Meaning setup canceled. Keywords remain available.';
  enableMeaning.disabled = false;
  cancelMeaning.hidden = true;
  meaningProgress.hidden = true;
  window.dispatchEvent(new Event('search-mode-changed'));
});

meaningBackend.addEventListener('change', () => {
  meaningBackendStatus.textContent = `Next setup will request ${meaningBackend.options[meaningBackend.selectedIndex]?.textContent || meaningBackend.value}. No model is downloaded until you enable meaning search.`;
});

searchMode.addEventListener('change', () => window.dispatchEvent(new Event('search-mode-changed')));
