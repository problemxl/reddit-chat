import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync } from 'fflate';
import {
  classifyRedditFilename,
  parseRedditDataFiles,
  safeRedditUrl,
  MAX_REDDIT_ROWS,
  MAX_REDDIT_FIELD_BYTES,
} from '../web/reddit-data-import.js';
import {
  buildRedditDataModel,
  paginateRecords,
  queryRedditRecords,
  sortRecords,
} from '../web/reddit-data.js';

const encoder = new TextEncoder();
const csv = (headers, rows) => `${headers.join(',')}\n${rows.map((row) => row.map((value) => {
  const text = String(value ?? '');
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}).join(',')).join('\n')}\n`;
const file = (name, text) => ({ name, bytes: encoder.encode(text) });
const postHeader = ['id', 'permalink', 'date', 'ip', 'subreddit', 'gildings', 'title', 'url', 'body', 'unknown'];
const commentHeader = ['id', 'permalink', 'date', 'ip', 'subreddit', 'body', 'email'];
const savedHeader = ['id', 'permalink', 'date', 'body', 'ip'];
const pmHeader = ['id', 'permalink', 'thread_id', 'date', 'ip', 'from', 'to', 'subject', 'body', 'email'];

function expectError(action, pattern) {
  assert.throws(action, (error) => {
    assert.match(error.message, pattern);
    return true;
  });
}

function archive(entries) {
  return { name: 'synthetic-export.zip', bytes: zipSync(Object.fromEntries(
    Object.entries(entries).map(([name, value]) => [name, encoder.encode(value)]),
  )) };
}

test('classifies only safe supported basenames and numbered parts', () => {
  assert.equal(classifyRedditFilename('project/posts.csv'), 'posts');
  assert.equal(classifyRedditFilename('project\\comments_12.csv'), 'comments');
  assert.equal(classifyRedditFilename('SAVED_POSTS_01.CSV'), 'saved_posts');
  assert.equal(classifyRedditFilename('messages_archive_9.csv'), 'messages_archive');
  assert.equal(classifyRedditFilename('posts.csv.bak'), null);
  assert.equal(classifyRedditFilename('posts_final.csv'), null);
  assert.equal(classifyRedditFilename('../posts.csv'), null);
  assert.equal(classifyRedditFilename('/posts.csv'), null);
  assert.equal(classifyRedditFilename('C:/posts.csv'), null);
});

test('projects every category with strict field projection and safe URL policy', () => {
  const imported = parseRedditDataFiles([archive({
    'account-project/posts.csv': csv(postHeader, [[
      'p-1', 'https://www.reddit.com/r/synthetic/comments/p-1/', '2025-01-02 03:04:05 UTC',
      '203.0.113.7', 'synthetic', 'ignored', '<script>synthetic title</script>',
      'javascript:alert(1)', '<img src=x> body', 'unknown',
    ]]),
    'account-project/comments.csv': `\ufeff${csv(commentHeader, [[
      'c-1', 'https://www.reddit.com/r/synthetic/comments/p-1/c-1/', 'not-a-date',
      '203.0.113.8', 'synthetic', 'comment body', 'private@example.invalid',
    ]])}`,
    'account-project/saved_posts_1.csv': csv(savedHeader, [['p-2', 'https://www.reddit.com/saved/p-2', '2025-01-03', 'recovered text', '203.0.113.9']]),
    'account-project/saved_comments.csv': csv(savedHeader, [['c-2', 'https://www.reddit.com/saved/c-2', '2025-01-04', 'recovered text', '203.0.113.10']]),
    'account-project/messages_archive.csv': csv(pmHeader, [['m-1', '', 'thread-1', '2025-01-05', '203.0.113.11', 'synthetic-from', 'synthetic-to', '<script>subject</script>', 'private body', 'private@example.invalid']]),
    'account-project/wrong.csv': '<script>must never be parsed</script>\n',
    'account-project/statistics.csv': 'account name,synthetic-account\n',
  })]);
  assert.equal(imported.records.length, 5);
  const post = imported.records.find((record) => record.category === 'posts');
  assert.equal(post.title, '<script>synthetic title</script>');
  assert.equal(post.body, '<img src=x> body');
  assert.equal(post.url, null);
  assert.equal(post.ip, undefined);
  assert.equal(post.email, undefined);
  assert.equal(post.unknown, undefined);
  const saved = imported.records.find((record) => record.category === 'saved_posts');
  assert.equal(saved.body, '');
  assert.equal(saved.date, null);
  assert.equal(saved.timestamp, null);
  assert.equal(saved.permalink, 'https://www.reddit.com/saved/p-2');
  const pm = imported.records.find((record) => record.category === 'messages_archive');
  assert.equal(pm.sender, 'synthetic-from');
  assert.equal(pm.recipient, 'synthetic-to');
  assert.equal(pm.thread_id, 'thread-1');
  const modelRecord = buildRedditDataModel(imported.records).categories.messages_archive[0];
  assert.equal(modelRecord.thread_id, 'thread-1');
  assert.equal(pm.ip, undefined);
  assert.equal(pm.email, undefined);
  assert.ok(imported.counts.posts === 1 && imported.counts.messages_archive === 1);
  assert.equal(imported.ignoredFiles.some((name) => name.endsWith('wrong.csv')), true);
});

test('accepts multiline BOM CSV and ignores unsupported ZIP members without decoding them', () => {
  const imported = parseRedditDataFiles([archive({
    'nested/posts.csv': `\ufeff${csv(postHeader, [['p-1', 'https://example.invalid/p-1', '2025-01-01', 'ip', 's', '', 'title', '', 'line one\nline two', '']])}`,
    'nested/notes.csv': '\ufeff"unterminated',
    'nested/chat_history.csv': 'private chat data that the explorer must ignore',
  })]);
  assert.equal(imported.records[0].body, 'line one\nline two');
});

test('rejects traversal and encrypted archives while preserving path-safe nested prefixes', () => {
  expectError(() => parseRedditDataFiles([archive({ '../posts.csv': csv(postHeader, []) })]), /path|unsafe/i);
  // A fake encrypted bit in a central-directory entry is enough to exercise
  // the preflight without using any real account export.
  const encrypted = archive({ 'posts.csv': csv(postHeader, []) });
  const bytes = encrypted.bytes.slice();
  const central = bytes.findIndex((value, index) => value === 0x50 && bytes[index + 1] === 0x4b && bytes[index + 2] === 0x01 && bytes[index + 3] === 0x02);
  assert.ok(central > 0);
  bytes[central + 8] |= 1;
  expectError(() => parseRedditDataFiles([{ name: 'encrypted.zip', bytes }]), /encrypt/i);
});

test('enforces rows and UTF-8 field limits with friendly errors', () => {
  const rows = Array.from({ length: 3 }, (_, index) => [String(index), 'https://example.invalid', '2025-01-01', '', 's', '', 't', '', 'b', '']);
  expectError(() => parseRedditDataFiles([file('posts.csv', csv(postHeader, rows))], {
    limits: { maxRows: 2 },
  }), /row limit/i);
  expectError(() => parseRedditDataFiles([file('posts.csv', csv(postHeader, [['p', 'https://example.invalid', '2025-01-01', '', 's', '', 't', '', '🙂🙂', '']]))], {
    limits: { maxFieldBytes: 3 },
  }), /field/i);
  assert.ok(MAX_REDDIT_ROWS > 0 && MAX_REDDIT_FIELD_BYTES > 0);
});

test('handles invalid dates, duplicate IDs by category, filters, search, sort, and pagination', () => {
  const model = buildRedditDataModel({
    posts: [
      { id: 'same', permalink: 'https://example.invalid/old', date: '2025-01-01', subreddit: 'one', title: 'old' },
      { id: 'same', permalink: 'https://example.invalid/new', date: '2025-01-02', subreddit: 'one', title: 'new' },
      { id: 'shared', permalink: 'https://example.invalid/shared-post', date: '2025-01-03', subreddit: 'two', title: 'cross type' },
    ],
    saved_posts: [{ id: 'shared', permalink: 'https://example.invalid/saved' }],
    comments: [{ id: 'c', permalink: 'https://example.invalid/c', date: 'bad', subreddit: 'two', body: 'needle comment' }],
    messages_archive: [{ id: 'm', date: '2025-01-04', from: 'alice', to: 'bob', subject: 'needle pm', body: 'body' }],
  });
  assert.equal(model.categories.posts.length, 2);
  assert.equal(model.categories.saved_posts.length, 1, 'same ID in another category must not merge');
  assert.equal(model.query({ query: 'needle', filters: { subreddit: 'two' } }).total, 1);
  assert.equal(model.query({ filters: { sender: 'alice' } }).items[0].id, 'm');
  assert.equal(sortRecords(model.records, 'newest').at(-1).timestamp, null);
  const page = paginateRecords(model.records, { offset: 1, limit: 2 });
  assert.equal(page.items.length, 2);
  assert.equal(page.hasMore, true);
  assert.equal(queryRedditRecords(model.records, { query: 'cross', page: 1, limit: 1 }).items[0].category, 'posts');
});

test('queries a 10k-record archive with bounded pagination without rendering the full page', () => {
  const records = Array.from({ length: 10_000 }, (_, index) => ({
    category: index % 2 ? 'comments' : 'posts',
    id: `record-${index}`,
    date: `2025-01-${String((index % 28) + 1).padStart(2, '0')}`,
    subreddit: 'synthetic',
    title: `synthetic title ${index}`,
    body: 'synthetic searchable body',
    permalink: `https://example.invalid/${index}`,
  }));
  const page = queryRedditRecords(records, { query: 'searchable', limit: 50, offset: 9_950 });
  assert.equal(page.items.length, 50);
  assert.equal(page.total, 10_000);
  assert.equal(page.hasMore, false);
});

test('safe URLs are exact HTTP(S) without credentials or executable schemes', () => {
  assert.equal(safeRedditUrl('https://example.invalid/a?q=1#x'), 'https://example.invalid/a?q=1#x');
  assert.equal(safeRedditUrl('http://user:pass@example.invalid/a'), null);
  assert.equal(safeRedditUrl('javascript:alert(1)'), null);
  assert.equal(safeRedditUrl('data:text/html,evil'), null);
  assert.equal(safeRedditUrl('/relative/path'), null);
});
