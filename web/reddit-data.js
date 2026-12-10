/*
 * Pure helpers for a Reddit data explorer.
 *
 * This module deliberately has no browser, DOM, or network dependencies.  The
 * values returned by the projection are ordinary strings/numbers, so a UI can
 * render them as text without trusting HTML supplied by an export.
 */

/** Categories understood by the Reddit data export explorer. */
export const REDDIT_CATEGORIES = Object.freeze([
  'posts',
  'comments',
  'saved_posts',
  'saved_comments',
  'messages_archive',
]);

/** Backwards-friendly short name for {@link REDDIT_CATEGORIES}. */
export const CATEGORIES = REDDIT_CATEGORIES;

/** Default number of records returned by {@link paginateRecords}. */
export const DEFAULT_PAGE_SIZE = 50;

const CATEGORY_TYPE = Object.freeze({
  posts: 'post',
  comments: 'comment',
  saved_posts: 'post',
  saved_comments: 'comment',
  messages_archive: 'message',
});

const CATEGORY_ALIASES = Object.freeze({
  post: 'posts',
  posts: 'posts',
  comment: 'comments',
  comments: 'comments',
  savedpost: 'saved_posts',
  savedposts: 'saved_posts',
  saved_post: 'saved_posts',
  saved_posts: 'saved_posts',
  savedcomment: 'saved_comments',
  savedcomments: 'saved_comments',
  saved_comment: 'saved_comments',
  saved_comments: 'saved_comments',
  message: 'messages_archive',
  messages: 'messages_archive',
  messagesarchive: 'messages_archive',
  messages_archive: 'messages_archive',
});

const CATEGORY_BY_TYPE = Object.freeze({
  post: 'posts',
  comment: 'comments',
  message: 'messages_archive',
});

const MISSING = Symbol('missing');

function stringValue(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(stringValue).filter(Boolean).join(', ');
  return String(value).trim();
}

function firstValue(record, names) {
  for (const name of names) {
    if (record?.[name] !== undefined && record[name] !== null && record[name] !== '') {
      return record[name];
    }
  }
  return MISSING;
}

function normalizeCategory(category) {
  const key = stringValue(category).toLowerCase().replace(/[\s-]+/gu, '_');
  return CATEGORY_ALIASES[key] || null;
}

function categoryForRecord(record, category) {
  const explicit = normalizeCategory(category);
  if (explicit) return explicit;
  const sourceCategory = normalizeCategory(
    firstValue(record, ['category', 'source_category', 'sourceCategory']) === MISSING
      ? ''
      : firstValue(record, ['category', 'source_category', 'sourceCategory']),
  );
  if (sourceCategory) return sourceCategory;
  const type = stringValue(record?.type).toLowerCase().replace(/[\s-]+/gu, '_');
  return CATEGORY_BY_TYPE[type] || null;
}

function semanticType(category, record = {}) {
  const normalized = normalizeCategory(category);
  if (normalized) return CATEGORY_TYPE[normalized];
  const type = stringValue(record.type).toLowerCase().replace(/[\s-]+/gu, '_');
  return CATEGORY_TYPE[type] || type || 'record';
}

function identifierOf(record) {
  const value = firstValue(record, [
    'id',
    'message_id',
    'comment_id',
    'post_id',
    'thing_id',
    'name',
  ]);
  return value === MISSING ? '' : stringValue(value);
}

function rawDateOf(record) {
  const value = firstValue(record, [
    'date',
    'createdAt',
    'created_at',
    'timestamp',
    'created_utc',
    'created_ts',
    'created',
    'time',
  ]);
  return value === MISSING ? null : value;
}

/** Convert an export date into Unix seconds, or null when it is not valid. */
function timestampOf(recordOrValue) {
  const value = recordOrValue && typeof recordOrValue === 'object' && !Array.isArray(recordOrValue)
    ? rawDateOf(recordOrValue)
    : recordOrValue;
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    const milliseconds = value.getTime();
    return Number.isFinite(milliseconds) ? milliseconds / 1000 : null;
  }
  if (typeof value === 'number' || (typeof value === 'string' && /^[-+]?\d+(?:\.\d+)?$/u.test(value.trim()))) {
    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    // Reddit exports generally use seconds; tolerate JavaScript milliseconds too.
    return Math.abs(number) >= 1e11 ? number / 1000 : number;
  }
  const text = stringValue(value);
  if (!text) return null;
  const milliseconds = Date.parse(text);
  return Number.isFinite(milliseconds) ? milliseconds / 1000 : null;
}

function textField(record, names) {
  const value = firstValue(record, names);
  return value === MISSING ? '' : stringValue(value);
}

function uniqueStrings(values) {
  const result = [];
  const seen = new Set();
  for (const value of values) {
    const text = stringValue(value);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

/**
 * Return an absolute HTTP(S) URL as a plain string, or null for an unsafe or
 * malformed value.  In particular, this rejects javascript:, data:, file:,
 * credentials, and URL objects; it never creates markup or a DOM node.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function safeURL(value) {
  if (typeof value !== 'string' && !(value instanceof URL)) return null;
  const text = String(value).trim();
  if (!text || /[\u0000-\u001f\u007f]/u.test(text)) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  return parsed.href;
}

/** Lower-case category names and return null for an unsupported category. */
export function normalizeRedditCategory(category) {
  return normalizeCategory(category);
}

/**
 * Project one raw Reddit export row into the common explorer shape.
 *
 * `type` is the semantic type (`post`, `comment`, or `message`), while
 * `category` retains whether the row came from a saved or unsaved export.
 * Unsafe URL fields are represented as null and `links` contains only plain,
 * safe URL strings.
 *
 * @param {object} record Raw or already projected row.
 * @param {string} [category] Explicit source category.
 * @returns {object|null} Projected row, or null for a non-object row.
 */
export function projectRedditRecord(record, category) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const normalizedCategory = categoryForRecord(record, category);
  if (!normalizedCategory) return null;

  const type = semanticType(normalizedCategory, record);
  const id = identifierOf(record);
  const title = textField(record, ['title', 'post_title']);
  const subject = textField(record, ['subject']);
  const body = textField(record, ['body', 'selftext', 'message', 'content', 'text_body']);
  const text = uniqueStrings([
    textField(record, ['text']),
    title,
    subject,
    body,
  ]).join('\n\n');
  const rawDate = rawDateOf(record);
  const timestamp = timestampOf(rawDate);
  const date = rawDate === null ? null : stringValue(rawDate);
  const subreddit = textField(record, ['subreddit', 'community']);
  const sender = textField(record, ['sender', 'from', 'author', 'username', 'user']);
  const recipient = textField(record, ['recipient', 'recipients', 'to', 'other_party', 'otherParty']);
  const url = safeURL(textField(record, ['url']));
  const permalink = safeURL(textField(record, ['permalink']));
  const explicitLink = safeURL(textField(record, ['link', 'href']));
  const threadId = textField(record, ['thread_id', 'threadId']);
  const gildings = textField(record, ['gildings']);
  const links = uniqueStrings([explicitLink, permalink, url]);

  return {
    category: normalizedCategory,
    type,
    id,
    title,
    subject,
    body,
    text,
    date,
    timestamp,
    // These aliases make the projected shape convenient for existing result
    // renderers while retaining one canonical numeric field for comparisons.
    createdAt: date,
    createdTs: timestamp,
    subreddit,
    sender,
    recipient,
    thread_id: threadId,
    gildings,
    url,
    permalink,
    link: explicitLink || permalink || url || null,
    links,
  };
}

function categoryRows(input, category) {
  if (Array.isArray(input)) return input.map((record) => projectRedditRecord(record, category)).filter(Boolean);
  if (input && typeof input === 'object' && Array.isArray(input.records)) {
    return input.records.map((record) => projectRedditRecord(record, category)).filter(Boolean);
  }
  return [];
}

/**
 * Project a category array, a mixed row array, or an object keyed by export
 * category.  The returned rows preserve input order and are not deduplicated;
 * use {@link dedupeRecords} or {@link buildRedditDataModel} for that.
 *
 * @param {object[]|object} input
 * @param {string} [category]
 * @returns {object[]}
 */
export function projectRedditRecords(input, category) {
  if (category !== undefined && category !== null) return categoryRows(input, category);
  if (Array.isArray(input)) {
    return input.map((record) => projectRedditRecord(record)).filter(Boolean);
  }
  if (!input || typeof input !== 'object') return [];

  const output = [];
  for (const name of REDDIT_CATEGORIES) {
    const value = input[name] ?? input[name.replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase())];
    if (value !== undefined) output.push(...categoryRows(value, name));
  }
  // A { records: [...] } input is also useful when the caller has already
  // flattened the export. Rows carrying their own category are inferred.
  if (!output.length && Array.isArray(input.records)) {
    output.push(...input.records.map((record) => projectRedditRecord(record)).filter(Boolean));
  }
  return output;
}

/** Return the stable semantic type/id key used for duplicate handling. */
export function recordKey(record) {
  if (!record || typeof record !== 'object') return null;
  const id = identifierOf(record);
  if (!id) return null;
  const category = normalizeCategory(record.category) || 'records';
  return `${category}:${semanticType(category, record)}:${id}`;
}

/**
 * Remove duplicate rows by semantic type plus id, retaining the first row and
 * its position. Rows without an id cannot be safely identified and are kept.
 */
export function dedupeRecords(records = []) {
  const output = [];
  const seen = new Set();
  for (const record of records || []) {
    const key = recordKey(record);
    if (key !== null) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    output.push(record);
  }
  return output;
}

/** Alias using the common American spelling. */
export const deduplicateRecords = dedupeRecords;

function normalizedMatchValue(value) {
  return stringValue(value).toLocaleLowerCase();
}

function valuesForFilter(value) {
  return Array.isArray(value) ? value : [value];
}

function matchesExact(actual, expected, normalizer = normalizedMatchValue) {
  const wanted = valuesForFilter(expected)
    .map(normalizer)
    .filter(Boolean);
  if (!wanted.length) return true;
  if (Array.isArray(actual)) return actual.some((value) => wanted.includes(normalizer(value)));
  return wanted.includes(normalizer(actual));
}

function normalizeSubreddit(value) {
  return normalizedMatchValue(value).replace(/^\/r\//u, '').replace(/^r\//u, '').replace(/\/+$/u, '');
}

function matchesSubreddit(actual, expected) {
  const wanted = valuesForFilter(expected).map(normalizeSubreddit).filter(Boolean);
  if (!wanted.length) return true;
  return wanted.includes(normalizeSubreddit(actual));
}

function dateBoundary(value, end = false) {
  if (value === null || value === undefined || value === '') return null;
  const text = stringValue(value);
  // Date-only upper bounds are inclusive for the whole calendar day.
  if (/^\d{4}-\d{2}-\d{2}$/u.test(text)) {
    const parsed = Date.parse(`${text}T00:00:00Z`);
    if (!Number.isFinite(parsed)) return null;
    return parsed / 1000 + (end ? 86400 : 0);
  }
  const parsed = timestampOf(value);
  return parsed === null ? null : parsed;
}

function recordText(record) {
  if (record?.text !== undefined && record.text !== null) return stringValue(record.text);
  return uniqueStrings([
    record?.title,
    record?.subject,
    record?.body,
    record?.message,
    record?.content,
    record?.permalink,
    record?.url,
    record?.subreddit,
    record?.sender,
    record?.recipient,
  ]).join('\n\n');
}

function searchTerms(query) {
  const terms = [];
  const source = stringValue(query);
  const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|([^\s]+)/gu;
  for (const match of source.matchAll(pattern)) {
    let term = match[1] ?? match[2] ?? '';
    const negative = term.startsWith('-') && term.length > 1;
    if (negative) term = term.slice(1);
    term = term.replace(/\\(["\\])/gu, '$1').trim().toLocaleLowerCase();
    if (term) terms.push({ term, negative });
  }
  return terms;
}

/**
 * Filter projected rows by category/type, date, subreddit, sender, and
 * recipient. Date `from` is inclusive; a date-only `to` includes that entire
 * calendar day. Invalid date bounds are ignored rather than hiding all rows.
 */
export function filterRecords(records = [], filters = {}) {
  const options = filters && typeof filters === 'object' ? filters : {};
  const category = options.category ?? options.categories;
  const type = options.type ?? options.types;
  const subreddit = options.subreddit ?? options.subreddits;
  const sender = options.sender ?? options.senders;
  const recipient = options.recipient ?? options.recipients;
  const from = options.from ?? options.dateFrom ?? options.startDate ?? options.after;
  const to = options.to ?? options.dateTo ?? options.endDate ?? options.before;
  const fromTimestamp = dateBoundary(from, false);
  const toTimestamp = dateBoundary(to, true);

  return [...(records || [])].filter((record) => {
    if (category !== undefined && category !== null && category !== '') {
      const categories = valuesForFilter(category).map(normalizeCategory).filter(Boolean);
      if (categories.length && !categories.includes(normalizeCategory(record?.category))) return false;
    }
    if (type !== undefined && type !== null && type !== '') {
      const types = valuesForFilter(type).map((value) => normalizedMatchValue(value)).filter(Boolean);
      if (types.length && !types.includes(normalizedMatchValue(record?.type || semanticType(record?.category, record)))) return false;
    }
    if (subreddit !== undefined && subreddit !== null && subreddit !== '' && !matchesSubreddit(record?.subreddit, subreddit)) return false;
    if (sender !== undefined && sender !== null && sender !== '' && !matchesExact(record?.sender ?? record?.author, sender)) return false;
    if (recipient !== undefined && recipient !== null && recipient !== '' && !matchesExact(record?.recipient, recipient)) return false;

    const timestamp = timestampOf(record);
    if (fromTimestamp !== null && (timestamp === null || timestamp < fromTimestamp)) return false;
    if (toTimestamp !== null && (timestamp === null || timestamp >= toTimestamp)) return false;
    return true;
  });
}

/**
 * Search text fields across all categories. Positive terms are ANDed; quoted
 * terms remain phrases, and a leading `-` excludes a term. Filters are applied
 * before searching. The returned array keeps the order of the input rows.
 */
export function searchRecords(records = [], query = '', filters = {}) {
  // Accept searchRecords(rows, { query, filters }) as a convenient object form.
  if (query && typeof query === 'object' && !Array.isArray(query)) {
    const options = query;
    query = options.query ?? options.text ?? options.q ?? '';
    filters = options.filters ?? filters;
  }
  const terms = searchTerms(query);
  return filterRecords(records, filters).filter((record) => {
    const haystack = recordText(record).toLocaleLowerCase();
    return terms.every(({ term, negative }) => negative ? !haystack.includes(term) : haystack.includes(term));
  });
}

/** Sort by timestamp without mutating the input; unknown dates sort last. */
export function sortRecords(records = [], sort = 'newest') {
  let direction = -1;
  if (sort && typeof sort === 'object') {
    direction = normalizedMatchValue(sort.direction ?? sort.order) === 'asc' ? 1 : -1;
  } else {
    const name = normalizedMatchValue(sort);
    if (['oldest', 'asc', 'ascending', 'date_asc', 'chronological_asc', 'earliest'].includes(name)) direction = 1;
  }
  return [...(records || [])]
    .map((record, index) => ({ record, index, timestamp: timestampOf(record) }))
    .sort((left, right) => {
      if (left.timestamp === null && right.timestamp !== null) return 1;
      if (left.timestamp !== null && right.timestamp === null) return -1;
      if (left.timestamp !== null && right.timestamp !== null && left.timestamp !== right.timestamp) {
        return (left.timestamp - right.timestamp) * direction;
      }
      return left.index - right.index;
    })
    .map(({ record }) => record);
}

/**
 * Return one page of an already filtered/sorted sequence. Offset is zero
 * based. The result shape mirrors the other local explorer utilities.
 */
export function paginateRecords(records = [], options = {}) {
  const input = Array.isArray(records) ? records : [];
  const pageOption = Number(options?.page);
  const requestedLimit = options?.limit ?? options?.pageSize;
  const limitNumber = Number(requestedLimit);
  const limit = Number.isFinite(limitNumber) && limitNumber > 0
    ? Math.floor(limitNumber)
    : DEFAULT_PAGE_SIZE;
  const requestedOffset = options?.offset === undefined && Number.isFinite(pageOption) && pageOption > 0
    ? (Math.floor(pageOption) - 1) * limit
    : Number(options?.offset);
  const offset = Number.isFinite(requestedOffset) && requestedOffset > 0 ? Math.floor(requestedOffset) : 0;
  const items = input.slice(offset, offset + limit);
  return {
    items,
    offset,
    limit,
    total: input.length,
    hasMore: offset + limit < input.length,
  };
}

/** Run search, filters, chronological sorting, and pagination as one query. */
export function queryRedditRecords(records = [], options = {}) {
  const query = options?.query ?? options?.text ?? options?.q ?? '';
  const filtered = searchRecords(records, query, options?.filters || {});
  const sorted = options?.sort === false || options?.sort === null
    ? filtered
    : sortRecords(filtered, options?.sort ?? 'newest');
  return paginateRecords(sorted, options);
}

/** Alias for callers that prefer the shorter query name. */
export const queryRecords = queryRedditRecords;

/**
 * Build a deduplicated model from category arrays or mixed projected rows.
 * Model methods are pure views over the captured snapshot and never mutate it.
 */
export function buildRedditDataModel(input = {}, options = {}) {
  const projected = projectRedditRecords(input);
  const records = options?.dedupe === false ? projected : dedupeRecords(projected);
  const categories = Object.fromEntries(REDDIT_CATEGORIES.map((category) => [
    category,
    records.filter((record) => record.category === category),
  ]));
  const snapshot = records.slice();

  return {
    records: snapshot,
    all: snapshot,
    categories,
    total: snapshot.length,
    filter(filters = {}) {
      return filterRecords(snapshot, filters);
    },
    search(query = '', filters = {}) {
      return searchRecords(snapshot, query, filters);
    },
    sort(sort = 'newest', rows = snapshot) {
      return sortRecords(rows, sort);
    },
    paginate(rows = snapshot, pageOptions = {}) {
      return paginateRecords(rows, pageOptions);
    },
    query(queryOptions = {}) {
      return queryRedditRecords(snapshot, queryOptions);
    },
  };
}

/** Alias emphasizing that model construction is a factory operation. */
export const createRedditDataModel = buildRedditDataModel;

// Verbose aliases make the public API discoverable without changing the core
// function names used by small callers.
export const filterRedditRecords = filterRecords;
export const searchRedditRecords = searchRecords;
export const sortRedditRecords = sortRecords;
export const paginateRedditRecords = paginateRecords;
export const projectRecord = projectRedditRecord;
export const projectRecords = projectRedditRecords;
export const safeUrl = safeURL;

export default {
  CATEGORIES,
  REDDIT_CATEGORIES,
  DEFAULT_PAGE_SIZE,
  safeURL,
  normalizeRedditCategory,
  projectRedditRecord,
  projectRedditRecords,
  recordKey,
  dedupeRecords,
  deduplicateRecords,
  filterRecords,
  searchRecords,
  sortRecords,
  paginateRecords,
  queryRedditRecords,
  queryRecords,
  buildRedditDataModel,
  createRedditDataModel,
};
