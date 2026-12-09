// Optional real-model browser benchmark. It uses only neutral synthetic text and
// is intentionally separate from npm test so offline CI stays deterministic.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright';

const root = join(process.cwd(), 'dist');
const header = 'message_id,created_at,updated_at,username,message,thread_parent_message_id,channel_url,subreddit,channel_name,conversation_type';
const csv = (values) => values.map((value) => {
  const text = String(value ?? '');
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}).join(',');
const fixture = [
  ['synthetic-river', '2025-01-02 03:04:05 UTC', '', 'synthetic-account', 'A neutral passage describes a river bank, flowing water, and a stream.', '', 'https://example.invalid/semantic/room', 'synthetic', 'semantic room', 'direct'],
  ['synthetic-mountain', '2025-01-03 03:05:05 UTC', '', 'synthetic-account', 'A neutral passage describes a violin melody, orchestra performance, and musical rhythm.', '', 'https://example.invalid/semantic/music', 'synthetic', 'semantic music', 'direct'],
].map(csv).join('\n');

const server = createServer(async (request, response) => {
  const requestPath = new URL(request.url, 'http://127.0.0.1').pathname;
  const file = requestPath === '/' ? 'index.html' : requestPath.slice(1);
  try {
    const body = await readFile(join(root, file));
    const extension = extname(file);
    let contentType = 'application/javascript';
    if (extension === '.html') contentType = 'text/html';
    else if (extension === '.wasm') contentType = 'application/wasm';
    response.writeHead(200, { 'Content-Type': contentType });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
const modelRequests = [];
page.on('request', (request) => {
  if (/huggingface\.co|\.hf\.co/u.test(request.url())) modelRequests.push({ url: request.url(), body: request.postData() });
});
const timings = {};
const summarizeModelRequest = ({ url, body }) => {
  try {
    const parsed = new URL(url);
    return { url: `${parsed.origin}${parsed.pathname}`, method: 'GET', has_body: Boolean(body) };
  } catch {
    return { url: '[invalid model request URL]', method: 'GET', has_body: Boolean(body) };
  }
};
try {
  await page.goto(`http://127.0.0.1:${server.address().port}/#/search`, { waitUntil: 'networkidle' });
  if (modelRequests.length) throw new Error('Model files were requested before meaning search consent');
  await page.setInputFiles('#archive-input', { name: 'chat_history.csv', mimeType: 'text/csv', buffer: Buffer.from(`${header}\n${fixture}\n`) });
  const importStarted = performance.now();
  await page.locator('#import-archive').click();
  await page.locator('#import-status').filter({ hasText: 'Imported' }).waitFor();
  timings.import_ms = Math.round(performance.now() - importStarted);
  const meaningStarted = performance.now();
  await page.locator('#enable-meaning').click();
  await page.locator('#meaning-status').filter({ hasText: /ready|unavailable/u }).waitFor({ timeout: 180000 });
  timings.model_and_index_ms = Math.round(performance.now() - meaningStarted);
  const status = await page.locator('#meaning-status').textContent();
  if (!/Meaning index ready/u.test(status)) throw new Error(`Meaning model did not become ready: ${status}`);
  const queryStarted = performance.now();
  // This synonym has no lexical overlap with either fixture passage. The
  // assertion checks actual model ordering, not merely UI output.
  const query = 'waterway';
  await page.locator('#search-input').fill(query);
  await page.locator('#search-form button[type="submit"]').click();
  await page.waitForTimeout(500);
  await page.locator('.result-card').first().waitFor();
  timings.query_ms = Math.round(performance.now() - queryStarted);
  const resultIds = await page.locator('.result-card').evaluateAll((cards) => cards.map((card) => card.dataset.messageId));
  if (resultIds[0] !== 'synthetic-river') throw new Error(`Paraphrase retrieval assertion failed for ${query}: ${resultIds.join(', ')}`);
  const fixtureText = fixture;
  const modelRequestBodies = modelRequests.map(({ body }) => body || '').join('\n');
  if (modelRequestBodies.includes(fixtureText) || modelRequestBodies.includes(query)) {
    throw new Error('Archive or query text appeared in a model request body');
  }
  console.log(JSON.stringify({
    model: 'Xenova/all-MiniLM-L6-v2',
    revision: '751bff37182d3f1213fa05d7196b954e230abad9',
    dtype: 'q8',
    fixture: { messages: 2, conversations: 2, source: 'neutral synthetic in-memory CSV' },
    cache_state: 'fresh browser context; model cache state is reported only by request timing, not assumed',
    timings,
    retrieval_assertions: { query, first_message_id: resultIds[0], expected_message_id: 'synthetic-river' },
    status,
    model_requests: modelRequests.map(summarizeModelRequest),
  }, null, 2));
} finally {
  await browser.close();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
