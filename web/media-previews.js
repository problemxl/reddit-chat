const ALLOWED_MEDIA_HOST = 'matrix.redditspace.com';
const ALLOWED_MEDIA_PREFIX = '/_matrix/media/v3/download/reddit.com/';
export const MAX_MEDIA_PREVIEWS = 4;

// Keep this deliberately narrower than a generic URL parser. Matrix media IDs
// are one path segment; rejecting all other URL components prevents query,
// redirect, and alternate-host tricks from becoming image requests.
const ALLOWED_MEDIA_PATH = new RegExp(
  `^${ALLOWED_MEDIA_PREFIX.replaceAll('/', '\\/')}[A-Za-z0-9._~-]+$`,
);
const MEDIA_URL_CANDIDATE = /https:\/\/matrix\.redditspace\.com\/[^\s<>"'`]+/g;
const TRAILING_PUNCTUATION = /[.,!?;:'"\u2019)\]}\u3009\u300b]+$/;

function removeTrailingPunctuation(candidate) {
  let cleaned = candidate;
  while (TRAILING_PUNCTUATION.test(cleaned)) cleaned = cleaned.slice(0, -1);
  return cleaned;
}

export function isAllowlistedMediaUrl(value) {
  if (typeof value !== 'string' || !value || value.includes('?') || value.includes('#')
      || !value.startsWith(`https://${ALLOWED_MEDIA_HOST}/`)) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:'
      || parsed.hostname !== ALLOWED_MEDIA_HOST
      || parsed.host !== ALLOWED_MEDIA_HOST
      || parsed.username
      || parsed.password
      || parsed.search
      || parsed.hash) return false;
  if (!ALLOWED_MEDIA_PATH.test(parsed.pathname)) return false;
  try {
    const mediaId = parsed.pathname.slice(ALLOWED_MEDIA_PREFIX.length);
    return !decodeURIComponent(mediaId).includes('/');
  } catch {
    return false;
  }
}

export function extractAllowlistedMediaUrls(text, max = MAX_MEDIA_PREVIEWS) {
  if (typeof text !== 'string' || max <= 0) return [];
  const found = [];
  const seen = new Set();
  for (const match of text.matchAll(MEDIA_URL_CANDIDATE)) {
    const candidate = removeTrailingPunctuation(match[0]);
    if (!isAllowlistedMediaUrl(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    found.push(candidate);
    if (found.length >= max) break;
  }
  return found;
}
