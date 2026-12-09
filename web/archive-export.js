const DEFAULT_PAGE_SIZE = 500;
const DEFAULT_MAX_PAGES = 1000;
const DEFAULT_MAX_MESSAGES = 250000;
const FILENAME_MAX_LENGTH = 100;

export class ExportCanceledError extends Error {
  constructor(message = 'Export canceled') {
    super(message);
    this.name = 'ExportCanceledError';
  }
}

function ensureCurrent(isCurrent) {
  if (typeof isCurrent === 'function' && !isCurrent()) throw new ExportCanceledError();
}

function numericTimestamp(message) {
  if (message?.created_ts === null || message?.created_ts === undefined || message?.created_ts === '') return null;
  const value = Number(message.created_ts);
  return Number.isFinite(value) ? value : null;
}

export function compareMessages(left, right) {
  const leftTs = numericTimestamp(left);
  const rightTs = numericTimestamp(right);
  if (leftTs === null && rightTs !== null) return -1;
  if (leftTs !== null && rightTs === null) return 1;
  if (leftTs !== rightTs) return (leftTs ?? 0) - (rightTs ?? 0);
  const leftId = String(left?.message_id ?? '');
  const rightId = String(right?.message_id ?? '');
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

/**
 * Read a conversation independently of the virtualized/rendered message pane.
 * Offset pages are taken from one count snapshot, deduplicated by stable ID,
 * then sorted by the API's compound (created_ts, message_id) order.
 */
export async function collectConversationMessages(fetchPage, conversationId, options = {}) {
  if (typeof fetchPage !== 'function') throw new TypeError('A conversation page function is required');
  const pageSize = Math.min(Math.max(Number(options.pageSize) || DEFAULT_PAGE_SIZE, 1), DEFAULT_PAGE_SIZE);
  const maxPages = Math.max(Number(options.maxPages) || DEFAULT_MAX_PAGES, 1);
  const maxMessages = Math.max(Number(options.maxMessages) || DEFAULT_MAX_MESSAGES, pageSize);
  const isCurrent = options.isCurrent;
  const messagesById = new Map();
  let expectedTotal = null;
  let offset = 0;
  let complete = false;
  let previousFirstId = null;
  let cursorMode = false;
  let cursorMessage = null;

  for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
    ensureCurrent(isCurrent);
    const params = cursorMode && cursorMessage
      ? { limit: pageSize, offset: 0, before: cursorMessage.created_ts, before_id: cursorMessage.message_id }
      : { limit: pageSize, offset };
    const data = await fetchPage(conversationId, params);
    ensureCurrent(isCurrent);
    const page = Array.isArray(data?.messages) ? data.messages : [];
    const firstId = page[0]?.message_id === undefined ? null : String(page[0].message_id);
    if (!cursorMode && previousFirstId !== null && firstId === previousFirstId && page.length) {
      const boundary = cursorMessage || page[0];
      if (numericTimestamp(boundary) === null) throw new Error('Conversation cannot be paged safely');
      cursorMessage = boundary;
      cursorMode = true;
      continue;
    }
    if (expectedTotal === null && Number.isSafeInteger(Number(data?.message_count))) {
      expectedTotal = Math.max(0, Number(data.message_count));
      if (expectedTotal > maxMessages) throw new Error('Conversation is too large to export safely');
    }
    for (const message of page) {
      const id = message?.message_id;
      if (id === null || id === undefined || id === '') throw new Error('Conversation contains a message without an ID');
      if (!messagesById.has(String(id))) messagesById.set(String(id), message);
    }
    if (messagesById.size > maxMessages) throw new Error('Conversation is too large to export safely');
    complete = expectedTotal !== null ? messagesById.size >= expectedTotal : page.length < pageSize;
    if (complete) break;
    if (!page.length) throw new Error('Conversation changed while it was being exported');
    cursorMessage = page[0];
    previousFirstId = firstId;
    offset += pageSize;
  }

  ensureCurrent(isCurrent);
  if (!complete || (expectedTotal !== null && messagesById.size !== expectedTotal)) {
    throw new Error('Conversation changed while it was being exported');
  }
  return [...messagesById.values()].sort(compareMessages);
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('=', '&#61;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeHtmlText(value) {
  return escapeHtml(value).replaceAll(':', '&#58;');
}

function safeHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function htmlMessageText(value) {
  const source = String(value ?? '');
  const urlPattern = /https?:\/\/[^\s<>"']+/giu;
  let output = '';
  let cursor = 0;
  let match;
  while ((match = urlPattern.exec(source))) {
    output += escapeHtmlText(source.slice(cursor, match.index)).replaceAll('\n', '<br>');
    const candidate = match[0];
    const trailing = candidate.match(/[),.;:!?]+$/u)?.[0] || '';
    const bare = trailing ? candidate.slice(0, -trailing.length) : candidate;
    const url = safeHttpUrl(bare);
    if (url) {
      const href = escapeHtml(url).replaceAll('&#61;', '=');
      output += `<a href="${href}" rel="noopener noreferrer">${escapeHtmlText(bare)}</a>${escapeHtmlText(trailing)}`;
    } else {
      output += escapeHtmlText(candidate);
    }
    cursor = match.index + candidate.length;
  }
  return `${output}${escapeHtmlText(source.slice(cursor)).replaceAll('\n', '<br>')}`;
}

function utcDate(message) {
  const timestamp = numericTimestamp(message);
  if (timestamp !== null) {
    const date = new Date(timestamp * 1000);
    if (!Number.isNaN(date.getTime())) return date.toISOString().replace('.000Z', 'Z');
  }
  const fallback = String(message?.created_at ?? '').trim();
  return fallback || 'Unknown time (UTC)';
}

function conversationTitle(conversation) {
  return conversation?.channel_name || conversation?.conversation_name || conversation?.display_name || conversation?.channel_key
    || `Conversation ${conversation?.conversation_id ?? ''}`;
}

export function serializeConversationHtml(conversation, messages) {
  const title = conversationTitle(conversation);
  const rows = (Array.isArray(messages) ? messages : []).map((message) => `<article><h2>${escapeHtmlText(message.username || 'Unknown sender')}</h2><p class="date">${escapeHtmlText(utcDate(message))}</p><div>${htmlMessageText(message.message)}</div></article>`).join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; object-src 'none'; frame-src 'none';"><title>${escapeHtml(title)}</title><style>body{font:16px system-ui,sans-serif;max-width:50rem;margin:2rem auto;padding:0 1rem;color:#222}article{border-bottom:1px solid #ccc;padding:1rem 0}h1{font-size:1.5rem}h2{display:inline;font-size:1rem}.date{display:inline;color:#666;margin-left:.75rem}p{white-space:normal}</style></head><body><h1>${escapeHtml(title)}</h1><p>${(Array.isArray(messages) ? messages.length : 0)} messages · dates shown in UTC</p>${rows}</body></html>`;
}

function escapeMarkdown(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/[\\`*_[\]]/gu, '\\$&');
}

export function serializeConversationMarkdown(conversation, messages) {
  const title = conversationTitle(conversation);
  const output = [`# ${escapeMarkdown(title)}`, '', `${Array.isArray(messages) ? messages.length : 0} messages · dates shown in UTC`, ''];
  for (const message of Array.isArray(messages) ? messages : []) {
    output.push(`## ${escapeMarkdown(message.username || 'Unknown sender')}`);
    output.push(`_${escapeMarkdown(utcDate(message))}_`, '', escapeMarkdown(message.message), '');
  }
  return `${output.join('\n')}\n`;
}

function csvText(value, guardFormula = true) {
  let text = String(value ?? '');
  if (guardFormula && /^[\s\u0000-\u001f\u007f]*[=+\-@]/u.test(text)) text = `'${text}`;
  if (/[",\n\r]/u.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

function csvRow(values, textIndexes = []) {
  const textSet = new Set(textIndexes);
  return values.map((value, index) => csvText(value, textSet.has(index))).join(',');
}

const CSV_FIELDS = ['conversation_id', 'conversation_name', 'message_id', 'username', 'created_at', 'created_ts', 'message'];

function serializeMessageCsvRows(messages, conversation) {
  return (Array.isArray(messages) ? messages : []).map((message) => csvRow([
    message.conversation_id ?? conversation?.conversation_id ?? '',
    conversationTitle(conversation || message),
    message.message_id,
    message.username,
    message.created_at ?? '',
    message.created_ts ?? '',
    message.message,
  ], [1, 2, 3, 4, 6]));
}

export function serializeConversationCsv(conversation, messages) {
  return `${CSV_FIELDS.join(',')}\n${serializeMessageCsvRows(messages, conversation).join('\n')}${messages?.length ? '\n' : ''}`;
}

/** Search export intentionally accepts only the loaded result objects. */
export function serializeSearchResultsCsv(results) {
  return `${CSV_FIELDS.join(',')}\n${serializeMessageCsvRows(results).join('\n')}${results?.length ? '\n' : ''}`;
}

export function sanitizeFilename(value, extension = '') {
  let base = String(value ?? '')
    .normalize('NFKC')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/gu, '')
    .replace(/\s+/gu, '-')
    .replace(/^\.+|\.+$/gu, '')
    .replace(/-+/gu, '-')
    .trim();
  base = base.trim();
  if (!base || base === '.' || base === '..') base = 'archive';
  const suffix = /^\.[a-z0-9]+$/iu.test(String(extension || '')) ? String(extension) : '';
  base = base.slice(0, Math.max(1, FILENAME_MAX_LENGTH - suffix.length));
  return `${base}${suffix}`;
}

export function downloadBlob(content, filename, mimeType) {
  if (typeof Blob !== 'function' || typeof document === 'undefined'
      || typeof document.createElement !== 'function' || typeof URL === 'undefined'
      || typeof URL.createObjectURL !== 'function' || typeof URL.revokeObjectURL !== 'function') {
    throw new Error('Downloads are unavailable in this browser');
  }
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.hidden = true;
  document.body?.appendChild(anchor);
  try {
    anchor.click();
  } catch (error) {
    URL.revokeObjectURL(url);
    anchor.remove();
    throw error;
  }
  // Do not revoke before the browser has consumed the user-initiated click.
  setTimeout(() => {
    URL.revokeObjectURL(url);
    anchor.remove();
  }, 1000);
}
