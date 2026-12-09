import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLinkIndex,
  extractHttpUrls,
  filterLinkIndex,
  normalizeHttpUrl,
  paginateLinks,
  sortLinks,
} from '../web/link-library.js';

const messages = [
  {
    message_id: 'message-1', conversation_id: 1, conversation_name: 'Synthetic room',
    username: 'synthetic-alice', created_ts: 1735787045, created_at: '2025-01-02 03:04:05 UTC',
    message: 'Read https://Example.invalid/path?q=one#part, and [the docs](http://docs.invalid/guide).',
  },
  {
    message_id: 'message-2', conversation_id: 2, conversation_name: 'Other synthetic room',
    username: 'synthetic-bob', created_ts: 1735869845, created_at: '2025-01-03 02:04:05 UTC',
    message: 'Again https://example.invalid/path?q=one#part. Also https://matrix.redditspace.com/_matrix/media/v3/download/reddit.com/synthetic-image.',
  },
  {
    message_id: 'message-3', conversation_id: 1, conversation_name: 'Synthetic room',
    username: 'synthetic-alice', created_ts: 1735956245, created_at: '2025-01-04 02:04:05 UTC',
    message: 'Unsafe javascript:alert(1) data:text/plain,no and malformed https://bad host.invalid.',
  },
];

const mediaUrl = 'https://matrix.redditspace.com/_matrix/media/v3/download/reddit.com/synthetic-image';

test('extracts safe HTTP(S) URLs from prose and markdown without unsafe schemes', () => {
  assert.deepEqual(extractHttpUrls('See https://example.invalid/a?q=x#fragment), <https://docs.invalid/x>. javascript:alert(1) data:text/plain,no'), [
    { url: 'https://example.invalid/a?q=x#fragment', isMedia: false },
    { url: 'https://docs.invalid/x', isMedia: false },
  ]);
  assert.equal(normalizeHttpUrl('https://user:pass@example.invalid/private'), null);
  assert.equal(normalizeHttpUrl('javascript:alert(1)'), null);
  assert.equal(normalizeHttpUrl('data:text/plain,no'), null);
});

test('deduplicates URLs while retaining every source occurrence and accurate counts', () => {
  const index = buildLinkIndex(messages);
  assert.equal(index.uniqueCount, 3);
  assert.equal(index.occurrenceCount, 4);
  const repeated = index.links.find((item) => item.url === 'https://example.invalid/path?q=one#part');
  assert.equal(repeated.occurrences.length, 2);
  assert.deepEqual(repeated.occurrences.map((item) => item.messageId), ['message-1', 'message-2']);
  assert.equal(index.links.find((item) => item.url === mediaUrl).isMedia, true);
});

test('uses created_at for null timestamps and keeps unknown dates sortable', () => {
  const index = buildLinkIndex([
    {
      message_id: 'dated', created_ts: null, created_at: '2025-01-05 00:00:00 UTC',
      message: 'https://dated.invalid/with-fallback-date',
    },
    { message_id: 'unknown', created_ts: null, created_at: '', message: 'https://unknown.invalid/no-date' },
  ]);
  const dated = index.links.find((link) => link.url.includes('dated.invalid'));
  const unknown = index.links.find((link) => link.url.includes('unknown.invalid'));
  assert.equal(dated.occurrences[0].createdTs, Date.parse('2025-01-05T00:00:00Z') / 1000);
  assert.equal(unknown.latestTs, null);
  assert.deepEqual(sortLinks(index.links, 'recent').map((link) => link.url), [dated.url, unknown.url]);
});

test('filters by exact hostname, source metadata, inclusive dates, and link kind', () => {
  const index = buildLinkIndex(messages);
  assert.equal(filterLinkIndex(index, { domain: 'example.invalid.evil' }).links.length, 0);
  assert.equal(filterLinkIndex(index, { domain: 'example.invalid' }).uniqueCount, 1);
  assert.equal(filterLinkIndex(index, { conversation: '1' }).occurrenceCount, 2);
  assert.equal(filterLinkIndex(index, { sender: 'synthetic-bob' }).uniqueCount, 2);
  assert.equal(filterLinkIndex(index, { from: '2025-01-03', to: '2025-01-03' }).occurrenceCount, 2);
  assert.equal(filterLinkIndex(index, { kind: 'media' }).uniqueCount, 1);
  assert.equal(filterLinkIndex(index, { kind: 'text' }).uniqueCount, 2);
});

test('sorts newest first and paginates without rendering the whole result set', () => {
  const index = buildLinkIndex(messages);
  const recent = sortLinks(index.links, 'recent');
  assert.equal(recent[0].url, mediaUrl);
  const page = paginateLinks(recent, { offset: 1, limit: 1 });
  assert.deepEqual(page.items.map((item) => item.url), ['https://example.invalid/path?q=one#part']);
  assert.equal(page.total, 3);
  assert.equal(page.hasMore, true);
  assert.equal(paginateLinks(recent, { offset: 99, limit: 10 }).items.length, 0);
});

test('does not execute or preserve HTML from message source metadata', () => {
  const index = buildLinkIndex([{
    ...messages[0], message_id: '<script>synthetic</script>', username: '<img src=x>',
    message: '<script>alert(1)</script> https://safe.invalid/',
  }]);
  assert.equal(index.links[0].occurrences[0].messageId, '<script>synthetic</script>');
  assert.equal(index.links[0].occurrences[0].sender, '<img src=x>');
});
