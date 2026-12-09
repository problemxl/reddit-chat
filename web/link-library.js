import { isAllowlistedMediaUrl } from './media-previews.js';

const URL_CANDIDATE = /(?:https?:\/\/)[^\s<>'"`]+/giu;
const TRAILING_PUNCTUATION = /[.,!?;:'"\u2019\u201d)\]}\u3009\u300b]+$/u;
const DEFAULT_PAGE_SIZE = 40;

function stripTrailingPunctuation(value) {
  let result = String(value);
  while (TRAILING_PUNCTUATION.test(result)) result = result.slice(0, -1);
  return result;
}

/** Return a canonical safe URL, preserving query and fragment for navigation. */
export function normalizeHttpUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  const isIpAddress = /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(parsed.hostname);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
      || !parsed.hostname || parsed.hostname.includes('..')
      || (!isIpAddress && parsed.hostname !== 'localhost' && !parsed.hostname.includes('.'))) return null;
  return parsed.href;
}

export function extractHttpUrls(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = [];
  for (const match of text.matchAll(URL_CANDIDATE)) {
    const candidate = normalizeHttpUrl(stripTrailingPunctuation(match[0]));
    if (!candidate) continue;
    found.push({ url: candidate, isMedia: isAllowlistedMediaUrl(candidate) });
  }
  return found;
}

function timestampOf(message) {
  const raw = message?.created_ts;
  if (raw !== null && raw !== undefined && raw !== '') {
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) return numeric;
  }
  const parsed = Date.parse(String(message?.created_at || '').replace(/ UTC$/u, 'Z'));
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

function compareTimestamps(left, right) {
  if (left === null && right !== null) return -1;
  if (left !== null && right === null) return 1;
  return (left ?? 0) - (right ?? 0);
}

function hostnameOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function occurrenceFor(message, url, isMedia) {
  const createdTs = timestampOf(message);
  return {
    messageId: String(message?.message_id ?? ''),
    conversationId: String(message?.conversation_id ?? ''),
    conversationName: String(message?.conversation_name ?? message?.channel_name ?? ''),
    sender: String(message?.username ?? ''),
    createdTs,
    createdAt: String(message?.created_at ?? ''),
    url,
    isMedia,
  };
}

export function buildLinkIndex(messages = []) {
  const linksByUrl = new Map();
  let occurrenceCount = 0;
  let occurrenceOrder = 0;
  for (const message of messages || []) {
    for (const { url, isMedia } of extractHttpUrls(String(message?.message ?? ''))) {
      let link = linksByUrl.get(url);
      if (!link) {
        link = { url, hostname: hostnameOf(url), isMedia, occurrences: [], latestTs: null, latestOrder: -1 };
        linksByUrl.set(url, link);
      }
      const occurrence = occurrenceFor(message, url, isMedia);
      occurrence.order = occurrenceOrder;
      occurrenceOrder += 1;
      link.occurrences.push(occurrence);
      if (compareTimestamps(occurrence.createdTs, link.latestTs) >= 0) {
        link.latestTs = occurrence.createdTs;
        link.latestOrder = occurrence.order;
      }
      occurrenceCount += 1;
    }
  }
  return {
    links: [...linksByUrl.values()],
    uniqueCount: linksByUrl.size,
    occurrenceCount,
  };
}

function occurrenceMatches(occurrence, filters) {
  if (filters.domain && occurrence.url) {
    let hostname;
    try { hostname = new URL(occurrence.url).hostname; } catch { return false; }
    if (hostname !== String(filters.domain).trim().toLowerCase()) return false;
  }
  if (filters.conversation && occurrence.conversationId !== String(filters.conversation)) return false;
  if (filters.sender && occurrence.sender !== String(filters.sender)) return false;
  if (filters.from && (occurrence.createdTs === null || occurrence.createdTs < dateBoundary(filters.from, false))) return false;
  if (filters.to && (occurrence.createdTs === null || occurrence.createdTs > dateBoundary(filters.to, true))) return false;
  if (filters.kind === 'media' && !occurrence.isMedia) return false;
  if (filters.kind === 'text' && occurrence.isMedia) return false;
  return true;
}

function dateBoundary(value, end) {
  const parsed = Date.parse(`${String(value)}T${end ? '23:59:59.999' : '00:00:00'}Z`);
  if (Number.isNaN(parsed)) return end ? Infinity : -Infinity;
  return parsed / 1000;
}

export function filterLinkIndex(index, filters = {}) {
  const links = [];
  let occurrenceCount = 0;
  for (const link of index?.links || []) {
    const occurrences = link.occurrences.filter((occurrence) => occurrenceMatches(occurrence, filters));
    if (!occurrences.length) continue;
    const latest = occurrences.reduce((current, occurrence) => compareTimestamps(occurrence.createdTs, current.createdTs) > 0
      || (occurrence.createdTs === current.createdTs && occurrence.order > current.order) ? occurrence : current);
    links.push({ ...link, occurrences, latestTs: latest.createdTs, latestOrder: latest.order });
    occurrenceCount += occurrences.length;
  }
  return { links, uniqueCount: links.length, occurrenceCount };
}

export function sortLinks(links = [], sort = 'recent') {
  return [...links].sort((left, right) => {
    if (sort === 'domain') return left.hostname.localeCompare(right.hostname) || left.url.localeCompare(right.url);
    if (sort === 'url') return left.url.localeCompare(right.url);
    return compareTimestamps(right.latestTs, left.latestTs) || right.latestOrder - left.latestOrder || left.url.localeCompare(right.url);
  });
}

export function paginateLinks(links = [], options = {}) {
  const offset = Math.max(0, Number(options.offset) || 0);
  const limit = Math.max(1, Number(options.limit) || DEFAULT_PAGE_SIZE);
  return { items: links.slice(offset, offset + limit), offset, limit, total: links.length, hasMore: offset + limit < links.length };
}

export const LINK_PAGE_SIZE = DEFAULT_PAGE_SIZE;
