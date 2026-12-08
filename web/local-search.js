// Search-query helpers shared by the local SQLite worker and Node tests.
// The syntax deliberately mirrors serve.py: ordinary punctuation is quoted,
// while only a trailing * and a leading - have special meaning.

function hasFtsToken(text) {
  return /[\p{L}\p{N}_]/u.test(text);
}

function quoteFtsText(text, prefix = false) {
  const value = String(text).trim();
  if (!hasFtsToken(value)) return '';
  return `"${value.replaceAll('"', '""')}"${prefix ? '*' : ''}`;
}

function sanitizeFtsTerm(term) {
  const prefix = term.endsWith('*');
  const base = prefix ? term.replace(/\*+$/, '') : term;
  return quoteFtsText(base, prefix);
}

function sanitizeFtsPhrase(phrase, prefix = false) {
  return quoteFtsText(phrase, prefix);
}

export function queryParts(query) {
  const parts = [];
  let index = 0;
  while (index < query.length) {
    while (index < query.length && /\s/u.test(query[index])) index += 1;
    if (index >= query.length) break;
    let negative = query[index] === '-' && index + 1 < query.length && !/\s/u.test(query[index + 1]);
    if (negative) index += 1;
    let sanitized;
    if (query[index] === '"') {
      index += 1;
      const start = index;
      while (index < query.length && query[index] !== '"') index += 1;
      const content = query.slice(start, index);
      if (index < query.length) index += 1;
      const prefix = query[index] === '*';
      if (prefix) index += 1;
      sanitized = sanitizeFtsPhrase(content, prefix);
    } else {
      const start = index;
      while (index < query.length && !/\s/u.test(query[index])) index += 1;
      sanitized = sanitizeFtsTerm(query.slice(start, index));
    }
    if (sanitized) parts.push({ negative, sanitized });
  }
  return parts;
}

export function prepareSearchQuery(query) {
  const positives = [];
  const negatives = [];
  for (const { negative, sanitized } of queryParts(String(query || ''))) {
    (negative ? negatives : positives).push(sanitized);
  }
  if (positives.length) {
    return {
      match: positives.join(' ') + (negatives.length ? ` NOT ${negatives.join(' NOT ')}` : ''),
      exclusion: null,
    };
  }
  if (negatives.length) return { match: null, exclusion: negatives.join(' OR ') };
  return { match: '', exclusion: null };
}

export function extractSearchTerms(query) {
  const terms = [];
  const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|(?<!\S)([^\s]+)/gu;
  for (const match of String(query || '').matchAll(pattern)) {
    const rawTerm = match[1] || match[2] || '';
    if (rawTerm.startsWith('-')) continue;
    let term = rawTerm.replace(/^\+/u, '').replace(/\*$/u, '').trim();
    if (term && !terms.some((existing) => existing.toLocaleLowerCase() === term.toLocaleLowerCase())) {
      terms.push(term);
    }
  }
  return terms;
}

export function fallbackSnippet(message, query) {
  const terms = [];
  for (const match of String(query || '').matchAll(/"([^"]+)"|(?<!\S)([^\s]+)/gu)) {
    let term = match[1] || match[2] || '';
    if (term.startsWith('-') || /^(AND|OR|NOT)$/iu.test(term)) continue;
    const prefix = term.endsWith('*');
    term = term.replace(/\*+$/u, '');
    if (term) terms.push({ term, prefix });
  }
  terms.sort((a, b) => b.term.length - a.term.length);
  if (!terms.length) return String(message || '').slice(0, 160);
  const pattern = terms.map(({ term, prefix }) => `${escapeRegExp(term)}${prefix ? '\\w*' : ''}`).join('|');
  const highlighted = String(message || '').replace(new RegExp(pattern, 'giu'), (match) => `[match]${match}[/match]`);
  return highlighted.slice(0, 160) + (highlighted.length > 160 ? '…' : '');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
