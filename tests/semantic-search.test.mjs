import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkMessages,
  cosineScore,
  messageMatchesFilters,
  normalizeVector,
  rankSemanticResults,
  reciprocalRankFusion,
} from '../web/semantic-search.js';
import { prepareModelChunks, splitTokenSafe } from '../web/semantic-chunking.js';
import { buildLengthBatches, deduplicateTextEntries, extractNormalizedRows } from '../web/semantic-batching.js';
import { adapterDetails, normalizeBackendMode, probeWebGPU } from '../web/semantic-backend.js';

const message = (id, conversation_id, message, created_ts, username = 'synthetic-account') => ({
  message_id: id, conversation_id, message, created_ts, username,
});

test('chunks only adjacent messages from the same conversation and time window', () => {
  const chunks = chunkMessages([
    message('a1', 1, 'first synthetic note', 100),
    message('a2', 1, 'second synthetic note', 110),
    message('b1', 2, 'different synthetic room', 111),
    message('a3', 1, 'same room after a long gap', 2000),
  ], { maxChars: 200, maxMessages: 4, maxGapSeconds: 60 });
  assert.deepEqual(chunks.map((chunk) => chunk.message_ids), [['a1', 'a2'], ['b1'], ['a3']]);
  assert.equal(chunks.every((chunk) => chunk.messages.every((item) => item.conversation_id === chunk.conversation_id)), true);
});

test('preserves long message text across bounded chunks', () => {
  const body = 'synthetic '.repeat(80);
  const chunks = chunkMessages([message('long', 1, body, 100)], { maxChars: 100 });
  assert.equal(chunks.length > 1, true);
  assert.equal(chunks.map((chunk) => chunk.messages[0].message).join('').length >= body.length, true);
});

test('preserves fragment text instead of re-expanding long messages during model preparation', () => {
  const body = 'synthetic-fragment '.repeat(240);
  const rawChunks = chunkMessages([message('long', 1, body, 100)], { maxChars: 120 });
  const prepared = prepareModelChunks(rawChunks, (text) => [...String(text)].length, 256);

  assert.equal(prepared.map((chunk) => chunk.text).join(''), rawChunks.map((chunk) => chunk.text).join(''));
  assert.equal(prepared.flatMap((chunk) => chunk.message_ids).every((id) => id === 'long'), true);
  assert.ok(prepared.length < rawChunks.length * 4, 'preparation must not repeat every long message for every fragment');
});

test('splits many words at token boundaries without dropping whitespace', () => {
  const source = '  alpha   beta\ngamma  delta epsilon   ';
  const countTokens = (text) => (text.match(/\S+/gu) || []).length;
  const parts = splitTokenSafe(source, countTokens, 2);

  assert.ok(parts.length > 1);
  assert.equal(parts.join(''), source);
  assert.equal(parts.every((part) => countTokens(part) <= 2), true);
  assert.equal(parts.some((part) => part.includes('\n')), true);
});

test('splits one huge token using the injected tokenizer budget', () => {
  const source = 'x'.repeat(1001);
  const countTokens = (text) => [...text].length;
  const parts = splitTokenSafe(source, countTokens, 17);

  assert.ok(parts.length > 1);
  assert.equal(parts.join(''), source);
  assert.equal(parts.every((part) => countTokens(part) <= 17), true);
});

test('extracts and normalizes every row of a batched embedding tensor', () => {
  const rows = extractNormalizedRows({
    dims: [2, 2],
    data: new Float32Array([3, 4, 0, 5]),
  }, 2, 2);
  assert.equal(rows.length, 2);
  assert.ok(Math.abs(rows[0][0] - 0.6) < 0.00001);
  assert.ok(Math.abs(rows[0][1] - 0.8) < 0.00001);
  assert.deepEqual([...rows[1]], [0, 1]);
  assert.throws(() => extractNormalizedRows({ dims: [2, 2], data: [1, 2, 3] }, 2, 2), /incomplete/u);
});

test('deduplicates exact passage text without merging different message fragments', () => {
  const result = deduplicateTextEntries([
    { text: 'same', message_ids: ['one'] },
    { text: 'same', message_ids: ['two'] },
    { text: 'different', message_ids: ['one'] },
  ]);
  assert.deepEqual(result.entries.map((entry) => [entry.text, entry.occurrences, entry.chunkIndexes]), [
    ['same', 2, [0, 1]],
    ['different', 1, [2]],
  ]);
  assert.equal(result.byText.get('same').index, 0);
});

test('builds stable dynamic-padding batches without changing input identities', () => {
  const entries = [0, 1, 2, 3, 4].map((index) => ({ index, tokenCount: [40, 10, 20, 40, 10][index] }));
  const batches = buildLengthBatches(entries, { maxBatchSize: 3, maxBatchTokens: 80 });
  assert.deepEqual(batches.flat().map((entry) => entry.index), [1, 4, 2, 0, 3]);
  assert.equal(batches.every((batch) => batch.length <= 3), true);
  assert.equal(batches.every((batch) => Math.max(...batch.map((entry) => entry.tokenCount)) * batch.length <= 80), true);
});

test('model chunks budget usernames, message text, and separators together', () => {
  const countTokens = (text) => [...String(text)].filter((character) => character !== ' ').length;
  const rawChunks = [{
    chunk_id: 'room:0',
    conversation_id: 'room',
    messages: [
      message('one', 'room', 'alpha beta', 100, 'very-long-user'),
      message('two', 'room', 'gamma', 101, 'bob'),
    ],
  }];
  const prepared = prepareModelChunks(rawChunks, countTokens, 12);

  assert.ok(prepared.length > 1);
  assert.equal(prepared.every((chunk) => countTokens(chunk.text) <= 12), true);
  assert.equal(prepared.flatMap((chunk) => chunk.messages).some((item) => item.message_id === 'one'), true);
  assert.equal(prepared.flatMap((chunk) => chunk.messages).some((item) => item.message_id === 'two'), true);
  assert.equal(prepared.map((chunk) => chunk.text).join(''), 'very-long-user: alpha beta\nbob: gamma');
  assert.equal(prepared.every((chunk) => !chunk.text.includes('\\n')), true);
});

test('probes WebGPU absence without throwing and does not claim hardware speed', async () => {
  assert.deepEqual(await probeWebGPU({ navigator: {} }), {
    available: false,
    reason: 'WebGPU is not available in this worker',
  });
  assert.equal(normalizeBackendMode('webgpu-fp16'), 'webgpu-fp16');
  assert.equal(normalizeBackendMode('unknown'), 'auto');
  const adapter = { isFallbackAdapter: true, info: { description: 'SwiftShader' }, features: new Set(['shader-f16']) };
  const details = adapterDetails(adapter);
  assert.equal(details.isFallback, true);
  assert.match(details.hardwareClaim, /speed not claimed/u);
});

test('normalizes vectors and safely handles zero vectors', () => {
  const normalized = normalizeVector([3, 4]);
  assert.ok(Math.abs(normalized[0] - 0.6) < 0.00001);
  assert.ok(Math.abs(normalized[1] - 0.8) < 0.00001);
  assert.deepEqual([...normalizeVector([0, 0])], [0, 0]);
  assert.ok(Math.abs(cosineScore(normalized, [0.6, 0.8]) - 1) < 0.000001);
  assert.equal(cosineScore([1], [1, 2]), 0);
});

test('ranks semantic results deterministically and applies message filters', () => {
  const messages = [
    message('one', 1, 'synthetic river', 100, 'alice'),
    message('two', 2, 'synthetic mountain', 200, 'bob'),
  ];
  const chunks = chunkMessages(messages, { maxChars: 200 });
  const data = rankSemanticResults(chunks, [[1, 0], [0.4, 0.9]], [1, 0], { username: 'alice' });
  assert.deepEqual(data.results.map((result) => result.message_id), ['one']);
  assert.equal(data.match_count, 1);
  assert.equal(messageMatchesFilters(messages[0], { from: '1970-01-01', to: '1970-01-02' }), true);
  assert.equal(messageMatchesFilters(messages[0], { from: '1970-01-02' }), false);
});

test('filters semantic results per message even when a chunk contains other senders and dates', () => {
  const messages = [
    message('in-filter', 1, 'allowed context', 100, 'alice'),
    message('wrong-sender', 1, 'dominant matching context', 101, 'bob'),
    message('wrong-date', 1, 'another matching context', 100000000, 'alice'),
  ];
  const chunks = chunkMessages(messages, { maxChars: 1000, maxMessages: 4, maxGapSeconds: 100000000 });
  const data = rankSemanticResults(chunks, [[1, 0]], [1, 0], { username: 'alice', from: '1970-01-01', to: '1970-01-02' });

  assert.deepEqual(data.results.map((result) => result.message_id), ['in-filter']);
  assert.equal(data.results[0].matching_passage.includes('dominant matching context'), true);
  assert.equal(data.results[0].matching_passage.includes('another matching context'), true);
});

test('reciprocal rank fusion deduplicates and paginates without combining scores', () => {
  const keyword = [message('same', 1, 'keyword passage', 100), message('keyword-only', 1, 'other', 90)];
  const semantic = [message('same', 1, 'keyword passage', 100), message('meaning-only', 2, 'related', 80)];
  const fused = reciprocalRankFusion(keyword, semantic, { offset: 0, limit: 10 });
  assert.equal(fused.match_count, 3);
  assert.equal(fused.results[0].message_id, 'same');
  assert.deepEqual(fused.results[0].hybrid_sources, ['keyword', 'semantic']);
  assert.equal(fused.results[0].semantic_score, undefined);
  const page = reciprocalRankFusion(keyword, semantic, { offset: 1, limit: 1 });
  assert.equal(page.results.length, 1);
  assert.equal(page.match_count, 3);
});
