import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ExportCanceledError,
  collectConversationMessages,
  compareMessages,
  sanitizeFilename,
  serializeConversationHtml,
  serializeConversationMarkdown,
  serializeSearchResultsCsv,
} from '../web/archive-export.js';

function syntheticMessage(index, createdTs = 1000) {
  return {
    message_id: `m-${String(index).padStart(4, '0')}`,
    username: index % 2 ? 'alice' : 'bob',
    message: `message ${index}`,
    created_ts: createdTs,
    created_at: `2025-01-01 00:00:${String(index % 60).padStart(2, '0')} UTC`,
  };
}

test('collects every page, including duplicate timestamps and null timestamps, once', async () => {
  const all = Array.from({ length: 1007 }, (_, index) => syntheticMessage(index, index < 1000 ? 1000 : null));
  // This models both server modes: newest-first slices, with each response
  // reversed to the UI's ascending page order.
  const newestFirst = all.slice().sort((left, right) => {
    const byTime = (right.created_ts ?? -Infinity) - (left.created_ts ?? -Infinity);
    return byTime || (left.message_id < right.message_id ? 1 : -1);
  });
  const pages = [];
  const fetchPage = async (_id, { limit, offset }) => {
    const page = newestFirst.slice(offset, offset + limit).reverse();
    pages.push({ limit, offset });
    return { message_count: all.length, messages: page };
  };
  const messages = await collectConversationMessages(fetchPage, 'room-1');

  assert.equal(messages.length, all.length);
  assert.equal(new Set(messages.map(({ message_id: id }) => id)).size, all.length);
  assert.deepEqual(messages, all.slice().sort(compareMessages));
  assert.deepEqual(pages.map(({ offset }) => offset), [0, 500, 1000]);
});

test('cancels a conversation collection when the captured view is replaced', async () => {
  let current = true;
  await assert.rejects(
    collectConversationMessages(async (_id, { offset }) => {
      current = false;
      return { message_count: 2, messages: [syntheticMessage(offset)] };
    }, 'room-1', { isCurrent: () => current }),
    (error) => error instanceof ExportCanceledError,
  );
});

test('serializes hostile conversation text as text-only safe HTML and markdown', () => {
  const conversation = { conversation_id: 7, channel_name: 'Room <x>', message_count: 1 };
  const messages = [{
    ...syntheticMessage(1),
    username: '<img src=x onerror=alert(1)>',
    message: '<script>alert(1)</script>\nhttps://example.invalid/a?x=1&y=2 javascript:alert(2)',
  }];
  const html = serializeConversationHtml(conversation, messages);
  assert.match(html, /&lt;script&gt;alert/);
  assert.doesNotMatch(html, /<script|<img|onerror=/iu);
  assert.match(html, /href="https:\/\/example\.invalid\/a\?x=1&amp;y=2"/u);
  assert.doesNotMatch(html, /javascript:/iu);
  assert.match(html, /default-src 'none'/u);
  assert.doesNotMatch(html, /<img|<script|<link[^>]+stylesheet|@import|url\(/iu);

  const markdown = serializeConversationMarkdown(conversation, messages);
  assert.doesNotMatch(markdown, /<script>/iu);
  assert.match(markdown, /&lt;script&gt;/u);
});

test('search CSV is loaded-only, RFC quoted, and guards formula-like text', () => {
  const csv = serializeSearchResultsCsv([{
    conversation_id: 2,
    conversation_name: 'Room, "quoted"',
    message_id: 'm-1',
    username: 'alice',
    created_at: '2025-01-01 00:00:00 UTC',
    created_ts: 1735689600,
    message: ' \t=HYPERLINK("https://bad.invalid")\nnext line',
    hidden_archive_field: 'must not be exported',
  }]);
  assert.match(csv, /conversation_id,conversation_name,message_id,username,created_at,created_ts,message/u);
  assert.match(csv, /"Room, ""quoted"""/u);
  assert.match(csv, /"' \t=HYPERLINK/u);
  assert.match(csv, /"[^\n]*\nnext line"/u);
  assert.doesNotMatch(csv, /hidden_archive_field|must not be exported/u);
});

test('filename sanitization removes path/control characters and bounds length', () => {
  const filename = sanitizeFilename('../very\\bad:/name?\u0000' + 'x'.repeat(300));
  assert.ok(filename.length <= 100);
  assert.doesNotMatch(filename, /[\\/:?\u0000]/u);
  assert.notEqual(filename, '.');
  assert.notEqual(filename, '..');
});
