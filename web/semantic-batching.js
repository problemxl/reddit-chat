import { normalizeVector } from './semantic-search.js';

/**
 * Convert the feature-extraction tensor into one normalized vector per input.
 * Transformers.js returns a single tensor for both scalar and array inputs;
 * keeping the row dimension explicit prevents a batch from being normalized as
 * one flattened vector.
 */
export function extractNormalizedRows(output, expectedRows = null, expectedDimensions = null) {
  const dims = Array.isArray(output?.dims) ? output.dims.map(Number) : [];
  let rows = 0;
  let dimensions = 0;
  if (dims.length === 2) {
    [rows, dimensions] = dims;
  } else if (dims.length === 1) {
    rows = 1;
    [dimensions] = dims;
  }
  if (!rows || !dimensions) throw new Error('Meaning model returned an invalid embedding shape');
  if (expectedRows !== null && rows !== Number(expectedRows)) {
    throw new Error(`Meaning model returned ${rows} rows for ${expectedRows} inputs`);
  }
  if (expectedDimensions !== null && dimensions !== Number(expectedDimensions)) {
    throw new Error(`Meaning model returned ${dimensions} dimensions; expected ${expectedDimensions}`);
  }

  let data = output?.data;
  if (!data && typeof output?.tolist === 'function') {
    const listed = output.tolist();
    data = dims.length === 2 ? listed.flat() : listed;
  }
  if (!data || Number(data.length) !== rows * dimensions) {
    throw new Error('Meaning model returned incomplete embedding data');
  }
  const vectors = [];
  for (let row = 0; row < rows; row += 1) {
    vectors.push(normalizeVector(Array.from(data.slice(row * dimensions, (row + 1) * dimensions))));
  }
  return vectors;
}

/**
 * Stable length buckets for dynamic-padding batches. Entries are sorted only
 * for inference; callers use the entry identity to restore original order.
 */
export function deduplicateTextEntries(chunks) {
  const entries = [];
  const byText = new Map();
  for (const [index, chunk] of (chunks || []).entries()) {
    const text = String(chunk?.text || '');
    let entry = byText.get(text);
    if (!entry) {
      entry = { index: entries.length, text, occurrences: 0, chunkIndexes: [] };
      byText.set(text, entry);
      entries.push(entry);
    }
    entry.occurrences += 1;
    entry.chunkIndexes.push(index);
  }
  return { entries, byText };
}

export function buildLengthBatches(entries, options = {}) {
  const maxBatchSize = Math.max(1, Number(options.maxBatchSize) || 8);
  const maxBatchTokens = Math.max(1, Number(options.maxBatchTokens) || 1024);
  const sorted = [...(entries || [])].sort((left, right) => (
    Number(left.tokenCount || 0) - Number(right.tokenCount || 0)
    || Number(left.index || 0) - Number(right.index || 0)
  ));
  const batches = [];
  let batch = [];
  let longest = 0;
  for (const entry of sorted) {
    const length = Math.max(1, Number(entry.tokenCount) || 1);
    const nextLongest = Math.max(longest, length);
    const wouldExceed = batch.length > 0 && (
      batch.length >= maxBatchSize || nextLongest * (batch.length + 1) > maxBatchTokens
    );
    if (wouldExceed) {
      batches.push(batch);
      batch = [];
      longest = 0;
    }
    batch.push(entry);
    longest = Math.max(longest, length);
  }
  if (batch.length) batches.push(batch);
  return batches;
}
