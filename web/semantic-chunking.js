// Pure model-input chunking. The tokenizer is injected so this logic can be
// regression-tested without downloading a model or depending on browser APIs.

function tokenBudget(value, countTokens) {
  const count = Number(countTokens(value));
  return Number.isFinite(count) && count >= 0 ? count : Number.POSITIVE_INFINITY;
}

function sourceSegments(source) {
  const segments = [];
  const matcher = /\S+\s*/gu;
  let cursor = 0;
  for (const match of source.matchAll(matcher)) {
    const start = match.index ?? cursor;
    if (start > cursor) segments.push(source.slice(cursor, start));
    segments.push(match[0]);
    cursor = start + match[0].length;
  }
  if (cursor < source.length) segments.push(source.slice(cursor));
  return segments.length ? segments : [source];
}

function splitOversizedPart(part, countTokens, maxTokens) {
  if (tokenBudget(part, countTokens) <= maxTokens || part.length <= 1) return [part];

  // Find the largest safe prefix. Token counts are monotonic for the model
  // tokenizers used here, and binary search avoids relying on a character-size
  // approximation for scripts whose tokenization is not one character wide.
  let low = 1;
  let high = part.length;
  let safeLength = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (tokenBudget(part.slice(0, middle), countTokens) <= maxTokens) {
      safeLength = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  // A tokenizer that cannot encode even one character within the requested
  // budget cannot be made safe by splitting; retaining that character avoids
  // an infinite recursion and is preferable to dropping source text.
  if (!safeLength) return [part.slice(0, 1), ...splitOversizedPart(part.slice(1), countTokens, maxTokens)];
  return [part.slice(0, safeLength), ...splitOversizedPart(part.slice(safeLength), countTokens, maxTokens)];
}

export function splitTokenSafe(text, countTokens, maxTokens) {
  const source = String(text ?? '');
  const budget = Math.max(1, Number(maxTokens) || 1);
  if (tokenBudget(source, countTokens) <= budget) return [source];

  const parts = [];
  let current = '';
  for (const segment of sourceSegments(source)) {
    const candidate = current + segment;
    if (current && tokenBudget(candidate, countTokens) > budget) {
      parts.push(current);
      current = segment;
    } else {
      current = candidate;
    }
  }
  if (current) parts.push(current);
  return parts.flatMap((part) => splitOversizedPart(part, countTokens, budget));
}

export function prepareModelChunks(rawChunks, countTokens, maxTokens) {
  const prepared = [];
  const budget = Math.max(1, Number(maxTokens) || 1);
  for (const rawChunk of rawChunks || []) {
    let active = null;
    let hasMessage = false;
    const flush = () => {
      if (active) prepared.push(active);
      active = null;
    };
    const parts = rawChunk.parts || (rawChunk.messages || []).map((message) => ({
      message,
      text: String(message.message || ''),
    }));
    for (const part of parts) {
      const message = part.message;
      const rendered = `${message.username || 'Unknown sender'}: ${part.text || ''}`;
      // Keep the inter-message newline in the source stream even when it is
      // the reason a new model chunk has to start.
      const source = hasMessage ? `\n${rendered}` : rendered;
      for (const piece of splitTokenSafe(source, countTokens, budget)) {
        const candidate = active ? active.text + piece : piece;
        if (active && tokenBudget(candidate, countTokens) > budget) flush();
        if (!active) {
          active = {
            chunk_id: `${rawChunk.chunk_id}:${prepared.length}`,
            conversation_id: rawChunk.conversation_id,
            message_ids: [],
            messages: [],
            text: '',
          };
        }
        active.text += piece;
        if (!active.message_ids.includes(message.message_id)) {
          active.message_ids.push(message.message_id);
          active.messages.push(message);
        }
      }
      hasMessage = true;
    }
    flush();
  }
  return prepared;
}
