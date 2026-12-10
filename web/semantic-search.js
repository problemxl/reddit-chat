// Pure semantic-search data operations. No model/runtime or browser APIs live here so
// chunking, filtering, cosine ranking, and hybrid fusion stay deterministic and testable.

const SEMANTIC_MODEL_COMMON = Object.freeze({
  id: 'Xenova/all-MiniLM-L6-v2',
  revision: '751bff37182d3f1213fa05d7196b954e230abad9',
  dimensions: 384,
  maxInputTokens: 256,
  license: 'Apache-2.0',
});

// The q8 asset is the default and remains the only model downloaded by the
// normal WASM/auto path. The fp16 asset is deliberately separate: selecting
// explicit WebGPU is the user's consent to its additional download.
export const SEMANTIC_MODEL = Object.freeze({
  ...SEMANTIC_MODEL_COMMON,
  dtype: 'q8',
  device: 'wasm',
  maxWeightBytes: 22972370,
});

export const SEMANTIC_GPU_Q8_MODEL = Object.freeze({
  ...SEMANTIC_MODEL_COMMON,
  dtype: 'q8',
  device: 'webgpu',
  maxWeightBytes: 22972370,
});

export const SEMANTIC_GPU_MODEL = Object.freeze({
  ...SEMANTIC_MODEL_COMMON,
  dtype: 'fp16',
  device: 'webgpu',
  maxWeightBytes: 45297825,
});

export const DEFAULT_CHUNK_OPTIONS = Object.freeze({
  maxChars: 1200,
  maxMessages: 4,
  maxGapSeconds: 15 * 60,
});

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function messageTime(message) {
  return finiteNumber(message.created_ts, Number.NaN);
}

function splitLongMessage(message, maxChars) {
  const text = String(message.message ?? '');
  if (!text) return [''];
  const parts = [];
  for (let start = 0; start < text.length; start += maxChars) {
    let end = Math.min(text.length, start + maxChars);
    if (end < text.length) {
      const boundary = text.lastIndexOf(' ', end);
      if (boundary > start + Math.floor(maxChars * 0.6)) end = boundary;
    }
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

function sameConversation(left, right) {
  return String(left.conversation_id) === String(right.conversation_id);
}

function chunkText(messages) {
  return messages.map(({ message, text }) => {
    const sender = String(message.username || 'Unknown sender');
    return `${sender}: ${text}`;
  }).join('\n');
}

/**
 * Make bounded context windows without crossing conversations or large time gaps.
 * A long message becomes multiple chunks; no source text is discarded.
 */
export function chunkMessages(messages, options = {}) {
  const config = { ...DEFAULT_CHUNK_OPTIONS, ...options };
  const maxChars = Math.max(64, Number(config.maxChars) || DEFAULT_CHUNK_OPTIONS.maxChars);
  const maxMessages = Math.max(1, Number(config.maxMessages) || DEFAULT_CHUNK_OPTIONS.maxMessages);
  const maxGapSeconds = Math.max(0, Number(config.maxGapSeconds) || DEFAULT_CHUNK_OPTIONS.maxGapSeconds);
  const chunks = [];
  let current = [];
  let currentChars = 0;
  let previousMessage = null;

  const flush = () => {
    if (!current.length) return;
    const sourceMessages = current.map((item) => item.message);
    chunks.push({
      chunk_id: `${sourceMessages[0].conversation_id}:${chunks.length}`,
      conversation_id: sourceMessages[0].conversation_id,
      message_ids: sourceMessages.map((message) => message.message_id),
      messages: sourceMessages,
      parts: current.map(({ message, text }) => ({ message, text })),
      text: chunkText(current),
    });
    current = [];
    currentChars = 0;
  };

  for (const original of messages || []) {
    const message = { ...original, message: String(original.message ?? '') };
    const fragments = splitLongMessage(message, maxChars);
    for (const [fragmentIndex, text] of fragments.entries()) {
      const renderedLength = String(message.username || 'Unknown sender').length + text.length + 2;
      const gap = previousMessage && Number.isFinite(messageTime(previousMessage)) && Number.isFinite(messageTime(message))
        ? Math.abs(messageTime(message) - messageTime(previousMessage))
        : 0;
      const mustFlush = current.length > 0 && (
        !sameConversation(previousMessage, message)
        || gap > maxGapSeconds
        || current.length >= maxMessages
        || currentChars + renderedLength + 1 > maxChars
      );
      if (mustFlush) flush();
      current.push({ message, text });
      currentChars += renderedLength + (current.length > 1 ? 1 : 0);
      previousMessage = message;
      // A long message's subsequent fragments must not be joined to the next
      // message as if they were adjacent independent messages.
      if (fragmentIndex < fragments.length - 1) flush();
    }
  }
  flush();
  return chunks;
}

export function normalizeVector(vector) {
  const source = vector || [];
  const output = new Float32Array(source.length);
  let sum = 0;
  for (let index = 0; index < source.length; index += 1) sum += Number(source[index] || 0) ** 2;
  const magnitude = Math.sqrt(sum);
  if (!magnitude) return output;
  for (let index = 0; index < source.length; index += 1) output[index] = Number(source[index] || 0) / magnitude;
  return output;
}

export function cosineScore(left, right) {
  if (!left?.length || !right?.length || left.length !== right.length) return 0;
  let score = 0;
  for (let index = 0; index < left.length; index += 1) score += Number(left[index] || 0) * Number(right[index] || 0);
  return Number.isFinite(score) ? score : 0;
}

function dateBoundary(value, end = false) {
  if (!value) return null;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed)) return null;
  return Math.floor(parsed / 1000) + (end ? 86400 : 0);
}

export function messageMatchesFilters(message, filters = {}) {
  if (filters.conversation && String(message.conversation_id) !== String(filters.conversation)) return false;
  if (filters.username && String(message.username) !== String(filters.username)) return false;
  const timestamp = messageTime(message);
  const from = dateBoundary(filters.from);
  const to = dateBoundary(filters.to, true);
  if (from !== null && (!Number.isFinite(timestamp) || timestamp < from)) return false;
  if (to !== null && (!Number.isFinite(timestamp) || timestamp >= to)) return false;
  return true;
}

function resultForMessage(chunk, message, score) {
  return {
    message_id: message.message_id,
    conversation_id: message.conversation_id,
    username: message.username,
    message: message.message,
    created_at: message.created_at,
    created_ts: message.created_ts,
    subreddit: message.subreddit,
    snippet: message.message,
    matching_passage: chunk.text,
    semantic_score: score,
    chunk_id: chunk.chunk_id,
  };
}

/** Rank vector chunks and return one deterministic result per filtered message. */
export function rankSemanticResults(chunks, vectors, queryVector, filters = {}, options = {}) {
  const scored = [];
  for (let index = 0; index < Math.min(chunks.length, vectors.length); index += 1) {
    const score = cosineScore(queryVector, vectors[index]);
    const chunk = chunks[index];
    for (const message of chunk.messages || []) {
      if (messageMatchesFilters(message, filters)) scored.push(resultForMessage(chunk, message, score));
    }
  }
  const bestByMessage = new Map();
  for (const result of scored) {
    const previous = bestByMessage.get(String(result.message_id));
    if (!previous || result.semantic_score > previous.semantic_score) bestByMessage.set(String(result.message_id), result);
  }
  const results = [...bestByMessage.values()].sort((left, right) => (
    right.semantic_score - left.semantic_score
    || finiteNumber(right.created_ts) - finiteNumber(left.created_ts)
    || String(left.message_id).localeCompare(String(right.message_id))
  ));
  const limit = Math.max(1, Number(options.limit) || 50);
  const offset = Math.max(0, Number(options.offset) || 0);
  return { results: results.slice(offset, offset + limit), match_count: results.length };
}

/** Reciprocal rank fusion avoids adding incomparable FTS and cosine scores. */
export function reciprocalRankFusion(keywordResults, semanticResults, options = {}) {
  const k = Math.max(1, Number(options.k) || 60);
  const limit = Math.max(1, Number(options.limit) || 50);
  const offset = Math.max(0, Number(options.offset) || 0);
  const byMessage = new Map();
  const add = (items, source) => {
    (items || []).forEach((item, index) => {
      const id = String(item.message_id);
      const current = byMessage.get(id) || { ...item, hybrid_sources: [] };
      current.hybrid_score = (current.hybrid_score || 0) + 1 / (k + index + 1);
      if (!current.hybrid_sources.includes(source)) current.hybrid_sources.push(source);
      if (source === 'semantic' || !current.message) Object.assign(current, item);
      byMessage.set(id, current);
    });
  };
  add(keywordResults, 'keyword');
  add(semanticResults, 'semantic');
  const all = [...byMessage.values()].sort((left, right) => (
    right.hybrid_score - left.hybrid_score
    || finiteNumber(right.created_ts) - finiteNumber(left.created_ts)
    || String(left.message_id).localeCompare(String(right.message_id))
  ));
  return {
    results: all.slice(offset, offset + limit),
    match_count: all.length,
  };
}
