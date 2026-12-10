import {
  cancelRedditData,
  clearRedditData,
  importRedditData,
  queryRedditData,
  redditDataStats,
} from './reddit-data-api.js';
import { REDDIT_CATEGORIES } from './reddit-data.js';

const PAGE_SIZE = 50;
const CATEGORY_LABELS = Object.freeze({
  all: 'All data',
  posts: 'Posts',
  comments: 'Comments',
  saved_posts: 'Saved posts',
  saved_comments: 'Saved comments',
  messages_archive: 'Private messages',
});

const state = {
  previousHash: '#/search',
  open: false,
  files: [],
  category: 'all',
  query: '',
  subreddit: '',
  sender: '',
  recipient: '',
  from: '',
  to: '',
  sort: 'newest',
  offset: 0,
  total: 0,
  visible: [],
  counts: Object.fromEntries(['all', ...REDDIT_CATEGORIES].map((category) => [category, 0])),
  generation: 0,
  queryToken: 0,
  busy: false,
  cancelRequested: false,
};

const elements = {};
let queryDebounce;

function byId(id) {
  return document.getElementById(id);
}

function textElement(tag, text, className = '') {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = text ?? '';
  return element;
}

function formatNumber(value) {
  return new Intl.NumberFormat().format(Number(value) || 0);
}

function safeExternalAnchor(url, label = url) {
  if (typeof url !== 'string' || !/^https?:\/\//iu.test(url)) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
  const anchor = document.createElement('a');
  anchor.className = 'reddit-data-link';
  anchor.href = parsed.href;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer no-referrer';
  anchor.referrerPolicy = 'no-referrer';
  anchor.setAttribute('referrerpolicy', 'no-referrer');
  anchor.textContent = label;
  return anchor;
}

function setStatus(message) {
  elements.status.textContent = message || '';
}

function setPanelVisibility(visible) {
  if (visible && !window.location.hash.startsWith('#/reddit-data')) state.previousHash = window.location.hash || '#/search';
  state.open = visible;
  elements.panel.hidden = !visible;
  elements.searchView.hidden = visible;
  elements.conversationView.hidden = visible;
  elements.linkPanel.hidden = visible;
  elements.openButton.setAttribute('aria-expanded', String(visible));
}

function closePanel() {
  state.open = false;
  elements.panel.hidden = true;
  elements.openButton.setAttribute('aria-expanded', 'false');
  elements.searchView.hidden = false;
  elements.conversationView.hidden = state.previousHash.startsWith('#/conversation/');
  if (window.location.hash.startsWith('#/reddit-data')) window.history.replaceState(null, '', state.previousHash);
}

function renderTabs() {
  elements.tabs.replaceChildren();
  const allButton = document.createElement('button');
  allButton.type = 'button';
  allButton.className = `reddit-data-tab${state.category === 'all' ? ' selected' : ''}`;
  allButton.setAttribute('aria-pressed', String(state.category === 'all'));
  allButton.append(
    textElement('span', CATEGORY_LABELS.all),
    textElement('span', formatNumber(state.counts.all || 0), 'reddit-data-tab-count'),
  );
  allButton.addEventListener('click', () => {
    state.category = 'all';
    state.offset = 0;
    renderTabs();
    runQuery();
  });
  elements.tabs.appendChild(allButton);
  for (const category of REDDIT_CATEGORIES) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `reddit-data-tab${state.category === category ? ' selected' : ''}`;
    button.setAttribute('aria-pressed', String(state.category === category));
    button.append(
      textElement('span', CATEGORY_LABELS[category]),
      textElement('span', formatNumber(state.counts[category] || 0), 'reddit-data-tab-count'),
    );
    button.addEventListener('click', () => {
      state.category = category;
      state.offset = 0;
      renderTabs();
      runQuery();
    });
    elements.tabs.appendChild(button);
  }
}

function renderSummary() {
  const total = state.total;
  elements.count.textContent = `${formatNumber(total)} ${total === 1 ? 'record' : 'records'}`;
  elements.loadMore.hidden = state.offset + state.visible.length >= total;
  elements.empty.hidden = total !== 0;
  if (!total) {
    elements.emptyHeading.textContent = state.counts.all
      ? 'No records match these filters'
      : 'No supported Reddit data found';
    elements.emptyText.textContent = state.counts.all
      ? 'Try clearing a search or filter.'
      : 'Choose a Reddit export ZIP or one of the supported CSV files above.';
  }
}

function appendRecordField(card, label, value, className = '') {
  if (!value) return;
  const wrapper = document.createElement('div');
  wrapper.className = `reddit-data-field${className ? ` ${className}` : ''}`;
  wrapper.append(textElement('span', label, 'reddit-data-field-label'), textElement('div', value, 'reddit-data-field-value'));
  card.appendChild(wrapper);
}

function appendLinkField(card, label, url) {
  if (!url) return;
  const anchor = safeExternalAnchor(url);
  if (!anchor) return;
  const wrapper = document.createElement('div');
  wrapper.className = 'reddit-data-field';
  wrapper.append(textElement('span', label, 'reddit-data-field-label'), anchor);
  card.appendChild(wrapper);
}

function recordCard(record) {
  const card = document.createElement('article');
  card.className = 'reddit-data-card';
  const header = document.createElement('div');
  header.className = 'reddit-data-card-header';
  header.append(
    textElement('span', CATEGORY_LABELS[record.category] || record.category, 'reddit-data-type'),
    textElement('time', record.date || 'Unknown date', 'reddit-data-date'),
  );
  card.appendChild(header);

  if (record.category === 'posts') {
    appendRecordField(card, 'Title', record.title, 'reddit-data-title');
    appendRecordField(card, 'Body', record.body);
    appendRecordField(card, 'Subreddit', record.subreddit ? `r/${record.subreddit}` : '');
    appendLinkField(card, 'Permalink', record.permalink);
    appendLinkField(card, 'Content URL', record.url);
  } else if (record.category === 'comments') {
    appendRecordField(card, 'Body', record.body);
    appendRecordField(card, 'Subreddit', record.subreddit ? `r/${record.subreddit}` : '');
    appendLinkField(card, 'Permalink', record.permalink);
  } else if (record.category === 'saved_posts' || record.category === 'saved_comments') {
    appendRecordField(card, 'Saved item', 'Only the saved link is retained; post/comment text and date are not recovered.');
    appendLinkField(card, 'Link', record.permalink);
  } else if (record.category === 'messages_archive') {
    appendRecordField(card, 'Subject', record.subject);
    appendRecordField(card, 'From', record.sender);
    appendRecordField(card, 'To', record.recipient);
    appendRecordField(card, 'Body', record.body);
    appendRecordField(card, 'Thread', record.thread_id);
    appendLinkField(card, 'Permalink', record.permalink);
  }

  const id = textElement('span', `ID: ${record.id}`, 'reddit-data-id');
  card.appendChild(id);
  return card;
}

function renderRecords() {
  elements.list.replaceChildren();
  const fragment = document.createDocumentFragment();
  for (const record of state.visible) fragment.appendChild(recordCard(record));
  elements.list.appendChild(fragment);
  renderSummary();
}

function appendRecords() {
  const fragment = document.createDocumentFragment();
  for (const record of state.visible.slice(-PAGE_SIZE)) fragment.appendChild(recordCard(record));
  elements.list.appendChild(fragment);
  renderSummary();
}

function queryOptions(offset = 0) {
  const filters = {};
  if (state.category !== 'all') filters.category = state.category;
  if (state.subreddit) filters.subreddit = state.subreddit;
  if (state.sender) filters.sender = state.sender;
  if (state.recipient) filters.recipient = state.recipient;
  if (state.from) filters.from = state.from;
  if (state.to) filters.to = state.to;
  return {
    query: state.query,
    filters,
    sort: state.sort,
    offset,
    limit: PAGE_SIZE,
  };
}

async function runQuery({ append = false } = {}) {
  const token = ++state.queryToken;
  const offset = append ? state.offset : 0;
  if (!append) {
    state.visible = [];
    state.offset = 0;
  }
  elements.loadMore.disabled = true;
  try {
    const data = await queryRedditData(queryOptions(offset));
    if (token !== state.queryToken || !state.open) return;
    const incoming = Array.isArray(data?.items) ? data.items : [];
    state.visible = append ? state.visible.concat(incoming) : incoming;
    state.offset = state.visible.length;
    state.total = Number(data?.total) || 0;
    if (append) appendRecords();
    else renderRecords();
    setStatus('');
  } catch (error) {
    if (token !== state.queryToken) return;
    state.total = 0;
    state.visible = [];
    renderRecords();
    setStatus(`Could not search Reddit data: ${error.message}`);
  } finally {
    if (token === state.queryToken) elements.loadMore.disabled = false;
  }
}

function scheduleQuery() {
  window.clearTimeout(queryDebounce);
  queryDebounce = window.setTimeout(() => runQuery(), 180);
}

function readControls() {
  state.query = elements.query.value.trim();
  state.subreddit = elements.subreddit.value.trim();
  state.sender = elements.sender.value.trim();
  state.recipient = elements.recipient.value.trim();
  state.from = elements.from.value;
  state.to = elements.to.value;
  state.sort = elements.sort.value || 'newest';
  state.offset = 0;
}

async function refreshStats() {
  const generation = state.generation;
  try {
    const stats = await redditDataStats();
    if (generation !== state.generation) return;
    state.counts = { all: Number(stats?.total) || 0, ...(stats?.counts || {}) };
    renderTabs();
    if (!state.counts.all && !state.busy) setStatus('No supported Reddit CSV files are indexed yet.');
  } catch (error) {
    setStatus(`Could not read Reddit data status: ${error.message}`);
  }
}

function describeFiles() {
  if (!state.files.length) return 'No Reddit data files selected.';
  return `${state.files.length} file${state.files.length === 1 ? '' : 's'} selected: ${state.files.map((file) => file.name).join(', ')}`;
}

async function importSelected() {
  if (!state.files.length || state.busy) return;
  state.busy = true;
  state.cancelRequested = false;
  const generation = ++state.generation;
  elements.importButton.disabled = true;
  elements.clearButton.disabled = true;
  elements.cancelButton.hidden = false;
  elements.progress.hidden = false;
  elements.progress.value = 10;
  setStatus('Reading and validating Reddit data locally…');
  try {
    const files = await Promise.all(state.files.map(async (file) => ({
      name: file.name,
      bytes: new Uint8Array(await file.arrayBuffer()),
    })));
    const imported = await importRedditData(files, {}, (stage, value, detail) => {
      if (generation !== state.generation) return;
      elements.progress.value = Math.max(elements.progress.value, Math.min(95, Number(value) || 0));
      setStatus(detail || (stage === 'parse' ? 'Parsing Reddit CSV files locally…' : 'Building the Reddit data index locally…'));
    });
    if (generation !== state.generation) return;
    state.files = [];
    elements.input.value = '';
    elements.selection.textContent = describeFiles();
    state.counts = { all: Number(imported?.total) || 0, ...(imported?.counts || {}) };
    state.offset = 0;
    renderTabs();
    elements.progress.value = 100;
    const importMessage = state.counts.all
      ? `Indexed ${formatNumber(state.counts.all)} Reddit records in memory. Unsupported files were ignored.`
      : 'No supported Reddit CSV files were found. Chat archive data was not changed.';
    setStatus(importMessage);
    await runQuery();
    setStatus(importMessage);
  } catch (error) {
    if (generation === state.generation && !state.cancelRequested) {
      setStatus(`Reddit data import failed: ${error.message}. The previous Reddit data archive remains available.`);
      elements.progress.value = 0;
    }
  } finally {
    if (generation !== state.generation) return;
    state.busy = false;
    elements.cancelButton.hidden = true;
    elements.importButton.disabled = !state.files.length;
    elements.clearButton.disabled = false;
    window.setTimeout(() => { if (generation === state.generation) elements.progress.hidden = true; }, 900);
  }
}

function cancelImport() {
  if (!state.busy) return;
  state.cancelRequested = true;
  state.generation += 1;
  state.queryToken += 1;
  cancelRedditData();
  state.busy = false;
  elements.cancelButton.hidden = true;
  elements.importButton.disabled = !state.files.length;
  elements.clearButton.disabled = false;
  elements.progress.hidden = true;
  setStatus('Reddit data import canceled. The previous Reddit data archive remains available.');
}

async function clearData() {
  if (state.busy) return;
  state.busy = true;
  state.cancelRequested = false;
  state.generation += 1;
  state.queryToken += 1;
  elements.cancelButton.hidden = true;
  elements.clearButton.disabled = true;
  elements.importButton.disabled = true;
  try {
    await clearRedditData();
    state.files = [];
    state.visible = [];
    state.total = 0;
    state.counts = Object.fromEntries(['all', ...REDDIT_CATEGORIES].map((category) => [category, 0]));
    elements.input.value = '';
    elements.selection.textContent = describeFiles();
    renderTabs();
    renderRecords();
    setStatus('Reddit data archive cleared from this browser session. Chat archive was not changed.');
  } catch (error) {
    setStatus(`Could not clear Reddit data: ${error.message}`);
  } finally {
    state.busy = false;
    elements.clearButton.disabled = false;
    elements.importButton.disabled = !state.files.length;
  }
}

function bind() {
  elements.input.addEventListener('change', () => {
    state.files = [...elements.input.files];
    elements.selection.textContent = describeFiles();
    elements.importButton.disabled = !state.files.length;
    setStatus('');
  });
  elements.importButton.addEventListener('click', importSelected);
  elements.cancelButton.addEventListener('click', cancelImport);
  elements.clearButton.addEventListener('click', clearData);
  elements.openButton.addEventListener('click', () => {
    setPanelVisibility(true);
    elements.panel.hidden = false;
    window.dispatchEvent(new Event('reddit-data-open'));
    refreshStats();
    runQuery();
  });
  elements.closeButton.addEventListener('click', closePanel);
  elements.loadMore.addEventListener('click', () => runQuery({ append: true }));
  for (const control of [elements.query, elements.subreddit, elements.sender, elements.recipient]) {
    control.addEventListener('input', () => { readControls(); scheduleQuery(); });
  }
  for (const control of [elements.from, elements.to, elements.sort]) {
    control.addEventListener('change', () => { readControls(); runQuery(); });
  }
  elements.reset.addEventListener('click', () => {
    for (const control of [elements.query, elements.subreddit, elements.sender, elements.recipient, elements.from, elements.to]) control.value = '';
    elements.sort.value = 'newest';
    readControls();
    runQuery();
  });
  window.addEventListener('local-data-changed', () => {
    // Chat replacement is intentionally independent; no explorer data is
    // cleared or indexed as a side effect of chat import/clear. Keep this
    // utility visible if it was already open.
    if (state.open) {
      elements.searchView.hidden = true;
      elements.conversationView.hidden = true;
      elements.linkPanel.hidden = true;
    }
    refreshStats();
  });
  window.addEventListener('link-library-open', () => {
    if (!state.open) return;
    state.open = false;
    elements.panel.hidden = true;
    elements.openButton.setAttribute('aria-expanded', 'false');
  });
  window.addEventListener('hashchange', () => {
    if (window.location.hash.startsWith('#/reddit-data')) {
      if (!state.open) elements.openButton.click();
    } else if (state.open && window.location.hash !== '#/search') closePanel();
  });
}

export function initRedditDataExplorer() {
  elements.openButton = byId('open-reddit-data');
  elements.panel = byId('reddit-data-panel');
  if (!elements.openButton || !elements.panel) return;
  for (const id of [
    'close-reddit-data', 'reddit-data-input', 'reddit-data-import', 'cancel-reddit-data', 'clear-reddit-data',
    'reddit-data-selection', 'reddit-data-progress', 'reddit-data-status', 'reddit-data-tabs',
    'reddit-data-search', 'reddit-data-subreddit', 'reddit-data-sender', 'reddit-data-recipient',
    'reddit-data-from', 'reddit-data-to', 'reddit-data-sort', 'reset-reddit-data-filters',
    'reddit-data-count', 'reddit-data-list', 'reddit-data-empty', 'reddit-data-empty-heading',
    'reddit-data-empty-text', 'reddit-data-load-more',
  ]) elements[id] = byId(id);
  elements.closeButton = elements['close-reddit-data'];
  elements.input = elements['reddit-data-input'];
  elements.importButton = elements['reddit-data-import'];
  elements.cancelButton = elements['cancel-reddit-data'];
  elements.clearButton = elements['clear-reddit-data'];
  elements.selection = elements['reddit-data-selection'];
  elements.progress = elements['reddit-data-progress'];
  elements.status = elements['reddit-data-status'];
  elements.tabs = elements['reddit-data-tabs'];
  elements.query = elements['reddit-data-search'];
  elements.subreddit = elements['reddit-data-subreddit'];
  elements.sender = elements['reddit-data-sender'];
  elements.recipient = elements['reddit-data-recipient'];
  elements.from = elements['reddit-data-from'];
  elements.to = elements['reddit-data-to'];
  elements.sort = elements['reddit-data-sort'];
  elements.reset = elements['reset-reddit-data-filters'];
  elements.count = elements['reddit-data-count'];
  elements.list = elements['reddit-data-list'];
  elements.empty = elements['reddit-data-empty'];
  elements.emptyHeading = elements['reddit-data-empty-heading'];
  elements.emptyText = elements['reddit-data-empty-text'];
  elements.loadMore = elements['reddit-data-load-more'];
  elements.searchView = byId('search-view');
  elements.conversationView = byId('conversation-view');
  elements.linkPanel = byId('link-library-panel');
  elements.panel.hidden = true;
  elements.progress.hidden = true;
  elements.cancelButton.hidden = true;
  elements.selection.textContent = describeFiles();
  renderTabs();
  renderRecords();
  bind();
  if (window.location.hash.startsWith('#/reddit-data')) elements.openButton.click();
}
