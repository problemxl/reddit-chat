import {
  LINK_PAGE_SIZE,
  buildLinkIndex,
  filterLinkIndex,
  paginateLinks,
  sortLinks,
} from './link-library.js';

const elements = {};
const state = {
  open: false,
  generation: 0,
  loading: false,
  index: null,
  visible: [],
  offset: 0,
  query: '',
  filters: { domain: '', conversation: '', sender: '', from: '', to: '', kind: '' },
  sort: 'recent',
  getSnapshot: null,
};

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

function formatDate(timestamp, fallback = '') {
  const date = timestamp ? new Date(Number(timestamp) * 1000) : new Date(fallback);
  if (Number.isNaN(date.getTime())) return fallback || 'Unknown time';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function safeExternalAnchor(url, label = url) {
  const anchor = document.createElement('a');
  anchor.className = 'link-library-url';
  anchor.href = url;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer no-referrer';
  anchor.referrerPolicy = 'no-referrer';
  anchor.setAttribute('referrerpolicy', 'no-referrer');
  anchor.textContent = label;
  return anchor;
}

function setStatus(message) {
  if (elements.status) elements.status.textContent = message;
}

function setPanelVisibility(visible) {
  state.open = visible;
  elements.panel.hidden = !visible;
  elements.searchView.hidden = visible;
  if (visible) elements.conversationView.hidden = true;
  elements.openButton.setAttribute('aria-expanded', String(visible));
}

function hidePanel() {
  state.open = false;
  elements.panel.hidden = true;
  elements.openButton.setAttribute('aria-expanded', 'false');
}

function clearSelect(select, label) {
  select.replaceChildren(new Option(label, ''));
}

function populateFilters() {
  const links = state.index?.links || [];
  const domains = [...new Set(links.map((link) => link.hostname))].sort((a, b) => a.localeCompare(b));
  const conversations = new Map();
  const senders = new Set();
  for (const link of links) {
    for (const occurrence of link.occurrences) {
      conversations.set(occurrence.conversationId, occurrence.conversationName || `Conversation ${occurrence.conversationId}`);
      senders.add(occurrence.sender);
    }
  }
  clearSelect(elements.domain, 'All domains');
  for (const domain of domains) elements.domain.appendChild(new Option(domain, domain));
  clearSelect(elements.conversation, 'All conversations');
  for (const [id, name] of [...conversations.entries()].sort((a, b) => a[1].localeCompare(b[1]))) {
    elements.conversation.appendChild(new Option(name, id));
  }
  clearSelect(elements.sender, 'All senders');
  for (const sender of [...senders].sort((a, b) => a.localeCompare(b))) {
    elements.sender.appendChild(new Option(sender || 'Unknown sender', sender));
  }
  elements.domain.value = state.filters.domain;
  elements.conversation.value = state.filters.conversation;
  elements.sender.value = state.filters.sender;
}

function currentFilteredLinks() {
  const filtered = filterLinkIndex(state.index || { links: [] }, state.filters);
  const query = state.query.trim().toLocaleLowerCase();
  if (!query) return filtered;
  const links = filtered.links.filter((link) => link.url.toLocaleLowerCase().includes(query)
    || link.hostname.toLocaleLowerCase().includes(query));
  return {
    links,
    uniqueCount: links.length,
    occurrenceCount: links.reduce((sum, link) => sum + link.occurrences.length, 0),
  };
}

function renderCounts(filtered) {
  elements.count.textContent = `${formatNumber(filtered.uniqueCount)} unique URL${filtered.uniqueCount === 1 ? '' : 's'} · ${formatNumber(filtered.occurrenceCount)} occurrence${filtered.occurrenceCount === 1 ? '' : 's'}`;
}

function makeCopyButton(url) {
  const button = textElement('button', 'Copy URL', 'secondary-button link-library-copy');
  button.type = 'button';
  button.addEventListener('click', async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(url);
      button.textContent = 'Copied';
      window.setTimeout(() => { button.textContent = 'Copy URL'; }, 1400);
    } catch {
      button.textContent = 'Copy unavailable';
      window.setTimeout(() => { button.textContent = 'Copy URL'; }, 1800);
    }
  });
  return button;
}

function makeMediaControls(url) {
  const wrapper = textElement('div', '', 'link-library-media');
  wrapper.appendChild(textElement('span', 'Media preview loads only after you request it.', 'link-library-media-note'));
  const load = textElement('button', 'Load image from Reddit', 'secondary-button');
  load.type = 'button';
  const status = textElement('span', '', 'link-library-media-status');
  status.setAttribute('role', 'status');
  const image = document.createElement('img');
  image.className = 'link-library-image';
  image.alt = 'Reddit media preview';
  image.loading = 'lazy';
  image.decoding = 'async';
  image.referrerPolicy = 'no-referrer';
  image.setAttribute('referrerpolicy', 'no-referrer');
  image.hidden = true;
  image.addEventListener('load', () => {
    image.hidden = false;
    load.hidden = true;
    status.textContent = '';
  });
  image.addEventListener('error', () => {
    image.hidden = true;
    load.hidden = false;
    load.disabled = false;
    load.textContent = 'Retry loading image from Reddit';
    status.textContent = 'Image unavailable. The original link is still available.';
  });
  load.addEventListener('click', () => {
    load.disabled = true;
    load.textContent = 'Loading image from Reddit…';
    image.hidden = false;
    image.removeAttribute('src');
    image.src = url;
  });
  wrapper.append(load, status, image);
  return wrapper;
}

function sourceRow(occurrence) {
  const row = document.createElement('div');
  row.className = 'link-library-source';
  const details = textElement('span', `${occurrence.sender || 'Unknown sender'} · ${occurrence.conversationName || `Conversation ${occurrence.conversationId}`} · ${formatDate(occurrence.createdTs, occurrence.createdAt)}`, 'link-library-source-meta');
  const jump = textElement('button', 'Open message', 'text-button link-library-jump');
  jump.type = 'button';
  jump.addEventListener('click', () => {
    const params = new URLSearchParams();
    params.set('focus', occurrence.messageId);
    window.location.hash = `#/conversation/${encodeURIComponent(String(occurrence.conversationId))}?${params.toString()}`;
  });
  row.append(details, jump);
  return row;
}

function linkCard(link) {
  const card = document.createElement('article');
  card.className = 'link-library-card';
  const header = document.createElement('div');
  header.className = 'link-library-card-header';
  header.appendChild(safeExternalAnchor(link.url));
  const actions = document.createElement('div');
  actions.className = 'link-library-actions';
  actions.appendChild(makeCopyButton(link.url));
  actions.appendChild(textElement('span', `${formatNumber(link.occurrences.length)} occurrence${link.occurrences.length === 1 ? '' : 's'}`, 'link-library-occurrence-count'));
  header.appendChild(actions);
  card.appendChild(header);
  if (link.isMedia) card.appendChild(makeMediaControls(link.url));
  const sources = textElement('div', '', 'link-library-sources');
  sources.appendChild(textElement('h3', 'Sources', 'link-library-sources-heading'));
  const sourceLimit = 5;
  for (const occurrence of link.occurrences.slice(0, sourceLimit)) sources.appendChild(sourceRow(occurrence));
  if (link.occurrences.length > sourceLimit) {
    sources.appendChild(textElement('p', `${formatNumber(link.occurrences.length - sourceLimit)} more source occurrences`, 'link-library-more-sources'));
  }
  card.appendChild(sources);
  return card;
}

function render(reset = true) {
  const filtered = currentFilteredLinks();
  const sorted = sortLinks(filtered.links, state.sort);
  const page = paginateLinks(sorted, { offset: reset ? 0 : state.offset, limit: LINK_PAGE_SIZE });
  if (reset) {
    state.visible = page.items;
    state.offset = page.items.length;
    elements.list.replaceChildren();
  } else {
    state.visible = state.visible.concat(page.items);
    state.offset += page.items.length;
  }
  renderCounts(filtered);
  const fragment = document.createDocumentFragment();
  const items = reset ? page.items : page.items;
  for (const link of items) fragment.appendChild(linkCard(link));
  elements.list.appendChild(fragment);
  elements.loadMore.hidden = !page.hasMore;
  if (!filtered.uniqueCount) {
    elements.empty.hidden = false;
    elements.loadMore.hidden = true;
  } else {
    elements.empty.hidden = true;
  }
}

function resetControls() {
  state.query = '';
  state.filters = { domain: '', conversation: '', sender: '', from: '', to: '', kind: '' };
  state.sort = 'recent';
  elements.query.value = '';
  elements.domain.value = '';
  elements.conversation.value = '';
  elements.sender.value = '';
  elements.from.value = '';
  elements.to.value = '';
  elements.kind.value = '';
  elements.sort.value = 'recent';
}

async function loadIndex() {
  if (state.loading || state.index) return;
  const generation = state.generation;
  state.loading = true;
  setStatus('Reading the local message snapshot and building the link index…');
  try {
    const snapshot = await state.getSnapshot();
    if (generation !== state.generation) return;
    state.index = buildLinkIndex(Array.isArray(snapshot) ? snapshot : []);
    populateFilters();
    setStatus('');
    render();
  } catch (error) {
    if (generation === state.generation) {
      state.index = { links: [], uniqueCount: 0, occurrenceCount: 0 };
      setStatus(`Could not build the link index: ${error.message}`);
      render();
    }
  } finally {
    if (generation === state.generation) state.loading = false;
  }
}

function invalidate() {
  state.generation += 1;
  state.loading = false;
  state.index = null;
  state.visible = [];
  state.offset = 0;
  elements.list.replaceChildren();
  elements.empty.hidden = false;
  renderCounts({ uniqueCount: 0, occurrenceCount: 0 });
  if (state.open) {
    hidePanel();
    elements.searchView.hidden = false;
    elements.conversationView.hidden = true;
  }
  setStatus(state.open ? '' : 'Archive changed. Open Links & Media to build a fresh index.');
}

function open() {
  setPanelVisibility(true);
  window.dispatchEvent(new Event('link-library-open'));
  if (!state.index) loadIndex();
}

function close() {
  hidePanel();
  elements.searchView.hidden = false;
  elements.conversationView.hidden = true;
  if (window.location.hash !== '#/search') window.location.hash = '#/search';
}

function bind() {
  elements.openButton.addEventListener('click', open);
  elements.closeButton.addEventListener('click', close);
  elements.loadMore.addEventListener('click', () => render(false));
  elements.query.addEventListener('input', () => { state.query = elements.query.value; render(); });
  for (const control of [elements.domain, elements.conversation, elements.sender, elements.from, elements.to, elements.kind]) {
    control.addEventListener('change', () => {
      state.filters = {
        domain: elements.domain.value, conversation: elements.conversation.value, sender: elements.sender.value,
        from: elements.from.value, to: elements.to.value, kind: elements.kind.value,
      };
      render();
    });
  }
  elements.sort.addEventListener('change', () => { state.sort = elements.sort.value; render(); });
  elements.clear.addEventListener('click', () => { resetControls(); render(); });
  window.addEventListener('local-data-changed', invalidate);
  window.addEventListener('hashchange', () => {
    if (window.location.hash.startsWith('#/links')) open();
    else if (state.open) hidePanel();
  });
}

export function initLinkLibrary({ getSnapshot }) {
  elements.openButton = byId('open-link-library');
  elements.panel = byId('link-library-panel');
  if (!elements.openButton || !elements.panel) return;
  elements.closeButton = byId('close-link-library');
  elements.searchView = byId('search-view');
  elements.conversationView = byId('conversation-view');
  elements.query = byId('link-library-search');
  elements.domain = byId('link-library-domain');
  elements.conversation = byId('link-library-conversation');
  elements.sender = byId('link-library-sender');
  elements.from = byId('link-library-from');
  elements.to = byId('link-library-to');
  elements.kind = byId('link-library-kind');
  elements.sort = byId('link-library-sort');
  elements.clear = byId('clear-link-library-filters');
  elements.list = byId('link-library-list');
  elements.empty = byId('link-library-empty');
  elements.loadMore = byId('link-library-load-more');
  elements.count = byId('link-library-count');
  elements.status = byId('link-library-status');
  state.getSnapshot = getSnapshot;
  bind();
  if (window.location.hash.startsWith('#/links')) open();
}
