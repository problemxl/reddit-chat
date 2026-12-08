import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_MEDIA_PREVIEWS,
  extractAllowlistedMediaUrls,
  isAllowlistedMediaUrl,
} from '../web/media-previews.js';

const media = (id) => `https://matrix.redditspace.com/_matrix/media/v3/download/reddit.com/${id}`;

test('accepts only exact HTTPS Reddit Matrix media URLs', () => {
  assert.equal(isAllowlistedMediaUrl(media('synthetic-media-1')), true);
  assert.equal(isAllowlistedMediaUrl('https://matrix.redditspace.com/_matrix/media/v3/download/reddit.com/synthetic-media-1?download=1'), false);
  assert.equal(isAllowlistedMediaUrl('https://matrix.redditspace.com/_matrix/media/v2/download/reddit.com/synthetic-media-1'), false);
  assert.equal(isAllowlistedMediaUrl('https://matrix.redditspace.com.evil.invalid/_matrix/media/v3/download/reddit.com/synthetic-media-1'), false);
  assert.equal(isAllowlistedMediaUrl('https://matrix.redditspace.com/_matrix/media/v3/download/evil.invalid/synthetic-media-1'), false);
  assert.equal(isAllowlistedMediaUrl('http://matrix.redditspace.com/_matrix/media/v3/download/reddit.com/synthetic-media-1'), false);
  assert.equal(isAllowlistedMediaUrl('javascript:alert(1)'), false);
  assert.equal(isAllowlistedMediaUrl('data:image/png;base64,synthetic'), false);
  assert.equal(isAllowlistedMediaUrl('https://matrix.redditspace.com/_matrix/media/v3/download/reddit.com/one/two'), false);
  assert.equal(isAllowlistedMediaUrl('https://matrix.redditspace.com/_matrix/media/v3/download/reddit.com/one%2Ftwo'), false);
  assert.equal(isAllowlistedMediaUrl('https://matrix.redditspace.com/_matrix/media/v3/download/reddit.com/one#fragment'), false);
  assert.equal(isAllowlistedMediaUrl('https://matrix.redditspace.com/_matrix/media/v3/download/reddit.com/one@evil.invalid'), false);
});

test('extracts prose URLs, removes punctuation, deduplicates, and caps previews', () => {
  const urls = [
    media('one'), media('two'), media('three'), media('four'), media('five'),
  ];
  const prose = `before ${urls[0]}, after ${urls[1]} and (${urls[0]}). ${urls[2]}! ${urls[3]} ${urls[4]}`;
  assert.deepEqual(extractAllowlistedMediaUrls(prose), urls.slice(0, MAX_MEDIA_PREVIEWS));
});

test('ignores unsafe and malformed URL-like text without changing prose input', () => {
  const text = `safe ${media('ok')} unsafe javascript:alert(1) data:text/plain,no ${media('ok')}?x=1`;
  assert.deepEqual(extractAllowlistedMediaUrls(text), [media('ok')]);
});
