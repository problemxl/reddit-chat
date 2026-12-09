import { unzipSync } from 'fflate';

export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
export const MAX_MEMBER_BYTES = 128 * 1024 * 1024;
export const MAX_MEMBERS = 1024;
export const MAX_ROWS = 1_000_000;
export const MAX_FIELD_BYTES = 4 * 1024 * 1024;

const CHAT_FILE_PATTERN = /^chat_history(?:_\d+)?\.csv$/iu;
const REQUIRED_COLUMNS = [
  'message_id', 'created_at', 'username', 'message', 'channel_url',
  'channel_name', 'conversation_type',
];
const COLUMNS = [
  'message_id', 'created_at', 'updated_at', 'username', 'message',
  'thread_parent_message_id', 'channel_url', 'subreddit', 'channel_name',
  'conversation_type',
];

export class ImportError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ImportError';
  }
}

function bytesOf(value) {
  return new TextEncoder().encode(String(value ?? '')).byteLength;
}

function now() {
  return globalThis.performance?.now?.() ?? Date.now();
}

function decodeUtf8(bytes, filename) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ImportError(`${filename}: invalid UTF-8 text`);
  }
}

/** Parse RFC 4180-style CSV, including quoted commas and newlines. */
export function parseCsvRecords(text, filename = 'CSV', limits = {}) {
  const maxRows = limits.maxRows ?? MAX_ROWS;
  const maxFieldBytes = limits.maxFieldBytes ?? MAX_FIELD_BYTES;
  const source = String(text ?? '').replace(/^\ufeff/u, '');
  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let afterQuote = false;
  let line = 1;

  const checkField = () => {
    if (bytesOf(field) > maxFieldBytes) {
      throw new ImportError(`${filename}: field exceeds the size limit`);
    }
  };
  const finishField = () => {
    checkField();
    row.push(field);
    field = '';
    afterQuote = false;
  };
  const finishRow = () => {
    finishField();
    if (row.some((value) => value !== '')) {
      records.push(row);
      if (records.length > maxRows + 1) {
        throw new ImportError(`${filename}: row limit exceeded`);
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
      // Checking the encoded size for every character makes large exports
      // quadratic because TextEncoder must re-encode the whole field. The
      // source/archive limits bound the temporary string; check exactly when
      // the inexpensive UTF-16 length could have crossed the byte limit.
      if (field.length > maxFieldBytes) checkField();
      continue;
    }
    if (afterQuote) {
      if (character === ',') {
        finishField();
      } else if (character === '\n' || character === '\r') {
        finishRow();
        if (character === '\r' && source[index + 1] === '\n') index += 1;
        line += 1;
      } else if (character === ' ' || character === '\t') {
        // Whitespace after a closing quote is accepted by common exporters.
      } else {
        throw new ImportError(`${filename}: malformed quote near line ${line}`);
      }
      continue;
    }
    if (character === '"') {
      if (field !== '') throw new ImportError(`${filename}: malformed quote near line ${line}`);
      inQuotes = true;
    } else if (character === ',') {
      finishField();
    } else if (character === '\n' || character === '\r') {
      finishRow();
      if (character === '\r' && source[index + 1] === '\n') index += 1;
      line += 1;
    } else {
      field += character;
      if (field.length > maxFieldBytes) checkField();
    }
  }
  if (inQuotes) throw new ImportError(`${filename}: unterminated quoted field`);
  if (field !== '' || row.length) finishRow();
  return records;
}

function headerIndex(header, filename) {
  const names = header.map((value) => String(value).trim().toLowerCase());
  const duplicate = names.find((name, index) => name && names.indexOf(name) !== index);
  if (duplicate) throw new ImportError(`${filename}: duplicate header ${duplicate}`);
  const missing = REQUIRED_COLUMNS.filter((name) => !names.includes(name));
  if (missing.length) {
    throw new ImportError(`${filename}: missing required columns: ${missing.join(', ')}`);
  }
  return Object.fromEntries(COLUMNS.map((name) => [name, names.indexOf(name)]));
}

export function parseCsvText(text, filename = 'chat_history.csv', limits = {}) {
  const records = parseCsvRecords(text, filename, limits);
  if (!records.length) throw new ImportError(`${filename}: missing CSV header`);
  const indexes = headerIndex(records[0], filename);
  const rows = [];
  for (const values of records.slice(1)) {
    const row = {};
    for (const column of COLUMNS) {
      const index = indexes[column];
      row[column] = index >= 0 ? String(values[index] ?? '') : '';
    }
    if (!row.message_id.trim()) continue;
    rows.push(row);
  }
  return rows;
}

function basename(name) {
  return String(name).replaceAll('\\', '/').split('/').pop().toLowerCase();
}

function isChatName(name) {
  return CHAT_FILE_PATTERN.test(basename(name));
}

function accountNameFromCsv(text, filename) {
  let records;
  try {
    records = parseCsvRecords(text, filename, { maxRows: 10_000 });
  } catch {
    return null;
  }
  for (const record of records) {
    if (record.length >= 2 && ['account name', 'account-name'].includes(record[0].trim().toLowerCase())) {
      return record[1].trim() || null;
    }
  }
  return null;
}

function asBytes(file) {
  if (file?.bytes instanceof Uint8Array) return file.bytes;
  if (file?.bytes instanceof ArrayBuffer) return new Uint8Array(file.bytes);
  throw new ImportError('file picker returned unreadable bytes');
}

function unzipArchive(bytes, filename) {
  let entries;
  let members = 0;
  let declaredBytes = 0;
  try {
    entries = unzipSync(bytes, {
      filter: (file) => {
        // The filter runs before expansion. Count every member, but retain
        // only permitted export classes so ignored files consume no memory.
        members += 1;
        declaredBytes += file.originalSize || 0;
        if (members > MAX_MEMBERS) throw new ImportError('ZIP member limit exceeded');
        if ((file.originalSize || 0) > MAX_MEMBER_BYTES) throw new ImportError('ZIP member exceeds the size limit');
        if (declaredBytes > MAX_DECOMPRESSED_BYTES) throw new ImportError('ZIP decompressed size limit exceeded');
        return isChatName(file.name) || basename(file.name) === 'statistics.csv';
      },
    });
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError(`${filename}: invalid ZIP archive`);
  }
  return entries;
}

/**
 * Parse selected local files. This function is deliberately independent of
 * the DOM so the worker and synthetic Node tests exercise the same parser.
 */
export function parseImportFiles(files) {
  const parseStarted = now();
  const selected = [...(files || [])];
  if (!selected.length) throw new ImportError('Choose a ZIP or CSV export first');
  const totalInput = selected.reduce((sum, file) => sum + asBytes(file).byteLength, 0);
  if (totalInput > MAX_ARCHIVE_BYTES) throw new ImportError('Selected archive is too large');

  const chatMembers = [];
  let accountName = null;
  let decompressionMs = 0;
  for (const file of selected) {
    const bytes = asBytes(file);
    const filename = String(file.name || 'selected file');
    if (filename.toLowerCase().endsWith('.zip')) {
      const decompressStarted = now();
      const entries = unzipArchive(bytes, filename);
      decompressionMs += now() - decompressStarted;
      for (const [name, value] of Object.entries(entries)) {
        if (name.endsWith('/')) continue;
        const shortName = basename(name);
        if (isChatName(shortName)) chatMembers.push([shortName, value]);
        else if (shortName === 'statistics.csv') {
          accountName ||= accountNameFromCsv(decodeUtf8(value, name), name);
        }
      }
    } else if (filename.toLowerCase().endsWith('.csv')) {
      if (basename(filename) === 'statistics.csv') {
        accountName ||= accountNameFromCsv(decodeUtf8(bytes, filename), filename);
      } else if (isChatName(filename)) {
        chatMembers.push([filename, bytes]);
      } else {
        throw new ImportError('Required chat_history.csv parts are the only supported chat CSV files');
      }
    } else {
      throw new ImportError('Select a ZIP or CSV export');
    }
  }
  if (!chatMembers.length) throw new ImportError('Required chat_history.csv files were not found');

  const csvStarted = now();
  const rows = [];
  for (const [filename, bytes] of chatMembers) {
    rows.push(...parseCsvText(decodeUtf8(bytes, filename), filename, {
      maxRows: MAX_ROWS - rows.length,
    }));
    if (rows.length > MAX_ROWS) throw new ImportError('CSV row limit exceeded');
  }
  if (!rows.length) throw new ImportError('No chat messages found');
  return {
    rows,
    accountName,
    timings: {
      decompression_ms: decompressionMs,
      csv_parse_ms: now() - csvStarted,
      parse_ms: now() - parseStarted,
    },
  };
}
