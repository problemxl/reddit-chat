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
const topics = [
  ['river', 'A synthetic passage describes a river channel, flowing water, a stream, and a waterway.'],
  ['music', 'A synthetic passage describes a violin melody, orchestra timing, musical rhythm, and a concert hall.'],
  ['garden', 'A synthetic passage describes garden soil, seedlings, seasonal planting, and a greenhouse.'],
  ['transit', 'A synthetic passage describes a rail platform, public transit route, station schedule, and a city bus.'],
  ['weather', 'A synthetic passage describes cloud cover, a cool front, rainfall, and a measured forecast.'],
  ['astronomy', 'A synthetic passage describes a telescope, night sky, distant planet, and orbital observation.'],
  ['cooking', 'A synthetic passage describes a recipe, simmering pot, kitchen timer, and prepared ingredients.'],
  ['software', 'A synthetic passage describes a software build, test result, source module, and versioned release.'],
  ['library', 'A synthetic passage describes a library shelf, catalog card, reading room, and reference index.'],
  ['harbor', 'A synthetic passage describes a harbor pier, cargo vessel, tide marker, and coastal map.'],
];
const messageCount = Number(process.env.SEMANTIC_BENCHMARK_MESSAGES) || 1200;
const conversationCount = Number(process.env.SEMANTIC_BENCHMARK_CONVERSATIONS) || 30;
const longEvery = 47;
const rows = [];
for (let index = 0; index < messageCount; index += 1) {
  const conversation = index % conversationCount;
  const [topic, passage] = topics[index % topics.length];
  let text = `${passage} Synthetic record ${index} in topic ${topic} uses distinct neutral wording for throughput measurement.`;
  if (index % longEvery === 0) text += ` Long synthetic body ${'context fragment '.repeat(95)} trailing marker ${index}.`;
  rows.push(csv([
    `semantic-${index}`, `2025-01-${String((index % 28) + 1).padStart(2, '0')} 03:${String(index % 60).padStart(2, '0')}:00 UTC`, '', `synthetic-user-${index % 11}`,
    text, '', `https://example.invalid/semantic/room-${conversation}`, 'synthetic', `synthetic room ${conversation}`, 'direct',
  ]));
}
const fixture = `${header}\n${rows.join('\n')}\n`;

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
const started = performance.now();
try {
  await page.goto(`http://127.0.0.1:${server.address().port}/#/search`, { waitUntil: 'networkidle' });
  const webgpuProbe = await page.evaluate(async () => {
    if (!navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function') {
      return { available: false, reason: 'navigator.gpu is unavailable in this real browser' };
    }
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) return { available: false, reason: 'navigator.gpu returned no adapter' };
      const info = adapter.info || {};
      const description = String(info.description || '');
      const identity = `${info.vendor || ''} ${info.architecture || ''} ${info.device || ''} ${description}`;
      const software = adapter.isFallbackAdapter === true || /swiftshader|software|fallback/iu.test(identity);
      return {
        available: true,
        adapter: { vendor: String(info.vendor || ''), architecture: String(info.architecture || ''), device: String(info.device || ''), description },
        features: [...adapter.features].sort(),
        hardwareClaim: software ? 'fallback/software adapter; hardware speed not claimed' : 'hardware identity not verified; speed not claimed',
      };
    } catch (error) {
      return { available: false, reason: `navigator.gpu adapter probe failed: ${error?.message || error}` };
    }
  });
  if (modelRequests.length) throw new Error('Model files were requested before meaning search consent');
  timings.webgpu_probe = webgpuProbe;
  await page.setInputFiles('#archive-input', { name: 'chat_history.csv', mimeType: 'text/csv', buffer: Buffer.from(fixture) });
  const importStarted = performance.now();
  await page.locator('#import-archive').click();
  await page.locator('#import-status').filter({ hasText: 'Imported' }).waitFor();
  timings.import_ms = Math.round(performance.now() - importStarted);
  const meaningStarted = performance.now();
  if (process.env.SEMANTIC_BATCH_TUNING === '1') await page.locator('#meaning-backend').selectOption('wasm');
  await page.locator('#enable-meaning').click();
  await page.locator('#meaning-status').filter({ hasText: /ready|unavailable/u }).waitFor({ timeout: 180000 });
  timings.model_and_index_ms = Math.round(performance.now() - meaningStarted);
  const status = await page.locator('#meaning-status').textContent();
  if (!/Meaning index ready/u.test(status)) throw new Error(`Meaning model did not become ready: ${status}`);
  const workerIndexStats = await page.evaluate(() => window.__semanticBenchmark || null);

  const queries = ['waterway', 'musical performance', 'planting soil', 'waterway'];
  const queryTimings = [];
  const firstMessageIds = [];
  for (const query of queries) {
    const queryStarted = performance.now();
    await page.locator('#search-input').fill(query);
    await page.locator('#search-form button[type="submit"]').click();
    await page.locator('.result-card').first().waitFor({ timeout: 30000 });
    queryTimings.push(Math.round(performance.now() - queryStarted));
    firstMessageIds.push(await page.locator('.result-card').first().getAttribute('data-message-id'));
  }
  timings.query_first_ms = queryTimings[0];
  timings.query_steady_median_ms = [...queryTimings.slice(1)].sort((left, right) => left - right)[1];
  timings.query_runs_ms = queryTimings;
  const workerQueryStats = await page.evaluate(() => window.__semanticBenchmark?.last_query || null);
  const warmStarted = performance.now();
  const warmStats = await page.evaluate(async () => {
    const modelStarted = performance.now();
    const model = await window.__semanticLoad(undefined, 'wasm');
    const snapshotStarted = performance.now();
    const snapshot = await window.__semanticSnapshot();
    const snapshotMs = Math.round(performance.now() - snapshotStarted);
    const index = await window.__semanticIndex(snapshot);
    return { model: { ...model, wall_ms: Math.round(performance.now() - modelStarted) }, snapshot_ms: snapshotMs, index };
  });
  timings.warm_rebuild_wall_ms = Math.round(performance.now() - warmStarted);
  let batchTuning = null;
  if (process.env.SEMANTIC_BATCH_TUNING === '1') {
    batchTuning = await page.evaluate(async (batchSizes) => {
      const snapshot = await window.__semanticSnapshot();
      const results = {};
      for (const batchSize of batchSizes) {
        const started = performance.now();
        const index = await window.__semanticIndex(snapshot, null, { batchSize });
        results[batchSize] = {
          wall_ms: Math.round(performance.now() - started),
          index,
        };
      }
      return results;
    }, [1, 4, 8, 16]);
  }
  const modelRequestBodies = modelRequests.map(({ body }) => body || '').join('\n');
  if (modelRequestBodies.includes(fixture) || queries.some((query) => modelRequestBodies.includes(query))) {
    throw new Error('Archive or query text appeared in a model request body');
  }
  console.log(JSON.stringify({
    model: 'Xenova/all-MiniLM-L6-v2', revision: '751bff37182d3f1213fa05d7196b954e230abad9', dtype: workerIndexStats?.model?.dtype || 'unknown', backend: workerIndexStats?.model?.selected || 'unknown', requested_backend: workerIndexStats?.model?.requested || 'unknown', wasm_threads: 1,
    fixture: { messages: messageCount, conversations: conversationCount, long_messages: Math.ceil(messageCount / longEvery), source: 'neutral synthetic CSV' },
    cache_state: 'fresh browser context; browser cache state is inferred only from captured model requests',
    timings: { ...timings, total_ms: Math.round(performance.now() - started), worker: { cold: workerIndexStats, last_query: workerQueryStats, warm: warmStats }, cpu_batch_tuning: batchTuning },
    retrieval_assertions: { queries, first_message_ids: firstMessageIds },
    model_requests: modelRequests.map(({ url, body }) => ({ url: `${new URL(url).origin}${new URL(url).pathname}`, method: 'GET', has_body: Boolean(body) })),
  }, null, 2));
} finally {
  await browser.close();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
