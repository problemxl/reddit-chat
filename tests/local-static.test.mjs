import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import {
  parseCsvText,
  parseImportFiles,
  MAX_ARCHIVE_BYTES,
} from '../web/local-import.js';
import {
  prepareSearchQuery,
  fallbackSnippet,
  extractSearchTerms,
} from '../web/local-search.js';

const HEADER = 'message_id,created_at,updated_at,username,message,thread_parent_message_id,channel_url,subreddit,channel_name,conversation_type';
const row = (id, message = 'Synthetic message') =>
  `${id},2025-01-02 03:04:05 UTC,,account-local,"${message.replaceAll('"', '""')}",,https://example.invalid/chat/room-a,topic-one,room-a,direct`;

function expectError(action, text) {
  assert.throws(action, (error) => {
    assert.match(error.message, new RegExp(text, 'i'));
    return true;
  });
}

test('parses UTF-8 BOM and quoted multiline CSV fields', () => {
  const records = parseCsvText(`\ufeff${HEADER}\n${row('m1', 'first line\nsecond, "quoted" line')}\n`, 'chat_history.csv');
  assert.equal(records.length, 1);
  assert.equal(records[0].message, 'first line\nsecond, "quoted" line');
  assert.equal(records[0].message_id, 'm1');
});

test('rejects malformed CSV and missing required columns', () => {
  expectError(() => parseCsvText(`${HEADER}\n"unclosed`, 'chat_history.csv'), 'unterminated');
  expectError(() => parseCsvText('message_id,message\nm1,body\n', 'chat_history.csv'), 'required');
});

test('accepts only chat history parts and statistics from a ZIP', () => {
  const archive = zipSync({
    'nested/chat_history_1.csv': new TextEncoder().encode(`${HEADER}\n${row('m1')}\n`),
    'nested/chat_history_2.csv': new TextEncoder().encode(`${HEADER}\n${row('m2')}\n`),
    'nested/posts.csv': new TextEncoder().encode('ip,body\nfixture-ip,ignored\n'),
    'nested/messages_archive.csv': new TextEncoder().encode('body\nignored\n'),
    'nested/statistics.csv': new TextEncoder().encode('statistic,value\naccount name,account-local\n'),
  });
  const imported = parseImportFiles([{ name: 'fixture.zip', bytes: archive }]);
  assert.equal(imported.rows.length, 2);
  assert.equal(imported.accountName, 'account-local');
  assert.deepEqual(imported.rows.map((item) => item.message_id), ['m1', 'm2']);
});

test('rejects invalid input and archive size limits', () => {
  expectError(() => parseImportFiles([{ name: 'notes.txt', bytes: new Uint8Array([1]) }]), 'ZIP or CSV');
  expectError(() => parseImportFiles([{ name: 'fixture.zip', bytes: new Uint8Array(MAX_ARCHIVE_BYTES + 1) }]), 'large');
  expectError(() => parseImportFiles([{ name: 'fixture.csv', bytes: new TextEncoder().encode('a,b\n1,2\n') }]), 'required');
});

test('prepares punctuation-safe FTS queries and exclusion-only queries', () => {
  assert.deepEqual(prepareSearchQuery("don't why?"), {
    match: '"don\'t" "why?"', exclusion: null,
  });
  assert.deepEqual(prepareSearchQuery('"exact phrase" tool* -old -"worn topic"'), {
    match: '"exact phrase" "tool"* NOT "old" NOT "worn topic"', exclusion: null,
  });
  assert.deepEqual(prepareSearchQuery('-old -"worn topic"'), {
    match: null, exclusion: '"old" OR "worn topic"',
  });
  assert.deepEqual(prepareSearchQuery('???'), { match: '', exclusion: null });
});

test('makes safe snippets and highlight terms without HTML interpretation', () => {
  const snippet = fallbackSnippet('<script>fixture</script> topic-one', 'topic-*');
  assert.match(snippet, /\[match\]topic-one\[\/match\]/);
  assert.deepEqual(extractSearchTerms('"exact phrase" -ignored tool*'), ['exact phrase', 'tool']);
});

test('static entry points allow only the intended image host in CSP', async () => {
  for (const file of ['web/index.html', 'web/static.html']) {
    const html = await readFile(join(process.cwd(), file), 'utf8');
    assert.match(html, /img-src 'self' https:\/\/matrix\.redditspace\.com/);
    assert.doesNotMatch(html, /img-src[^>]*\shttps:\s/s, 'CSP must not use a broad HTTPS image source');
    assert.match(html, /connect-src 'self'/);
  }
  const staticHtml = await readFile(join(process.cwd(), 'web/static.html'), 'utf8');
  assert.match(staticHtml, /connect-src 'self' https:\/\/huggingface\.co https:\/\/us\.aws\.cdn\.hf\.co/);
  assert.match(staticHtml, /worker-src 'self'/);
  assert.match(staticHtml, /script-src 'self'/);
  for (const file of ['dist/transformers/ort-wasm-simd-threaded.jsep.mjs', 'dist/transformers/ort-wasm-simd-threaded.jsep.wasm']) {
    assert.ok((await stat(join(process.cwd(), file))).size > 0, `${file} must be present for the local ONNX runtime`);
  }
});

// Keep this assertion close to the parser tests so changing a limit remains an
// intentional review decision rather than an accidental ZIP-bomb regression.
assert.ok(MAX_ARCHIVE_BYTES >= 10 * 1024 * 1024);
