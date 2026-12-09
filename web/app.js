import { extractAllowlistedMediaUrls } from './media-previews.js';

let archiveExportModule;
function getArchiveExportModule() {
  if (!archiveExportModule) archiveExportModule = import('./archive-export.js');
  return archiveExportModule;
}

const API_BASE = '/api';
const SEARCH_PAGE_SIZE = 50;
const MESSAGE_PAGE_SIZE = 100;
const INITIAL_MESSAGE_PAGE_SIZE = 500;
const MESSAGE_RENDER_BATCH = 50;
const MAX_CONVERSATIONS = 100;

const state = {
  query: '',
  filters: { conversation: '', username: '', from: '', to: '' },
  results: [],
  matchCount: 0,
  queryTimeMs: 0,
  resultOffset: 0,
  searchMode: 'keywords',
  semanticQueryToken: 0,
  hasMoreResults: false,
  conversations: [],
  participants: [],
  currentConversationId: null,
  currentConversation: null,
  messages: [],
  messageBefore: null,
  messageBeforeId: null,
  messageAfter: null,
  messageAfterId: null,
  messageCount: 0,
  hasOlderMessages: true,
  hasNewerMessages: false,
  conversationQuery: '',
  sidebarQuery: '',
  pendingMessageId: '',
  isLoadingMessages: false,
  messageRequestToken: 0,
  conversationLoadToken: 0,
  searchRequestToken: 0,
  retryAction: null,
  exportGeneration: 0,
  exportBusy: false,
};

const elements = {};
let searchDebounce;
let conversationSearchDebounce;

function byId(id) {
  return document.getElementById(id);
}

function cacheElements() {
  for (const id of [
    'stats-line', 'error-banner', 'error-message', 'error-retry', 'error-dismiss',
    'search-form', 'search-input', 'clear-search', 'search-mode', 'conversation-filter',
    'username-filter', 'from-filter', 'to-filter', 'clear-filters', 'search-view',
    'results-heading', 'result-count', 'results-list', 'load-more', 'conversation-view',
    'back-to-results', 'conversation-heading', 'conversation-meta',
    'conversation-list-count', 'conversation-list-search', 'conversation-list',
    'messages-scroll', 'messages-status', 'conversation-messages', 'messages-end-status',
    'empty-database', 'empty-retry',
  ]) {
    const element = byId(id);
    elements[id] = element;
    const camelName = id.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    elements[camelName] = element;
  }
}

function createTextElement(tagName, text, className = '') {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  element.textContent = text ?? '';
  return element;
}

function showError(message, retryAction = null) {
  elements.errorMessage.textContent = message;
  elements.errorBanner.hidden = false;
  state.retryAction = retryAction;
  elements.errorRetry.hidden = !retryAction;
}

function hideError() {
  elements.errorBanner.hidden = true;
  state.retryAction = null;
}

function setExportBusy(busy) {
  state.exportBusy = busy;
  if (elements.searchExportButton) elements.searchExportButton.disabled = busy || !state.results.length;
  if (elements.conversationExportButton) {
    elements.conversationExportButton.disabled = busy || state.isLoadingMessages || !state.currentConversationId;
  }
}

function makeExportLabel(text) {
  return createTextElement('span', text);
}

function makeExportSelect(id, label, options) {
  const wrapper = document.createElement('label');
  wrapper.className = 'export-format-control';
  wrapper.appendChild(makeExportLabel(label));
  const select = document.createElement('select');
  select.id = id;
  select.setAttribute('aria-label', label);
  for (const option of options) select.appendChild(new Option(option.label, option.value));
  wrapper.appendChild(select);
  return { wrapper, select };
}

function setupExportControls() {
  const searchHeading = elements.resultsHeading?.closest('.view-heading');
  if (searchHeading && !elements.searchExportButton) {
    const controls = document.createElement('div');
    controls.className = 'export-controls';
    const format = makeExportSelect('search-export-format', 'Search export format', [
      { label: 'CSV', value: 'csv' },
    ]);
    const disclosure = createTextElement('p', 'Downloads contain private chats. Search export includes loaded results only.', 'export-disclosure');
    const button = document.createElement('button');
    button.id = 'search-export-button';
    button.type = 'button';
    button.className = 'secondary-button';
    button.textContent = 'Download loaded search results (CSV)';
    button.addEventListener('click', exportSearchResults);
    controls.append(format.wrapper, button, disclosure);
    searchHeading.appendChild(controls);
    elements.searchExportFormat = format.select;
    elements.searchExportButton = button;
  }

  const conversationToolbar = elements.conversationHeading?.closest('.conversation-toolbar');
  if (conversationToolbar && !elements.conversationExportButton) {
    const controls = document.createElement('div');
    controls.className = 'export-controls';
    const format = makeExportSelect('conversation-export-format', 'Conversation export format', [
      { label: 'Readable HTML', value: 'html' },
      { label: 'Markdown', value: 'markdown' },
      { label: 'CSV', value: 'csv' },
    ]);
    const disclosure = createTextElement('p', 'Downloads contain private chats and include all messages in this conversation.', 'export-disclosure');
    const button = document.createElement('button');
    button.id = 'conversation-export-button';
    button.type = 'button';
    button.className = 'secondary-button';
    button.textContent = 'Download conversation (all messages)';
    button.addEventListener('click', exportConversation);
    controls.append(format.wrapper, button, disclosure);
    conversationToolbar.appendChild(controls);
    elements.conversationExportFormat = format.select;
    elements.conversationExportButton = button;
  }
  setExportBusy(false);
}

function exportIsCurrent(conversationId, generation) {
  return conversationId === state.currentConversationId && generation === state.exportGeneration;
}

function exportFormatDetails(format) {
  if (format === 'html') return { extension: '.html', mime: 'text/html;charset=utf-8' };
  if (format === 'markdown') return { extension: '.md', mime: 'text/markdown;charset=utf-8' };
  return { extension: '.csv', mime: 'text/csv;charset=utf-8' };
}

async function fetchConversationExportPage(conversationId, params) {
  if (typeof window.__localApi === 'function') {
    // The local worker's search API already exposes bounded offset pages and
    // the same message-only fields, including rows with null timestamps.
    const page = await api('/search', {
      q: '', conversation: conversationId, limit: Math.min(params.limit, 200), offset: params.offset,
    });
    return { message_count: page.match_count, messages: page.results };
  }
  return api(`/conversations/${conversationId}/messages`, params);
}

async function exportConversation() {
  const conversationId = state.currentConversationId;
  const generation = state.exportGeneration;
  if (state.exportBusy || !conversationId || state.isLoadingMessages) return;
  setExportBusy(true);
  try {
    const archive = await getArchiveExportModule();
    const messages = await archive.collectConversationMessages(
      fetchConversationExportPage,
      conversationId,
      { pageSize: 200, isCurrent: () => exportIsCurrent(conversationId, generation) },
    );
    if (!exportIsCurrent(conversationId, generation)) throw new archive.ExportCanceledError();
    const conversation = state.currentConversation || {
      conversation_id: conversationId,
      channel_name: elements.conversationHeading.textContent,
    };
    const format = elements.conversationExportFormat.value;
    const details = exportFormatDetails(format);
    let content;
    if (format === 'html') content = archive.serializeConversationHtml(conversation, messages);
    else if (format === 'markdown') content = archive.serializeConversationMarkdown(conversation, messages);
    else content = archive.serializeConversationCsv(conversation, messages);
    archive.downloadBlob(
      content,
      archive.sanitizeFilename(conversation.channel_name || `conversation-${conversationId}`, details.extension),
      details.mime,
    );
  } catch (error) {
    if (exportIsCurrent(conversationId, generation) && error?.name !== 'ExportCanceledError') {
      showError(`Could not export conversation: ${error.message}`);
    }
  } finally {
    if (exportIsCurrent(conversationId, generation)) setExportBusy(false);
  }
}

async function exportSearchResults() {
  if (state.exportBusy || !state.results.length) return;
  const results = state.results.slice();
  setExportBusy(true);
  try {
    const archive = await getArchiveExportModule();
    archive.downloadBlob(
      archive.serializeSearchResultsCsv(results),
      archive.sanitizeFilename('search-results-loaded-only', '.csv'),
      'text/csv;charset=utf-8',
    );
  } catch (error) {
    showError(`Could not export search results: ${error.message}`);
  } finally {
    setExportBusy(false);
  }
}

async function api(path, params = {}) {
  if (typeof window.__localApi === 'function') return window.__localApi(path, params);
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  }
  const url = `${API_BASE}${path}${query.size ? `?${query}` : ''}`;
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`Server returned an invalid response (${response.status})`);
  }
  if (!response.ok || !payload.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return payload.data;
}

function formatNumber(value) {
  return new Intl.NumberFormat().format(Number(value) || 0);
}

function formatDate(timestamp, fallback = '') {
  const date = timestamp ? new Date(Number(timestamp) * 1000) : new Date(fallback);
  if (Number.isNaN(date.getTime())) return fallback || 'Unknown time';
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(date);
}

function formatDateTime(timestamp, fallback = '') {
  const date = timestamp ? new Date(Number(timestamp) * 1000) : new Date(fallback);
  if (Number.isNaN(date.getTime())) return fallback || 'Unknown time';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(date);
}

function relativeTime(timestamp) {
  const seconds = Math.round((Date.now() - Number(timestamp) * 1000) / 1000);
  if (!Number.isFinite(seconds)) return 'Unknown time';
  const future = seconds < 0;
  const magnitude = Math.abs(seconds);
  const units = [[31536000, 'year'], [2592000, 'month'], [604800, 'week'], [86400, 'day'], [3600, 'hour'], [60, 'minute']];
  for (const [unitSeconds, unitName] of units) {
    if (magnitude >= unitSeconds) {
      const count = Math.floor(magnitude / unitSeconds);
      return future ? `in ${count} ${unitName}${count === 1 ? '' : 's'}` : `${count} ${unitName}${count === 1 ? '' : 's'} ago`;
    }
  }
  return future ? 'in a moment' : 'just now';
}

function colorForUsername(username) {
  const colors = ['orange', 'cyan', 'violet', 'emerald', 'rose', 'sky', 'amber', 'fuchsia'];
  let hash = 0;
  for (const character of String(username || '')) hash = ((hash << 5) - hash + character.codePointAt(0)) | 0;
  return colors[Math.abs(hash) % colors.length];
}

function normalizeConversationName(conversation) {
  return conversation?.channel_name || conversation?.channel_key || `Conversation ${conversation?.conversation_id ?? ''}`;
}

function setStats(stats) {
  elements.statsLine.textContent = `${formatNumber(stats.messages)} messages · ${formatNumber(stats.conversations)} conversations · ${formatNumber(stats.participants)} participants`;
}

function setSelectOptions(select, options, allLabel) {
  const previous = select.value;
  select.replaceChildren(new Option(allLabel, ''));
  for (const option of options) select.appendChild(option);
  if ([...select.options].some((option) => option.value === previous)) select.value = previous;
}

function populateFilters() {
  const conversationOptions = state.conversations.map((conversation) => new Option(
    `${normalizeConversationName(conversation)} (${formatNumber(conversation.message_count)})`,
    String(conversation.conversation_id),
  ));
  setSelectOptions(elements.conversationFilter, conversationOptions, 'All conversations');
  const participantOptions = state.participants.map((username) => new Option(username, username));
  setSelectOptions(elements.usernameFilter, participantOptions, 'All senders');
  elements.conversationFilter.value = state.filters.conversation;
  elements.usernameFilter.value = state.filters.username;
  elements.fromFilter.value = state.filters.from;
  elements.toFilter.value = state.filters.to;
}

function parseRoute() {
  const rawHash = window.location.hash.replace(/^#\/?/, '');
  const [pathPart, queryPart = ''] = rawHash.split('?');
  const routeParams = new URLSearchParams(queryPart);
  if (pathPart.startsWith('conversation/')) {
    const id = Number.parseInt(pathPart.slice('conversation/'.length), 10);
    if (Number.isInteger(id)) {
      return { type: 'conversation', id, query: routeParams.get('q') || '', focus: routeParams.get('focus') || '' };
    }
  }
  return { type: 'search', query: routeParams.get('q') || '' };
}

function updateSearchHash() {
  const params = new URLSearchParams();
  if (state.query) params.set('q', state.query);
  const hash = params.size ? `#/search?${params}` : '#/search';
  if (window.location.hash !== hash) window.history.pushState(null, '', hash);
}

function updateConversationHash(conversationId, query = '', focus = '') {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (focus) params.set('focus', focus);
  const suffix = params.size ? `?${params}` : '';
  const hash = `#/conversation/${conversationId}${suffix}`;
  if (window.location.hash !== hash) window.history.pushState(null, '', hash);
}

function searchParams(offset = 0, limit = SEARCH_PAGE_SIZE) {
  return {
    q: state.query,
    conversation: state.filters.conversation,
    username: state.filters.username,
    from: state.filters.from,
    to: state.filters.to,
    limit,
    offset,
  };
}

async function runKeywordSearchAll() {
  const results = [];
  let offset = 0;
  let matchCount = 0;
  while (true) {
    const page = await api('/search', searchParams(offset, 200));
    results.push(...(page.results || []));
    matchCount = Number(page.match_count) || results.length;
    if (!page.results?.length || results.length >= matchCount) break;
    offset += page.results.length;
  }
  return { results, match_count: matchCount, query_time_ms: 0 };
}

async function runSemanticSearch() {
  const token = ++state.semanticQueryToken;
  const started = performance.now();
  if (typeof window.__semanticQuery !== 'function') throw new Error('Meaning search is available only in the browser-local app');
  const semantic = await window.__semanticQuery(state.query, state.filters, { limit: 100000, offset: 0 });
  if (token !== state.semanticQueryToken) return null;
  const queryTimeMs = Math.round(performance.now() - started);
  window.__semanticBenchmark = {
    ...(window.__semanticBenchmark || {}),
    last_query: { ...semantic.timings, ui_ms: queryTimeMs },
  };
  return { ...semantic, query_time_ms: queryTimeMs };
}

function pageResults(data, offset) {
  return {
    ...data,
    results: data.results.slice(offset, offset + SEARCH_PAGE_SIZE),
  };
}

function renderSnippet(container, snippet, query) {
  container.replaceChildren();
  const source = String(snippet || '');
  if (!query) {
    container.textContent = source;
    return;
  }
  const markerPattern = /\[match\]([\s\S]*?)\[\/match\]/gi;
  let cursor = 0;
  let match;
  while ((match = markerPattern.exec(source))) {
    if (match.index > cursor) container.appendChild(document.createTextNode(source.slice(cursor, match.index)));
    const mark = document.createElement('mark');
    mark.textContent = match[1];
    container.appendChild(mark);
    cursor = match.index + match[0].length;
  }
  if (cursor < source.length) container.appendChild(document.createTextNode(source.slice(cursor)));
  if (!source && query) container.textContent = 'Matching message';
}

function stopCardNavigation(event) {
  event.stopPropagation();
}

function makeMediaPreviewControls(text) {
  const urls = extractAllowlistedMediaUrls(text);
  if (!urls.length) return null;
  const previews = document.createElement('div');
  previews.className = 'media-previews';
  previews.setAttribute('aria-label', 'Optional Reddit image previews');
  for (const [index, url] of urls.entries()) {
    const preview = document.createElement('div');
    preview.className = 'media-preview';
    const disclosure = createTextElement(
      'span',
      'Loads from Reddit only when requested.',
      'media-preview-disclosure',
    );
    const loadButton = document.createElement('button');
    loadButton.type = 'button';
    loadButton.className = 'media-preview-load secondary-button';
    loadButton.textContent = `Load image from Reddit${urls.length > 1 ? ` (${index + 1})` : ''}`;
    loadButton.addEventListener('click', stopCardNavigation);
    const originalLink = document.createElement('a');
    originalLink.className = 'media-preview-link';
    originalLink.href = url;
    originalLink.target = '_blank';
    originalLink.rel = 'noopener noreferrer';
    originalLink.referrerPolicy = 'no-referrer';
    originalLink.setAttribute('referrerpolicy', 'no-referrer');
    originalLink.textContent = 'Open original media link';
    originalLink.addEventListener('click', stopCardNavigation);
    const status = document.createElement('span');
    status.className = 'media-preview-status';
    status.setAttribute('role', 'status');
    const image = document.createElement('img');
    image.className = 'media-preview-image';
    image.alt = 'Reddit media preview';
    image.loading = 'lazy';
    image.referrerPolicy = 'no-referrer';
    image.setAttribute('referrerpolicy', 'no-referrer');
    image.decoding = 'async';
    image.addEventListener('click', stopCardNavigation);
    image.hidden = true;
    image.addEventListener('load', () => {
      image.hidden = false;
      loadButton.hidden = true;
      status.textContent = '';
    });
    image.addEventListener('error', () => {
      image.hidden = true;
      loadButton.hidden = false;
      loadButton.disabled = false;
      loadButton.textContent = 'Retry loading image from Reddit';
      status.textContent = 'Image unavailable. The original link is still available.';
    });
    loadButton.addEventListener('click', () => {
      loadButton.disabled = true;
      loadButton.textContent = 'Loading image from Reddit…';
      status.textContent = '';
      image.hidden = false;
      image.removeAttribute('src');
      image.src = url;
    });
    preview.append(disclosure, loadButton, originalLink, status, image);
    previews.appendChild(preview);
  }
  return previews;
}

function makeResultCard(result) {
  const article = document.createElement('article');
  article.className = 'result-card';
  article.tabIndex = 0;
  article.dataset.messageId = result.message_id;
  article.dataset.conversationId = result.conversation_id;
  const top = document.createElement('div');
  top.className = 'result-topline';
  const sender = createTextElement('span', result.username || 'Unknown sender', `sender-name sender-${colorForUsername(result.username)}`);
  const time = createTextElement('time', relativeTime(result.created_ts), 'message-time');
  time.title = formatDateTime(result.created_ts, result.created_at);
  top.append(sender, time);
  const snippet = document.createElement('p');
  snippet.className = 'result-snippet';
  renderSnippet(snippet, result.snippet || result.message, state.query);
  const mediaPreviews = makeMediaPreviewControls(result.message || result.snippet);
  const footer = document.createElement('div');
  footer.className = 'result-footer';
  const conversationButton = document.createElement('button');
  conversationButton.className = 'conversation-link';
  conversationButton.type = 'button';
  conversationButton.textContent = `# ${result.conversation_name || `Conversation ${result.conversation_id}`}`;
  conversationButton.title = 'Open conversation';
  conversationButton.addEventListener('click', (event) => {
    event.stopPropagation();
    openConversation(result.conversation_id, state.query, result.message_id);
  });
  if (result.subreddit) footer.appendChild(createTextElement('span', `r/${result.subreddit}`, 'subreddit'));
  footer.appendChild(conversationButton);
  article.append(top, snippet);
  if (mediaPreviews) article.appendChild(mediaPreviews);
  article.appendChild(footer);
  article.addEventListener('click', () => openConversation(result.conversation_id, state.query, result.message_id));
  article.addEventListener('keydown', (event) => {
    if (event.target instanceof Element && event.target.closest('.media-previews')) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openConversation(result.conversation_id, state.query, result.message_id);
    }
  });
  return article;
}

function renderResults(append = false, newStart = 0) {
  if (!append) elements.resultsList.replaceChildren();
  const fragment = document.createDocumentFragment();
  for (const result of state.results.slice(append ? newStart : 0)) fragment.appendChild(makeResultCard(result));
  elements.resultsList.appendChild(fragment);
  elements.resultCount.textContent = state.matchCount
    ? `${formatNumber(state.matchCount)} ${state.matchCount === 1 ? 'message' : 'messages'}${state.queryTimeMs ? ` · ${state.queryTimeMs} ms` : ''}`
    : '';
  elements.loadMore.hidden = !state.hasMoreResults;
  elements.loadMore.disabled = false;
  setExportBusy(state.exportBusy);
}

async function runSearch({ append = false, updateHash = true } = {}) {
  if (append) elements.loadMore.disabled = true;
  const requestToken = ++state.searchRequestToken;
  try {
    const offset = append ? state.resultOffset : 0;
    const keywordData = state.searchMode === 'both'
      ? await runKeywordSearchAll()
      : await api('/search', searchParams(offset));
    let data = keywordData;
    if (state.searchMode === 'meaning' || state.searchMode === 'both') {
      const semanticData = await runSemanticSearch();
      if (semanticData) {
        let semanticResults = semanticData.results;
        // In Both mode, preserve FTS phrase/prefix/exclusion semantics rather
        // than allowing a semantic-only result to bypass a lexical operator.
        if (state.searchMode === 'both' && /(?:["*]|(?:^|\s)-\S)/u.test(state.query)) {
          const keywordIds = new Set(keywordData.results.map((result) => String(result.message_id)));
          semanticResults = semanticResults.filter((result) => keywordIds.has(String(result.message_id)));
        }
        data = state.searchMode === 'meaning'
          ? pageResults(semanticData, offset)
          : pageResults(window.__reciprocalRankFusion(keywordData.results, semanticResults, { limit: SEARCH_PAGE_SIZE, offset: 0 }), offset);
        data.query_time_ms = Number(keywordData.query_time_ms || 0) + Number(semanticData.query_time_ms || 0);
      }
    }
    if (requestToken !== state.searchRequestToken) return;
    const incoming = Array.isArray(data.results) ? data.results : [];
    const previousResultCount = state.results.length;
    state.results = append ? state.results.concat(incoming) : incoming;
    state.resultOffset = state.results.length;
    state.matchCount = Number(data.match_count) || state.results.length;
    state.queryTimeMs = Number(data.query_time_ms) || 0;
    state.hasMoreResults = state.results.length < state.matchCount && incoming.length > 0;
    renderResults(append, previousResultCount);
    if (!state.results.length) renderNoResults();
    if (updateHash) updateSearchHash();
    hideError();
    elements.emptyDatabase.hidden = true;
  } catch (error) {
    if (requestToken !== state.searchRequestToken) return;
    showError(`Search failed: ${error.message}`, () => runSearch({ append, updateHash }));
    if (!append) renderNoResults('Unable to search right now.');
  }
}

function renderNoResults(message = '') {
  elements.resultsList.replaceChildren();
  const empty = document.createElement('div');
  empty.className = 'empty-state';
  const icon = createTextElement('div', '⌕', 'empty-state-icon');
  const heading = createTextElement('h3', message || (state.query ? 'No messages found' : 'No messages yet'));
  const text = createTextElement('p', state.query
    ? 'Try fewer words, a shorter phrase, or check whether a filter is narrowing things down.'
    : 'Your imported messages will appear here.');
  empty.append(icon, heading, text);
  elements.resultsList.appendChild(empty);
  elements.resultCount.textContent = state.query ? '0 messages' : '';
  elements.loadMore.hidden = true;
}

function renderConversationList() {
  const needle = state.sidebarQuery.trim().toLocaleLowerCase();
  const visible = state.conversations
    .filter((conversation) => normalizeConversationName(conversation).toLocaleLowerCase().includes(needle))
    .slice(0, MAX_CONVERSATIONS);
  elements.conversationList.replaceChildren();
  elements.conversationListCount.textContent = `${visible.length}${state.conversations.length > MAX_CONVERSATIONS ? '+' : ''}`;
  for (const conversation of visible) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `conversation-list-item${Number(conversation.conversation_id) === state.currentConversationId ? ' selected' : ''}`;
    button.addEventListener('click', () => openConversation(conversation.conversation_id, state.conversationQuery));
    const title = createTextElement('span', normalizeConversationName(conversation), 'conversation-item-name');
    const details = createTextElement('span', `${formatNumber(conversation.message_count)} messages · ${formatDate(conversation.last_ts)}`, 'conversation-item-meta');
    button.append(title, details);
    elements.conversationList.appendChild(button);
  }
  if (!visible.length) elements.conversationList.appendChild(createTextElement('p', 'No chats match that filter.', 'sidebar-empty'));
}

function setView(view) {
  const conversation = view === 'conversation';
  elements.searchView.hidden = conversation;
  elements.conversationView.hidden = !conversation;
}

function resetMessagePane() {
  elements.conversationMessages.replaceChildren();
  elements.messagesStatus.textContent = 'Loading messages…';
  elements.messagesStatus.hidden = false;
  elements.messagesEndStatus.textContent = '';
  state.messages = [];
  state.messageBefore = null;
  state.messageBeforeId = null;
  state.messageAfter = null;
  state.messageAfterId = null;
  state.messageCount = 0;
  state.hasOlderMessages = true;
  state.hasNewerMessages = false;
  state.sidebarQuery = '';
  elements.conversationListSearch.value = '';
}

function renderHighlight(text, query) {
  const source = String(text || '');
  const terms = extractHighlightTerms(query);
  if (!terms.length) return document.createTextNode(source);
  const pattern = new RegExp(`(${terms.map(escapeRegExp).join('|')})`, 'gi');
  const fragment = document.createDocumentFragment();
  let cursor = 0;
  let match;
  while ((match = pattern.exec(source))) {
    if (match.index > cursor) fragment.appendChild(document.createTextNode(source.slice(cursor, match.index)));
    const mark = document.createElement('mark');
    mark.className = 'message-match';
    mark.textContent = match[0];
    fragment.appendChild(mark);
    cursor = match.index + match[0].length;
  }
  if (cursor < source.length) fragment.appendChild(document.createTextNode(source.slice(cursor)));
  return fragment;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractHighlightTerms(query) {
  const terms = [];
  const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|(-?\S+)/g;
  let match;
  while ((match = pattern.exec(query || ''))) {
    const term = (match[1] || match[2] || '').replace(/^[-+]/, '').replace(/\*$/, '').trim();
    if (term.length > 1 && !terms.some((existing) => existing.toLocaleLowerCase() === term.toLocaleLowerCase())) terms.push(term);
  }
  return terms;
}

function makeMessageBubble(message) {
  const article = document.createElement('article');
  article.className = 'message-row';
  article.id = `msg-${message.message_id}`;
  article.dataset.messageId = message.message_id;
  const bubble = document.createElement('div');
  bubble.className = 'message-bubble';
  const header = document.createElement('div');
  header.className = 'message-header';
  const sender = createTextElement('span', message.username || 'Unknown sender', `sender-name sender-${colorForUsername(message.username)}`);
  const time = createTextElement('time', formatDateTime(message.created_ts, message.created_at), 'message-time');
  time.title = formatDateTime(message.created_ts, message.created_at);
  header.append(sender, time);
  const body = document.createElement('div');
  body.className = 'message-body';
  body.appendChild(renderHighlight(message.message, state.conversationQuery));
  bubble.append(header, body);
  const mediaPreviews = makeMediaPreviewControls(message.message);
  if (mediaPreviews) bubble.appendChild(mediaPreviews);
  if (message.subreddit) bubble.appendChild(createTextElement('span', `r/${message.subreddit}`, 'message-subreddit'));
  article.appendChild(bubble);
  return article;
}

function renderMessagesInBatches(messages, prepend = false, preserveScroll = false,
                            onRendered = null, isCurrent = () => true) {
  return new Promise((resolve) => {
    let index = 0;
    const prependAnchor = prepend ? elements.conversationMessages.firstElementChild : null;
    const firstHeight = elements.messagesScroll.scrollHeight;
    const firstTop = elements.messagesScroll.scrollTop;
    const renderBatch = () => {
      if (!isCurrent()) {
        resolve(false);
        return;
      }
      const batch = messages.slice(index, index + MESSAGE_RENDER_BATCH);
      if (batch.length) {
        const fragment = document.createDocumentFragment();
        for (const message of batch) fragment.appendChild(makeMessageBubble(message));
        if (prepend && prependAnchor?.parentNode === elements.conversationMessages) {
          elements.conversationMessages.insertBefore(fragment, prependAnchor);
        } else if (prepend) {
          elements.conversationMessages.prepend(fragment);
        } else {
          elements.conversationMessages.appendChild(fragment);
        }
        index += batch.length;
        window.requestAnimationFrame(renderBatch);
        return;
      }
      if (prepend && preserveScroll) elements.messagesScroll.scrollTop = firstTop + (elements.messagesScroll.scrollHeight - firstHeight);
      if (onRendered) onRendered();
      resolve(true);
    };
    window.requestAnimationFrame(renderBatch);
  });
}

function focusMessage(messageId) {
  if (!messageId) return;
  const target = document.getElementById(`msg-${messageId}`);
  if (!target) return;
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  target.classList.add('flash-message');
  window.setTimeout(() => target.classList.remove('flash-message'), 1800);
}

// Messages render in async rAF batches; the focus target may not exist until
// a later batch. Poll for it briefly instead of checking once.
function focusMessageWhenRendered(messageId) {
  if (!messageId) return;
  const deadline = performance.now() + 2000;
  const attempt = () => {
    const target = document.getElementById(`msg-${messageId}`);
    if (target) {
      focusMessage(messageId);
      return;
    }
    if (performance.now() < deadline) window.requestAnimationFrame(attempt);
  };
  window.requestAnimationFrame(attempt);
}

function updateConversationHeader(conversation) {
  elements.conversationHeading.textContent = normalizeConversationName(conversation);
  const parts = [conversation.conversation_type, `${formatNumber(conversation.message_count)} messages`];
  if (conversation.subreddit) parts.push(`r/${conversation.subreddit}`);
  elements.conversationMeta.textContent = parts.filter(Boolean).join(' · ');
}

function updateMessageBoundaryStatus() {
  if (!state.messages.length) {
    elements.messagesEndStatus.textContent = 'This conversation has no messages.';
  } else {
    elements.messagesEndStatus.textContent = state.hasNewerMessages ? '' : 'Newest message';
  }
}

async function loadMessages({ direction = 'initial', focus = '' } = {}) {
  if (state.isLoadingMessages || !state.currentConversationId) return false;
  const conversationId = state.currentConversationId;
  const conversationToken = state.conversationLoadToken;
  state.isLoadingMessages = true;
  setExportBusy(state.exportBusy);
  const token = ++state.messageRequestToken;
  const params = { limit: direction === 'initial' ? INITIAL_MESSAGE_PAGE_SIZE : MESSAGE_PAGE_SIZE };
  if (direction === 'older' && state.messageBefore !== null && state.messageBeforeId !== null) {
    params.before = state.messageBefore;
    params.before_id = state.messageBeforeId;
  }
  if (direction === 'newer' && state.messageAfter !== null && state.messageAfterId !== null) {
    params.after = state.messageAfter;
    params.after_id = state.messageAfterId;
  }
  const isCurrent = () => token === state.messageRequestToken
    && conversationToken === state.conversationLoadToken
    && conversationId === state.currentConversationId;
  try {
    const data = await api(`/conversations/${conversationId}/messages`, params);
    if (!isCurrent()) return false;
    const incoming = Array.isArray(data.messages) ? data.messages : [];
    state.messageCount = Number(data.message_count) || 0;
    if (direction === 'initial') {
      state.messages = incoming;
      state.messageBefore = incoming.length ? incoming[0].created_ts : null;
      state.messageBeforeId = incoming.length ? incoming[0].message_id : null;
      state.messageAfter = incoming.length ? incoming[incoming.length - 1].created_ts : null;
      state.messageAfterId = incoming.length ? incoming[incoming.length - 1].message_id : null;
      state.hasOlderMessages = incoming.length > 0 && state.messageCount > incoming.length;
      state.hasNewerMessages = false;
      elements.messagesStatus.hidden = true;
      updateMessageBoundaryStatus();
      await renderMessagesInBatches(incoming, false, false,
        () => focusMessageWhenRendered(focus || state.pendingMessageId), isCurrent);
    } else if (direction === 'older') {
      const existing = new Set(state.messages.map((message) => message.message_id));
      const unique = incoming.filter((message) => !existing.has(message.message_id));
      state.messages = unique.concat(state.messages);
      if (incoming.length) {
        state.messageBefore = incoming[0].created_ts;
        state.messageBeforeId = incoming[0].message_id;
      }
      state.hasOlderMessages = incoming.length > 0 && state.messages.length < state.messageCount;
      await renderMessagesInBatches(unique, true, true, null, isCurrent);
      updateMessageBoundaryStatus();
    } else {
      const existing = new Set(state.messages.map((message) => message.message_id));
      const unique = incoming.filter((message) => !existing.has(message.message_id));
      state.messages = state.messages.concat(unique);
      if (incoming.length) {
        state.messageAfter = incoming[incoming.length - 1].created_ts;
        state.messageAfterId = incoming[incoming.length - 1].message_id;
      }
      state.hasNewerMessages = incoming.length > 0 && state.messages.length < state.messageCount;
      await renderMessagesInBatches(unique, false, false, null, isCurrent);
      updateMessageBoundaryStatus();
    }
    hideError();
    return true;
  } catch (error) {
    if (!isCurrent()) return false;
    showError(`Could not load conversation: ${error.message}`, () => loadMessages({ direction, focus }));
    elements.messagesStatus.textContent = 'Could not load messages.';
    elements.messagesStatus.hidden = false;
    return false;
  } finally {
    if (isCurrent()) {
      state.isLoadingMessages = false;
      setExportBusy(state.exportBusy);
    }
  }
}

async function openConversation(conversationId, query = '', focus = '') {
  const id = Number(conversationId);
  if (!Number.isInteger(id)) return;
  // A new route owns the pane immediately. The old request may still resolve,
  // but its token and conversation generation no longer match this view.
  const conversationToken = ++state.conversationLoadToken;
  ++state.exportGeneration;
  ++state.messageRequestToken;
  state.exportBusy = false;
  state.isLoadingMessages = false;
  state.currentConversationId = id;
  state.conversationQuery = query || '';
  state.pendingMessageId = focus || '';
  state.conversationQueryFromRoute = query || '';
  updateConversationHash(id, query, focus);
  setView('conversation');
  resetMessagePane();
  renderConversationList();
  const conversation = state.conversations.find((item) => Number(item.conversation_id) === id);
  state.currentConversation = conversation || null;
  if (conversation) updateConversationHeader(conversation);
  else elements.conversationHeading.textContent = `Conversation ${id}`;
  elements.messagesScroll.scrollTop = 0;
  await loadMessages({ direction: 'initial', focus });
  if (conversationToken !== state.conversationLoadToken) return;
  let olderPages = 0;
  while (focus && !state.messages.some((message) => message.message_id === focus)
         && state.hasOlderMessages && olderPages < 10) {
    olderPages += 1;
    const loaded = await loadMessages({ direction: 'older' });
    if (conversationToken !== state.conversationLoadToken || !loaded) return;
  }
  if (conversationToken !== state.conversationLoadToken) return;
  if (focus && state.messages.some((message) => message.message_id === focus)) {
    focusMessageWhenRendered(focus);
  }
}

function handleScroll() {
  const scroll = elements.messagesScroll;
  if (scroll.scrollTop < 140 && state.hasOlderMessages && !state.isLoadingMessages) loadMessages({ direction: 'older' });
  if (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 140 && state.hasNewerMessages && !state.isLoadingMessages) loadMessages({ direction: 'newer' });
}

async function loadConversations() {
  const data = await api('/conversations', { limit: 5000, offset: 0 });
  state.conversations = Array.isArray(data) ? data : [];
  const participantSet = new Set();
  for (const conversation of state.conversations) {
    if (Array.isArray(conversation.participants)) for (const participant of conversation.participants) participantSet.add(participant);
  }
  state.participants = [...participantSet].sort((a, b) => a.localeCompare(b));
  populateFilters();
  renderConversationList();
}

async function loadStats() {
  try {
    const stats = await api('/stats');
    setStats(stats);
    if (!Number(stats.messages) && !Number(stats.conversations)) elements.emptyDatabase.hidden = false;
  } catch {
    elements.statsLine.textContent = 'Stats unavailable';
    elements.emptyDatabase.hidden = false;
    setView('search');
    showError(typeof window.__localApi === 'function'
      ? 'Could not read the browser archive. Choose your export above and click Import archive.'
      : 'No data yet — run ingest.py, then retry.', loadApplicationData);
  }
}

async function loadApplicationData() {
  hideError();
  try {
    await Promise.all([loadStats(), loadConversations()]);
    if (!elements.emptyDatabase.hidden) {
      setView('search');
      state.query = '';
      state.currentConversationId = null;
      state.messages = [];
      elements.searchInput.value = '';
      renderNoResults();
      return;
    }
    await routeFromHash();
  } catch (error) {
    elements.emptyDatabase.hidden = false;
    setView('search');
    showError(`Could not load chat data: ${error.message}`, loadApplicationData);
  }
}

async function routeFromHash() {
  const route = parseRoute();
  if (route.type === 'conversation') {
    await openConversation(route.id, route.query, route.focus);
    return;
  }
  state.query = route.query;
  elements.searchInput.value = state.query;
  setView('search');
  await runSearch({ updateHash: false });
  if (!state.results.length) renderNoResults();
}

function scheduleSearch() {
  window.clearTimeout(searchDebounce);
  searchDebounce = window.setTimeout(() => {
    state.query = elements.searchInput.value.trim();
    runSearch();
  }, 300);
}

function bindEvents() {
  elements.searchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    window.clearTimeout(searchDebounce);
    state.query = elements.searchInput.value.trim();
    runSearch();
  });
  elements.searchInput.addEventListener('input', scheduleSearch);
  elements.clearSearch.addEventListener('click', () => {
    elements.searchInput.value = '';
    state.query = '';
    runSearch();
    elements.searchInput.focus();
  });
  elements.searchMode?.addEventListener('change', () => {
    state.searchMode = elements.searchMode.value || 'keywords';
    runSearch();
  });
  window.addEventListener('search-mode-changed', () => {
    if (elements.searchMode) state.searchMode = elements.searchMode.value || 'keywords';
    if (elements.searchMode && !elements.searchMode.options[1].disabled) {
      state.semanticReady = true;
    }
    runSearch();
  });
  const filterChanged = () => {
    state.filters = {
      conversation: elements.conversationFilter.value,
      username: elements.usernameFilter.value,
      from: elements.fromFilter.value,
      to: elements.toFilter.value,
    };
    runSearch();
  };
  for (const control of [elements.conversationFilter, elements.usernameFilter, elements.fromFilter, elements.toFilter]) control.addEventListener('change', filterChanged);
  elements.clearFilters.addEventListener('click', () => {
    elements.conversationFilter.value = '';
    elements.usernameFilter.value = '';
    elements.fromFilter.value = '';
    elements.toFilter.value = '';
    filterChanged();
  });
  elements.loadMore.addEventListener('click', () => runSearch({ append: true }));
  elements.errorDismiss.addEventListener('click', hideError);
  elements.errorRetry.addEventListener('click', () => state.retryAction?.());
  elements.emptyRetry.addEventListener('click', loadApplicationData);
  elements.backToResults.addEventListener('click', () => {
    setView('search');
    updateSearchHash();
    elements.searchInput.focus();
  });
  elements.conversationListSearch.addEventListener('input', () => {
    window.clearTimeout(conversationSearchDebounce);
    conversationSearchDebounce = window.setTimeout(() => {
      state.sidebarQuery = elements.conversationListSearch.value;
      renderConversationList();
    }, 120);
  });
  elements.messagesScroll.addEventListener('scroll', handleScroll, { passive: true });
  window.addEventListener('hashchange', () => routeFromHash().catch((error) => showError(error.message)));
  document.addEventListener('keydown', (event) => {
    const target = event.target;
    const isTyping = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
    if (event.key === '/' && !isTyping) {
      event.preventDefault();
      elements.searchInput.focus();
      elements.searchInput.select();
    } else if (event.key === 'Escape' && target === elements.searchInput && elements.searchInput.value) {
      elements.clearSearch.click();
    } else if (!isTyping && elements.searchView.hidden === false && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      navigateResults(event.key === 'ArrowDown' ? 1 : -1);
    }
  });
}

function navigateResults(direction) {
  const cards = [...elements.resultsList.querySelectorAll('.result-card')];
  if (!cards.length) return;
  const current = cards.indexOf(document.activeElement);
  const next = current < 0 ? (direction > 0 ? 0 : cards.length - 1) : (current + direction + cards.length) % cards.length;
  cards[next].focus();
}

async function init() {
  cacheElements();
  setupExportControls();
  bindEvents();
  window.reloadChatApplication = loadApplicationData;
  window.addEventListener('local-data-changed', () => {
    ++state.exportGeneration;
    ++state.messageRequestToken;
    state.exportBusy = false;
    state.isLoadingMessages = false;
    state.currentConversationId = null;
    state.currentConversation = null;
    state.messages = [];
    setExportBusy(false);
    setView('search');
    loadApplicationData();
  });
  await loadApplicationData();
}

init();
