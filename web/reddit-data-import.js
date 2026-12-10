import { unzipSync } from 'fflate';

/** Maximum number of data rows accepted by one Reddit import. */
export const MAX_REDDIT_ROWS = 1_000_000;
/** Maximum UTF-8 encoded size of an individual CSV field. */
export const MAX_REDDIT_FIELD_BYTES = 4 * 1024 * 1024;

// These limits apply to ZIP containers as well as to the selected input files.
// They are intentionally exported for callers which want to display the limits
// alongside a file picker, but the public API only requires the two constants
// above.
export const MAX_REDDIT_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const MAX_REDDIT_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
export const MAX_REDDIT_MEMBER_BYTES = 128 * 1024 * 1024;
export const MAX_REDDIT_MEMBERS = 1024;

const CATEGORIES = Object.freeze([
  'posts',
  'comments',
  'saved_posts',
  'saved_comments',
  'messages_archive',
]);

const FILENAME_PATTERN = /^(posts|comments|saved_posts|saved_comments|messages_archive)(?:_\d+)?\.csv$/iu;
const STATISTICS_FILENAME = 'statistics.csv';
const textEncoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/** Error thrown for malformed or unsafe Reddit import input. */
export class RedditDataImportError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RedditDataImportError';
  }
}

// A short alias keeps the error convenient for callers that use the same
// convention as the chat importer.
export const ImportError = RedditDataImportError;

function asPositiveLimit(value, fallback, name, allowZero = false) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  const minimum = allowZero ? 0 : 1;
  if (!Number.isSafeInteger(number) || number < minimum) {
    throw new RedditDataImportError(`${name} must be a non-negative safe integer`);
  }
  return number;
}

function importLimits(options = {}) {
  const source = options?.limits && typeof options.limits === 'object'
    ? options.limits
    : options;
  return {
    maxRows: asPositiveLimit(source?.maxRows, MAX_REDDIT_ROWS, 'maxRows', true),
    maxFieldBytes: asPositiveLimit(source?.maxFieldBytes, MAX_REDDIT_FIELD_BYTES, 'maxFieldBytes'),
    maxArchiveBytes: asPositiveLimit(source?.maxArchiveBytes, MAX_REDDIT_ARCHIVE_BYTES, 'maxArchiveBytes'),
    maxDecompressedBytes: asPositiveLimit(source?.maxDecompressedBytes, MAX_REDDIT_DECOMPRESSED_BYTES, 'maxDecompressedBytes'),
    maxMemberBytes: asPositiveLimit(source?.maxMemberBytes, MAX_REDDIT_MEMBER_BYTES, 'maxMemberBytes'),
    maxMembers: asPositiveLimit(source?.maxMembers, MAX_REDDIT_MEMBERS, 'maxMembers'),
  };
}

function normalizeArchivePath(name) {
  return String(name ?? '').replaceAll('\\', '/');
}

function isSafeArchivePath(name) {
  const path = normalizeArchivePath(name);
  if (!path || path.includes('\u0000') || path.startsWith('/') || /^[A-Za-z]:/u.test(path)) return false;
  const parts = path.split('/');
  // Empty final parts are normal for directory entries. Empty interior parts
  // and dot segments are rejected so the same policy applies on every OS.
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === '..' || part === '.' || (part === '' && index < parts.length - 1)) return false;
  }
  return true;
}

function basename(name) {
  const path = normalizeArchivePath(name);
  return path.split('/').at(-1) || '';
}

function isSafeSupportedPath(name) {
  return isSafeArchivePath(name) && FILENAME_PATTERN.test(basename(name));
}

function isStatisticsPath(name) {
  return isSafeArchivePath(name) && basename(name).toLowerCase() === STATISTICS_FILENAME;
}

/**
 * Classify a Reddit CSV filename, returning null for unsupported or unsafe
 * paths. Nested account-export directories are allowed; traversal and
 * absolute paths are not.
 */
export function classifyRedditFilename(name) {
  if (typeof name !== 'string' || !isSafeArchivePath(name)) return null;
  const match = basename(name).match(FILENAME_PATTERN);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Validate and return an absolute HTTP(S) URL. The returned value is the URL's
 * normalized absolute form; credentials, control characters, and executable
 * or data schemes are never accepted.
 */
export function safeRedditUrl(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || /[\u0000-\u001f\u007f]/u.test(text)) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) return null;
  if (parsed.username || parsed.password) return null;
  return parsed.href;
}

function utf8Bytes(value) {
  return textEncoder.encode(value).byteLength;
}

function decodeUtf8(bytes, filename) {
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    throw new RedditDataImportError(`${filename}: invalid UTF-8 text`);
  }
}

function ensureFieldLimit(value, filename, maxFieldBytes) {
  if (utf8Bytes(value) > maxFieldBytes) {
    throw new RedditDataImportError(`${filename}: field exceeds the size limit`);
  }
}

/** Parse RFC 4180 CSV, including quoted commas, escaped quotes, and newlines. */
export function parseRedditCsvRecords(text, filename = 'CSV', options = {}) {
  const maxRows = asPositiveLimit(options.maxRows, MAX_REDDIT_ROWS, 'maxRows', true);
  const maxFieldBytes = asPositiveLimit(options.maxFieldBytes, MAX_REDDIT_FIELD_BYTES, 'maxFieldBytes');
  const source = String(text ?? '').replace(/^\ufeff/u, '');
  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let afterQuote = false;
  let line = 1;

  const finishField = () => {
    ensureFieldLimit(field, filename, maxFieldBytes);
    row.push(field);
    field = '';
    afterQuote = false;
  };
  const finishRow = () => {
    finishField();
    if (row.some((value) => value !== '')) {
      records.push(row);
      // One record is the header. Data-row limits are enforced here rather
      // than counting blank lines as rows.
      if (records.length > maxRows + 1) {
        throw new RedditDataImportError(`${filename}: row limit exceeded`);
      }
    }
    row = [];
  };

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (inQuotes) {
      if (character === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else {
        field += character;
        if (character === '\n') line += 1;
      }
      // This avoids re-encoding ordinary small fields for every character,
      // while still stopping a large field before it can grow without bound.
      if (field.length > maxFieldBytes) ensureFieldLimit(field, filename, maxFieldBytes);
      continue;
    }

    if (afterQuote) {
      if (character === ',') {
        finishField();
      } else if (character === '\n' || character === '\r') {
        finishRow();
        if (character === '\r' && source[index + 1] === '\n') index += 1;
        line += 1;
      } else if (character !== ' ' && character !== '\t') {
        throw new RedditDataImportError(`${filename}: malformed quote near line ${line}`);
      }
      continue;
    }

    if (character === '"') {
      if (field !== '') throw new RedditDataImportError(`${filename}: malformed quote near line ${line}`);
      inQuotes = true;
    } else if (character === ',') {
      finishField();
    } else if (character === '\n' || character === '\r') {
      finishRow();
      if (character === '\r' && source[index + 1] === '\n') index += 1;
      line += 1;
    } else {
      field += character;
      if (field.length > maxFieldBytes) ensureFieldLimit(field, filename, maxFieldBytes);
    }
  }

  if (inQuotes) throw new RedditDataImportError(`${filename}: unterminated quoted field`);
  if (field !== '' || row.length || afterQuote) finishRow();
  return records;
}

function headerName(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[\s-]+/gu, '_');
}

const SCHEMAS = Object.freeze({
  posts: Object.freeze({
    type: 'post',
    required: ['id', 'permalink', 'date', 'subreddit', 'title', 'url', 'body'],
    fields: Object.freeze({
      id: ['id'],
      permalink: ['permalink'],
      date: ['date', 'created_at', 'created_utc', 'timestamp'],
      subreddit: ['subreddit'],
      gildings: ['gildings'],
      title: ['title'],
      url: ['url'],
      body: ['body', 'selftext'],
    }),
  }),
  comments: Object.freeze({
    type: 'comment',
    required: ['id', 'permalink', 'date', 'subreddit', 'body'],
    fields: Object.freeze({
      id: ['id'],
      permalink: ['permalink'],
      date: ['date', 'created_at', 'created_utc', 'timestamp'],
      subreddit: ['subreddit'],
      body: ['body'],
    }),
  }),
  // Reddit's saved exports are link inventories. Deliberately do not project
  // apparent date/body columns from them: those columns have varied between
  // export versions and can contain unrelated or reconstructed content.
  saved_posts: Object.freeze({
    type: 'post',
    required: ['id', 'permalink'],
    fields: Object.freeze({
      id: ['id'],
      permalink: ['permalink'],
    }),
  }),
  saved_comments: Object.freeze({
    type: 'comment',
    required: ['id', 'permalink'],
    fields: Object.freeze({
      id: ['id'],
      permalink: ['permalink'],
    }),
  }),
  messages_archive: Object.freeze({
    type: 'message',
    required: ['id', 'permalink', 'thread_id', 'date', 'sender', 'recipient', 'subject', 'body'],
    fields: Object.freeze({
      id: ['id'],
      permalink: ['permalink'],
      thread_id: ['thread_id'],
      date: ['date', 'created_at', 'created_utc', 'timestamp'],
      sender: ['from', 'sender'],
      recipient: ['to', 'recipient'],
      subject: ['subject'],
      body: ['body', 'message'],
    }),
  }),
});

function columnIndexes(header, category, filename) {
  const schema = SCHEMAS[category];
  const names = header.map(headerName);
  const duplicate = names.find((name, index) => name && names.indexOf(name) !== index);
  if (duplicate) throw new RedditDataImportError(`${filename}: duplicate header ${duplicate}`);

  const aliases = new Map();
  for (const [field, accepted] of Object.entries(schema.fields)) {
    for (const alias of accepted) aliases.set(alias, field);
  }
  const indexes = Object.create(null);
  for (let index = 0; index < names.length; index += 1) {
    const field = aliases.get(names[index]);
    if (field) indexes[field] = index;
  }
  const missing = schema.required.filter((field) => indexes[field] === undefined);
  if (missing.length) {
    throw new RedditDataImportError(`${filename}: missing required columns: ${missing.join(', ')}`);
  }
  return indexes;
}

function rawField(values, indexes, field) {
  const index = indexes[field];
  return index === undefined ? '' : String(values[index] ?? '');
}

function timestampFor(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (/^[-+]?\d+(?:\.\d+)?$/u.test(text)) {
    const number = Number(text);
    if (!Number.isFinite(number)) return null;
    return Math.abs(number) >= 1e11 ? number / 1000 : number;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed / 1000 : null;
}

function dateField(value) {
  const text = String(value ?? '').trim();
  return timestampFor(text) === null ? null : text;
}

function projectRow(values, indexes, category) {
  const schema = SCHEMAS[category];
  const id = rawField(values, indexes, 'id').trim();
  if (!id) return null;

  const permalink = safeRedditUrl(rawField(values, indexes, 'permalink'));
  const record = {
    category,
    type: schema.type,
    id,
    permalink,
    title: '',
    subject: '',
    body: '',
    subreddit: '',
    url: null,
    date: null,
    timestamp: null,
  };

  if (category === 'posts') {
    record.title = rawField(values, indexes, 'title');
    record.body = rawField(values, indexes, 'body');
    record.subreddit = rawField(values, indexes, 'subreddit').trim();
    record.url = safeRedditUrl(rawField(values, indexes, 'url'));
    const date = dateField(rawField(values, indexes, 'date'));
    record.date = date;
    record.timestamp = timestampFor(date);
    if (indexes.gildings !== undefined) record.gildings = rawField(values, indexes, 'gildings');
  } else if (category === 'comments') {
    record.body = rawField(values, indexes, 'body');
    record.subreddit = rawField(values, indexes, 'subreddit').trim();
    const date = dateField(rawField(values, indexes, 'date'));
    record.date = date;
    record.timestamp = timestampFor(date);
  } else if (category === 'messages_archive') {
    record.thread_id = rawField(values, indexes, 'thread_id').trim();
    record.sender = rawField(values, indexes, 'sender').trim();
    record.recipient = rawField(values, indexes, 'recipient').trim();
    record.subject = rawField(values, indexes, 'subject');
    record.body = rawField(values, indexes, 'body');
    const date = dateField(rawField(values, indexes, 'date'));
    record.date = date;
    record.timestamp = timestampFor(date);
  }

  // Saved rows intentionally retain only their identifier and safe permalink;
  // the common empty fields above make them convenient for the data model.
  return record;
}

function parseCategoryCsv(text, filename, category, limits, remainingRows) {
  const records = parseRedditCsvRecords(text, filename, {
    maxRows: Math.min(limits.maxRows, remainingRows),
    maxFieldBytes: limits.maxFieldBytes,
  });
  if (!records.length) throw new RedditDataImportError(`${filename}: missing CSV header`);
  const indexes = columnIndexes(records[0], category, filename);
  const projected = [];
  for (const values of records.slice(1)) {
    const record = projectRow(values, indexes, category);
    if (record) projected.push(record);
  }
  return projected;
}

function bytesOf(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new RedditDataImportError('file picker returned unreadable bytes');
}

function fileBytes(file) {
  if (file?.bytes !== undefined) return bytesOf(file.bytes);
  if (file?.data !== undefined) return bytesOf(file.data);
  if (file instanceof Uint8Array || file instanceof ArrayBuffer || ArrayBuffer.isView(file)) return bytesOf(file);
  throw new RedditDataImportError('file picker returned unreadable bytes');
}

function u16(view, offset) {
  return view.getUint16(offset, true);
}

function u32(view, offset) {
  return view.getUint32(offset, true);
}

function u64(view, offset) {
  if (offset < 0 || offset + 8 > view.byteLength) return null;
  const low = view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  const value = high * 0x1_0000_0000 + low;
  return Number.isSafeInteger(value) ? value : null;
}

function signature(view, offset, value) {
  return offset >= 0 && offset + 4 <= view.byteLength && u32(view, offset) === value;
}

function findEndOfCentralDirectory(bytes, view) {
  const minimum = Math.max(0, bytes.byteLength - 22 - 0xffff);
  for (let offset = bytes.byteLength - 22; offset >= minimum; offset -= 1) {
    if (signature(view, offset, 0x06054b50)) {
      const commentLength = u16(view, offset + 20);
      if (offset + 22 + commentLength <= bytes.byteLength) return offset;
    }
  }
  throw new RedditDataImportError('ZIP archive has no valid central directory');
}

function readZip64Fields(bytes, extraOffset, extraLength, compressedSize, originalSize, localOffset) {
  const extra = new DataView(bytes.buffer, bytes.byteOffset + extraOffset, extraLength);
  const needOriginal = originalSize === 0xffff_ffff;
  const needCompressed = compressedSize === 0xffff_ffff;
  const needOffset = localOffset === 0xffff_ffff;
  if (!needOriginal && !needCompressed && !needOffset) {
    return { compressedSize, originalSize, localOffset };
  }

  let cursor = 0;
  let values = { compressedSize, originalSize, localOffset };
  while (cursor + 4 <= extra.byteLength) {
    const id = extra.getUint16(cursor, true);
    const length = extra.getUint16(cursor + 2, true);
    cursor += 4;
    if (cursor + length > extra.byteLength) break;
    if (id === 1) {
      let valueCursor = cursor;
      if (needOriginal) {
        values.originalSize = u64(extra, valueCursor);
        valueCursor += 8;
      }
      if (needCompressed) {
        values.compressedSize = u64(extra, valueCursor);
        valueCursor += 8;
      }
      if (needOffset) values.localOffset = u64(extra, valueCursor);
      break;
    }
    cursor += length;
  }
  if ((needOriginal && values.originalSize === null)
    || (needCompressed && values.compressedSize === null)
    || (needOffset && values.localOffset === null)) return null;
  return values;
}

function decodeZipName(bytes, offset, length, flags) {
  const nameBytes = bytes.subarray(offset, offset + length);
  if (flags & 0x800) {
    try {
      return utf8Decoder.decode(nameBytes);
    } catch {
      throw new RedditDataImportError('ZIP archive has an invalid UTF-8 member path');
    }
  }
  let result = '';
  for (const byte of nameBytes) result += String.fromCharCode(byte);
  return result;
}

/**
 * Read central-directory metadata before asking fflate to expand anything.
 * fflate's filter prevents unsupported members from being decompressed, but
 * it cannot expose the encryption flag and its filter is too late for a
 * container-wide bomb/traversal policy.
 */
function preflightZip(bytes, filename, limits, budget) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = findEndOfCentralDirectory(bytes, view);
  let count = u16(view, end + 10);
  let centralSize = u32(view, end + 12);
  let centralOffset = u32(view, end + 16);

  const disk = u16(view, end + 4);
  const centralDisk = u16(view, end + 6);
  if (disk !== 0 || centralDisk !== 0) throw new RedditDataImportError(`${filename}: multi-disk ZIP archives are not supported`);

  if (count === 0xffff || centralSize === 0xffff_ffff || centralOffset === 0xffff_ffff) {
    const locator = end - 20;
    if (!signature(view, locator, 0x07064b50)) throw new RedditDataImportError(`${filename}: invalid ZIP64 directory`);
    const zip64Offset = u64(view, locator + 8);
    if (zip64Offset === null || !signature(view, zip64Offset, 0x06064b50)) {
      throw new RedditDataImportError(`${filename}: invalid ZIP64 directory`);
    }
    count = u64(view, zip64Offset + 32);
    centralSize = u64(view, zip64Offset + 40);
    centralOffset = u64(view, zip64Offset + 48);
    if (count === null || centralSize === null || centralOffset === null) {
      throw new RedditDataImportError(`${filename}: invalid ZIP64 directory`);
    }
  }

  if (budget.members + count > limits.maxMembers) throw new RedditDataImportError(`${filename}: ZIP member limit exceeded`);
  budget.members += count;
  if (!Number.isSafeInteger(centralOffset) || !Number.isSafeInteger(centralSize)
    || centralOffset < 0 || centralSize < 0 || centralOffset + centralSize > bytes.byteLength) {
    throw new RedditDataImportError(`${filename}: invalid ZIP central directory`);
  }

  const members = [];
  const seenNames = new Set();
  let offset = centralOffset;
  let declaredBytes = 0;
  for (let index = 0; index < count; index += 1) {
    if (!signature(view, offset, 0x02014b50) || offset + 46 > bytes.byteLength) {
      throw new RedditDataImportError(`${filename}: invalid ZIP central directory`);
    }
    const flags = u16(view, offset + 8);
    const compressed = u32(view, offset + 20);
    const original = u32(view, offset + 24);
    const nameLength = u16(view, offset + 28);
    const extraLength = u16(view, offset + 30);
    const commentLength = u16(view, offset + 32);
    const recordEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > bytes.byteLength || recordEnd > centralOffset + centralSize) {
      throw new RedditDataImportError(`${filename}: invalid ZIP central directory`);
    }

    const name = decodeZipName(bytes, offset + 46, nameLength, flags);
    if (seenNames.has(name)) throw new RedditDataImportError(`${filename}: duplicate ZIP member ${name}`);
    seenNames.add(name);
    if (!isSafeArchivePath(name)) throw new RedditDataImportError(`${filename}: unsafe ZIP path ${name}`);
    if (flags & 0x41) throw new RedditDataImportError(`${filename}: encrypted ZIP archives are not supported`);

    const fields = readZip64Fields(
      bytes,
      offset + 46 + nameLength,
      extraLength,
      compressed,
      original,
      u32(view, offset + 42),
    );
    if (!fields) throw new RedditDataImportError(`${filename}: invalid ZIP64 member sizes`);
    if (fields.originalSize > limits.maxMemberBytes) {
      throw new RedditDataImportError(`${filename}: ZIP member exceeds the size limit`);
    }
    declaredBytes += fields.originalSize;
    if (budget.declaredBytes + declaredBytes > limits.maxDecompressedBytes) {
      throw new RedditDataImportError(`${filename}: ZIP decompressed size limit exceeded`);
    }

    // Check the local header's encryption flag too. The central directory is
    // authoritative for extraction, but checking both closes up malformed ZIP
    // variants which disagree about the flag.
    if (fields.localOffset !== null && fields.localOffset + 6 <= bytes.byteLength
      && signature(view, fields.localOffset, 0x04034b50) && (u16(view, fields.localOffset + 6) & 0x41)) {
      throw new RedditDataImportError(`${filename}: encrypted ZIP archives are not supported`);
    }

    members.push({
      name,
      isDirectory: normalizeArchivePath(name).endsWith('/'),
      category: classifyRedditFilename(name),
      statistics: isStatisticsPath(name),
      originalSize: fields.originalSize,
    });
    offset = recordEnd;
  }
  if (offset > centralOffset + centralSize) throw new RedditDataImportError(`${filename}: invalid ZIP central directory`);
  budget.declaredBytes += declaredBytes;
  return members;
}

function unzipRedditArchive(bytes, filename, limits, budget) {
  const members = preflightZip(bytes, filename, limits, budget);
  let entries;
  try {
    entries = unzipSync(bytes, {
      // The preflight above has already accounted for every member. This
      // filter is still essential: fflate must not inflate ignored files.
      filter(file) {
        return isSafeSupportedPath(file.name) || isStatisticsPath(file.name);
      },
    });
  } catch (error) {
    if (error instanceof RedditDataImportError) throw error;
    throw new RedditDataImportError(`${filename}: invalid ZIP archive`);
  }
  return { entries, members };
}

function accountNameFromCsv(text, filename, limits) {
  let rows;
  try {
    rows = parseRedditCsvRecords(text, filename, {
      maxRows: Math.min(limits.maxRows, 10_000),
      maxFieldBytes: limits.maxFieldBytes,
    });
  } catch (error) {
    if (/field exceeds|row limit/iu.test(error.message)) throw error;
    return null;
  }
  for (const row of rows) {
    const key = headerName(row[0]);
    if (['account_name', 'account-name'].includes(key) && String(row[1] ?? '').trim()) {
      return String(row[1]).trim();
    }
  }
  return null;
}

function isZipFilename(name) {
  return /\.zip$/iu.test(String(name ?? ''));
}

function isCsvFilename(name) {
  return /\.csv$/iu.test(String(name ?? ''));
}

/**
 * Parse Reddit export CSVs selected directly or contained in ZIP archives.
 * Unsupported CSV/archive members are recorded in `ignoredFiles` and are not
 * decoded. The returned records contain only fields in the category schemas;
 * in particular IP addresses, email addresses, and unknown columns are never
 * copied into the result.
 */
export function parseRedditDataFiles(files, options = {}) {
  let selected;
  if (files == null) selected = [];
  else if (Array.isArray(files)) selected = files;
  else selected = [files];
  if (!selected.length) throw new RedditDataImportError('Choose a ZIP or CSV export first');
  const limits = importLimits(options);
  const totalInput = selected.reduce((sum, file) => sum + fileBytes(file).byteLength, 0);
  if (totalInput > limits.maxArchiveBytes) throw new RedditDataImportError('Selected archive is too large');

  const records = [];
  const counts = Object.fromEntries(CATEGORIES.map((category) => [category, 0]));
  const ignoredFiles = [];
  const budget = { members: 0, declaredBytes: 0, actualBytes: 0 };
  let accountName = null;
  const addStandaloneBytes = (bytes, filename) => {
    if (bytes.byteLength > limits.maxMemberBytes) throw new RedditDataImportError(`${filename}: file exceeds the size limit`);
    budget.actualBytes += bytes.byteLength;
    if (budget.actualBytes > limits.maxDecompressedBytes) throw new RedditDataImportError('CSV decompressed size limit exceeded');
  };

  const addCsv = (category, bytes, filename) => {
    const remainingRows = limits.maxRows - records.length;
    if (remainingRows < 0) throw new RedditDataImportError('CSV row limit exceeded');
    const projected = parseCategoryCsv(
      decodeUtf8(bytes, filename),
      filename,
      category,
      limits,
      remainingRows,
    );
    if (records.length + projected.length > limits.maxRows) {
      throw new RedditDataImportError('CSV row limit exceeded');
    }
    records.push(...projected);
    counts[category] += projected.length;
  };

  for (const file of selected) {
    const bytes = fileBytes(file);
    const filename = String(file?.name || 'selected file');
    if (isZipFilename(filename)) {
      const archive = unzipRedditArchive(bytes, filename, limits, budget);
      for (const member of archive.members) {
        if (member.isDirectory) continue;
        if (!member.category && !member.statistics) ignoredFiles.push(member.name);
        const memberBytes = archive.entries[member.name];
        if (!(memberBytes instanceof Uint8Array)) continue;
        if (memberBytes.byteLength > limits.maxMemberBytes) {
          throw new RedditDataImportError(`${filename}: ZIP member exceeds the size limit`);
        }
        budget.actualBytes += memberBytes.byteLength;
        if (budget.actualBytes > limits.maxDecompressedBytes) {
          throw new RedditDataImportError(`${filename}: ZIP decompressed size limit exceeded`);
        }
        if (member.statistics) {
          accountName ||= accountNameFromCsv(decodeUtf8(memberBytes, member.name), member.name, limits);
        } else if (member.category) {
          addCsv(member.category, memberBytes, member.name);
        }
      }
    } else if (isCsvFilename(filename)) {
      const shortName = basename(filename);
      const category = classifyRedditFilename(filename);
      if (!isSafeArchivePath(filename)
        && (FILENAME_PATTERN.test(shortName) || shortName.toLowerCase() === STATISTICS_FILENAME)) {
        throw new RedditDataImportError(`${filename}: unsafe file path`);
      }
      if (category) {
        addStandaloneBytes(bytes, filename);
        addCsv(category, bytes, filename);
      } else if (isStatisticsPath(filename)) {
        addStandaloneBytes(bytes, filename);
        accountName ||= accountNameFromCsv(decodeUtf8(bytes, filename), filename, limits);
      } else {
        ignoredFiles.push(filename);
      }
    } else {
      ignoredFiles.push(filename);
    }
  }

  return { records, counts, ignoredFiles, accountName };
}

export default {
  classifyRedditFilename,
  parseRedditDataFiles,
  safeRedditUrl,
  MAX_REDDIT_ROWS,
  MAX_REDDIT_FIELD_BYTES,
};
