import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { parseImportFiles } from './local-import.js';
import { fallbackSnippet, prepareSearchQuery } from './local-search.js';

const MESSAGE_PAGE_SIZE = 100;
let db;
let sqlite;
let ready;

const SCHEMA = `
CREATE TABLE conversations (
 conversation_id INTEGER PRIMARY KEY AUTOINCREMENT,
 channel_key TEXT NOT NULL UNIQUE,
 channel_url TEXT NOT NULL DEFAULT '',
 channel_name TEXT NOT NULL DEFAULT '',
 conversation_type TEXT NOT NULL DEFAULT '',
 display_name TEXT,
 me_username TEXT
);
CREATE TABLE messages (
 message_id TEXT PRIMARY KEY,
 conversation_id INTEGER NOT NULL REFERENCES conversations,
 username TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '',
 created_at TEXT, created_ts INTEGER, updated_at TEXT,
 subreddit TEXT NOT NULL DEFAULT '', thread_parent_message_id TEXT NOT NULL DEFAULT ''
);
CREATE VIRTUAL TABLE chat_fts USING fts5(message, content='', contentless_delete=1);
CREATE INDEX idx_messages_conv_ts ON messages(conversation_id, created_ts, message_id);
CREATE INDEX idx_messages_conv_username ON messages(conversation_id, username);
`;

function response(id, ok, data, error = '') {
  self.postMessage({ id, ok, ...(ok ? { data } : { error }) });
}

function rows(sql, bind = []) {
  return db.exec({ sql, bind, rowMode: 'object', returnValue: 'resultRows' });
}

function one(sql, bind = []) {
  return rows(sql, bind)[0] || null;
}

function run(sql, bind = []) {
  db.exec({ sql, bind });
}

function timestamp(value) {
  const text = String(value || '').trim().replace(/ UTC$/u, '');
  if (!text) return null;
  const parsed = Date.parse(`${text.replace(' ', 'T')}Z`);
  return Number.isNaN(parsed) ? null : Math.floor(parsed / 1000);
}

function tx(callback) {
  run('BEGIN');
  try {
    const result = callback();
    run('COMMIT');
    return result;
  } catch (error) {
    try { run('ROLLBACK'); } catch { /* preserve original import error */ }
    throw error;
  }
}

function ensureConversation(row) {
  const key = row.channel_url.trim() || row.channel_name.trim() || `_unknown:${row.message_id}`;
  const existing = one('SELECT conversation_id FROM conversations WHERE channel_key = ?', [key]);
  if (existing) return existing.conversation_id;
  run(`INSERT INTO conversations(channel_key, channel_url, channel_name, conversation_type)
       VALUES (?, ?, ?, ?)`, [key, row.channel_url.trim(), row.channel_name.trim() || key, row.conversation_type.trim()]);
  return one('SELECT conversation_id FROM conversations WHERE channel_key = ?', [key]).conversation_id;
}

function importRows(rowsToImport, accountName) {
  const byConversation = new Map();
  tx(() => {
    for (const row of rowsToImport) {
      const conversationId = ensureConversation(row);
      byConversation.set(conversationId, true);
      const existing = one('SELECT rowid, username, message, created_at, created_ts, updated_at, subreddit, thread_parent_message_id, conversation_id FROM messages WHERE message_id = ?', [row.message_id.trim()]);
      const values = [row.username.trim(), row.message, row.created_at.trim() || null, timestamp(row.created_at), row.updated_at.trim() || null, row.subreddit.trim(), row.thread_parent_message_id.trim(), conversationId, row.message_id.trim()];
      if (existing) {
        const changed = [existing.username, existing.message, existing.created_at, existing.created_ts, existing.updated_at, existing.subreddit, existing.thread_parent_message_id, existing.conversation_id].some((value, index) => value !== values[index]);
        if (changed) {
          run(`UPDATE messages SET username=?, message=?, created_at=?, created_ts=?, updated_at=?, subreddit=?, thread_parent_message_id=?, conversation_id=? WHERE message_id=?`, values);
          run('DELETE FROM chat_fts WHERE rowid = ?', [existing.rowid]);
          run('INSERT INTO chat_fts(rowid, message) VALUES (?, ?)', [existing.rowid, row.message]);
        }
      } else {
        run(`INSERT INTO messages(username, message, created_at, created_ts, updated_at, subreddit, thread_parent_message_id, conversation_id, message_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, values);
        const inserted = one('SELECT rowid FROM messages WHERE message_id = ?', [row.message_id.trim()]);
        run('INSERT INTO chat_fts(rowid, message) VALUES (?, ?)', [inserted.rowid, row.message]);
      }
    }
    recomputeNames(accountName);
  });
  return stats();
}

function stripUser(value) {
  return String(value).replace(/^\/?u\//u, '');
}

function recomputeNames(accountName) {
  const candidates = accountName ? [accountName, `/u/${accountName}`, `u/${accountName}`] : [];
  let me = null;
  for (const candidate of candidates) {
    if (one('SELECT 1 FROM messages WHERE username = ? LIMIT 1', [candidate])) { me = candidate; break; }
  }
  if (!me) me = one('SELECT username FROM messages GROUP BY username ORDER BY COUNT(DISTINCT conversation_id) DESC, COUNT(*) DESC LIMIT 1')?.username || null;
  run('UPDATE conversations SET me_username = ?', [me]);
  for (const conversation of rows('SELECT conversation_id, conversation_type, channel_name FROM conversations')) {
    const people = rows('SELECT username, COUNT(*) AS count FROM messages WHERE conversation_id = ? GROUP BY username', [conversation.conversation_id]);
    const others = people.filter((person) => person.username !== me).sort((a, b) => b.count - a.count || a.username.localeCompare(b.username));
    const direct = ['direct', 'reddit_titled_direct', 'classic_admin', 'mod_staff'].includes(conversation.conversation_type);
    let displayName = conversation.channel_name;
    if (direct && conversation.channel_name.startsWith('http')) {
      const live = others.find((person) => !person.username.endsWith('/[deleted]') && person.username !== '/u/[deleted]');
      displayName = live ? stripUser(live.username) : others.length ? 'Deleted user' : conversation.channel_name;
      if (!others.length && me) displayName = one('SELECT message FROM messages WHERE conversation_id=? AND username=? ORDER BY created_ts ASC, rowid ASC LIMIT 1', [conversation.conversation_id, me])?.message || displayName;
      if (displayName.length > 40) displayName = `${displayName.slice(0, 40).trimEnd()}…`;
    }
    run('UPDATE conversations SET display_name = ? WHERE conversation_id = ?', [displayName, conversation.conversation_id]);
  }
}

function integerParam(params, name, fallback, minimum, maximum = Infinity) {
  const raw = params[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^-?\d+$/u.test(String(raw))) throw new Error(`${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`${name} must be an integer`);
  return Math.min(Math.max(value, minimum), maximum);
}

function validateDate(value, name) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new Error(`${name} must be a YYYY-MM-DD date`);
  }
}

function filterValues(params) {
  const conversation = params.conversation ? integerParam(params, 'conversation', null, 0) : null;
  const username = params.username || null;
  if (params.from) validateDate(params.from, 'from');
  if (params.to) validateDate(params.to, 'to');
  const from = params.from ? `${params.from} 00:00:00` : null;
  const to = params.to ? `${params.to}\x7f` : null;
  return [conversation, conversation, username, username, from, from, to, to];
}

function search(params) {
  const limit = integerParam(params, 'limit', 50, 1, 200);
  const offset = integerParam(params, 'offset', 0, 0);

  const query = String(params.q || '');
  const filters = filterValues(params);
  const where = `(? IS NULL OR m.conversation_id = ?) AND (? IS NULL OR m.username = ?) AND (? IS NULL OR m.created_at >= ?) AND (? IS NULL OR m.created_at < ?)`;
  const prepared = query.trim() ? prepareSearchQuery(query) : { match: null, exclusion: null };
  if (prepared.match === '') return { results: [], match_count: 0, query_time_ms: 0 };
  let countSql = `SELECT COUNT(*) AS count FROM messages m WHERE ${where}`;
  let resultSql = `SELECT m.message_id, m.conversation_id, m.username, m.message, m.created_at, m.created_ts, COALESCE(c.display_name,c.channel_name,'Conversation') AS conversation_name, m.subreddit, substr(m.message,1,160) AS snippet FROM messages m JOIN conversations c ON c.conversation_id=m.conversation_id WHERE ${where}`;
  let countBind = [...filters];
  let resultBind = [...filters];
  if (prepared.match) {
    countSql = `SELECT COUNT(*) AS count FROM messages m JOIN chat_fts ON chat_fts.rowid=m.rowid WHERE chat_fts MATCH ? AND ${where}`;
    resultSql = `SELECT m.message_id, m.conversation_id, m.username, m.message, m.created_at, m.created_ts, COALESCE(c.display_name,c.channel_name,'Conversation') AS conversation_name, m.subreddit, NULL AS snippet FROM messages m JOIN conversations c ON c.conversation_id=m.conversation_id JOIN chat_fts ON chat_fts.rowid=m.rowid WHERE chat_fts MATCH ? AND ${where} ORDER BY bm25(chat_fts) ASC, m.created_ts DESC, m.rowid DESC LIMIT ? OFFSET ?`;
    countBind = [prepared.match, ...filters]; resultBind = [prepared.match, ...filters, limit, offset];
  } else if (prepared.exclusion) {
    countSql = `SELECT COUNT(*) AS count FROM messages m WHERE m.rowid NOT IN (SELECT rowid FROM chat_fts WHERE chat_fts MATCH ?) AND ${where}`;
    resultSql = `SELECT m.message_id, m.conversation_id, m.username, m.message, m.created_at, m.created_ts, COALESCE(c.display_name,c.channel_name,'Conversation') AS conversation_name, m.subreddit, substr(m.message,1,160) AS snippet FROM messages m JOIN conversations c ON c.conversation_id=m.conversation_id WHERE m.rowid NOT IN (SELECT rowid FROM chat_fts WHERE chat_fts MATCH ?) AND ${where} ORDER BY m.created_ts DESC, m.rowid DESC LIMIT ? OFFSET ?`;
    countBind = [prepared.exclusion, ...filters]; resultBind = [prepared.exclusion, ...filters, limit, offset];
  } else {
    resultSql += ' ORDER BY m.created_ts DESC, m.rowid DESC LIMIT ? OFFSET ?';
    resultBind = [...filters, limit, offset];
  }
  const matchCount = one(countSql, countBind).count;
  const results = rows(resultSql, resultBind).map((result) => ({ ...result, snippet: result.snippet || fallbackSnippet(result.message, query) }));
  return { results, match_count: matchCount, query_time_ms: 0 };
}

function conversations(params) {
  const limit = Math.min(Math.max(Number.parseInt(params.limit || 500, 10) || 500, 1), 500);
  const offset = Math.max(Number.parseInt(params.offset || 0, 10) || 0, 0);
  const result = rows(`SELECT c.conversation_id,c.channel_key,c.channel_url,COALESCE(c.display_name,c.channel_name) AS channel_name,c.conversation_type,c.me_username,COALESCE((SELECT m.subreddit FROM messages m WHERE m.conversation_id=c.conversation_id AND m.subreddit<>'' ORDER BY m.created_ts DESC,m.rowid DESC LIMIT 1),'') AS subreddit,COUNT(m.message_id) AS message_count,MIN(m.created_ts) AS first_ts,MAX(m.created_ts) AS last_ts FROM conversations c LEFT JOIN messages m ON m.conversation_id=c.conversation_id GROUP BY c.conversation_id ORDER BY last_ts IS NULL,last_ts DESC LIMIT ? OFFSET ?`, [limit, offset]);
  const participants = rows('SELECT conversation_id, username FROM messages GROUP BY conversation_id, username ORDER BY conversation_id, username');
  for (const item of result) item.participants = participants.filter((person) => person.conversation_id === item.conversation_id).map((person) => person.username);
  return result;
}

function messages(conversationId, params) {
  const id = Number.parseInt(conversationId, 10);
  if (!Number.isInteger(id) || !one('SELECT 1 FROM conversations WHERE conversation_id=?', [id])) throw new Error('conversation not found');
  const limit = integerParam(params, 'limit', MESSAGE_PAGE_SIZE, 1, 500);
  const before = params.before === undefined || params.before === '' ? null : integerParam(params, 'before', null, Number.MIN_SAFE_INTEGER);
  const after = params.after === undefined || params.after === '' ? null : integerParam(params, 'after', null, Number.MIN_SAFE_INTEGER);
  if (before !== null && after !== null) throw new Error('before and after cannot be combined');
  const beforeId = params.before_id || null; const afterId = params.after_id || null;
  if ((beforeId && before === null) || (afterId && after === null)) throw new Error('cursor id requires a cursor');
  const count = one('SELECT COUNT(*) AS count FROM messages WHERE conversation_id=?', [id]).count;
  const cursorBefore = before === null ? 1 : 0; const cursorAfter = after === null ? 1 : 0;
  const predicate = `conversation_id=? AND (? OR (? IS NULL AND created_ts < ?) OR (? IS NOT NULL AND (created_ts < ? OR (created_ts=? AND message_id<?)))) AND (? OR (? IS NULL AND created_ts > ?) OR (? IS NOT NULL AND (created_ts > ? OR (created_ts=? AND message_id>?))))`;
  const binds = [id, cursorBefore, beforeId, before, beforeId, before, before, beforeId, cursorAfter, afterId, after, afterId, after, after, afterId, limit];
  const descending = before !== null || after === null;
  const order = descending ? 'DESC' : 'ASC';
  const result = rows(`SELECT message_id,username,message,created_at,created_ts,subreddit,thread_parent_message_id FROM messages WHERE ${predicate} ORDER BY created_ts ${order},message_id ${order} LIMIT ?`, binds);
  if (descending) result.reverse();
  return { conversation_id: id, message_count: count, messages: result };
}

function stats() {
  return one('SELECT (SELECT COUNT(*) FROM messages) AS messages,(SELECT COUNT(*) FROM conversations) AS conversations,(SELECT COUNT(DISTINCT username) FROM messages) AS participants,(SELECT MIN(created_ts) FROM messages) AS first_ts,(SELECT MAX(created_ts) FROM messages) AS last_ts');
}

function resetDatabase() {
  if (db) db.close();
  db = new sqlite.oo1.DB(':memory:', 'c');
  run(SCHEMA);
}

async function initialize() {
  sqlite = await sqlite3InitModule({ locateFile: (file) => new URL(file, import.meta.url).href });
  db = new sqlite.oo1.DB(':memory:', 'c');
  let fts5 = false;
  try {
    run('CREATE VIRTUAL TABLE fts_probe USING fts5(value)');
    run('DROP TABLE fts_probe');
    fts5 = true;
  } catch {
    self.postMessage({ type: 'ready', fts5: false });
    return;
  }
  run(SCHEMA);
  self.postMessage({ type: 'ready', fts5 });
}

ready = initialize();
self.addEventListener('message', async (event) => {
  const { id, type } = event.data || {};
  try {
    await ready;
    if (type === 'clear') {
      resetDatabase(); response(id, true, stats()); return;
    }
    if (type === 'import') {
      const files = event.data.files.map((file) => ({ name: file.name, bytes: new Uint8Array(file.bytes) }));
      const parsed = parseImportFiles(files);
      resetDatabase();
      response(id, true, importRows(parsed.rows, parsed.accountName)); return;
    }
    if (type === 'api') {
      const { path, params } = event.data;
      let data;
      if (path === '/stats') data = stats();
      else if (path === '/conversations') data = conversations(params);
      else if (path === '/search') data = search(params);
      else {
        const match = path.match(/^\/conversations\/(\d+)\/messages$/u);
        if (!match) throw new Error('not found');
        data = messages(match[1], params);
      }
      response(id, true, data); return;
    }
    throw new Error('unknown local operation');
  } catch (error) {
    response(id, false, null, error.message || 'Local operation failed');
  }
});
