import { chromium } from 'playwright';
import { zipSync } from 'fflate';
import { createServer } from 'node:http';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const root = join(process.cwd(), 'dist');
const totalMessages = 50_000;
const conversationCount = 3_000;
const partCount = 4;
const fixturePath = join(tmpdir(), `reddit-chat-synthetic-${randomUUID()}.zip`);
const header = 'message_id,created_at,updated_at,username,message,thread_parent_message_id,channel_url,subreddit,channel_name,conversation_type';

function csvEscape(value) {
  const text = String(value ?? '');
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function buildFixture() {
  const parts = Array.from({ length: partCount }, () => [header]);
  for (let index = 0; index < totalMessages; index += 1) {
    // The first 5,000 rows form a long conversation; the rest cover 2,999
    // additional conversations. All values are neutral synthetic data.
    const conversation = index < 5_000 ? 0 : 1 + ((index - 5_000) % (conversationCount - 1));
    const fields = [
      `synthetic-message-${index}`,
      `2025-01-${String((index % 28) + 1).padStart(2, '0')} ${(index % 24).toString().padStart(2, '0')}:${(index % 60).toString().padStart(2, '0')}:00 UTC`,
      '', `synthetic-user-${index % 17}`,
      `synthetic benchmark message ${index} conversation ${conversation} token-${index % 997} with neutral repeated content`,
      '', `https://example.invalid/synthetic/${conversation}`, `topic-${conversation % 10}`,
      `synthetic-room-${conversation}`, 'direct',
    ];
    parts[index % partCount].push(fields.map(csvEscape).join(','));
  }
  const members = Object.fromEntries(parts.map((lines, index) => [
    `chat_history${index ? `_${index}` : ''}.csv`, new TextEncoder().encode(`${lines.join('\n')}\n`),
  ]));
  return zipSync(members, { level: 6 });
}

async function startServer() {
  const server = createServer(async (request, response) => {
    const requestPath = new URL(request.url, 'http://127.0.0.1').pathname;
    const file = requestPath === '/' ? 'index.html' : requestPath.slice(1);
    try {
      const body = await readFile(join(root, file));
      let contentType = 'application/wasm';
      if (extname(file) === '.html') contentType = 'text/html';
      else if (extname(file) === '.js') contentType = 'application/javascript';
      response.writeHead(200, { 'Content-Type': contentType });
      response.end(body);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

async function benchmarkRun(browser, origin, kind) {
  const page = await browser.newPage();
  const started = await page.evaluate(() => performance.now());
  await page.goto(`${origin}/#/search`, { waitUntil: 'networkidle' });
  const wasmReady = await page.evaluate(() => performance.now());
  await page.setInputFiles('#archive-input', fixturePath);
  const rawRead = await page.evaluate(async () => {
    const input = document.querySelector('#archive-input');
    const readStarted = performance.now();
    const buffers = await Promise.all([...input.files].map((file) => file.arrayBuffer()));
    return {
      ms: performance.now() - readStarted,
      bytes: buffers.reduce((sum, buffer) => sum + buffer.byteLength, 0),
    };
  });
  const importStarted = await page.evaluate(() => performance.now());
  await page.locator('#import-archive').click();
  await page.locator('#import-status').filter({ hasText: 'Imported' }).waitFor({ timeout: 120_000 });
  const imported = await page.evaluate(() => ({
    at: performance.now(),
    status: document.querySelector('#import-status')?.textContent || '',
  }));
  await page.locator('#search-input').fill('benchmark');
  await page.locator('#search-form button[type="submit"]').click();
  await page.locator('.result-card').first().waitFor({ timeout: 30_000 });
  const ready = await page.evaluate(() => performance.now());
  const timings = Object.fromEntries([...imported.status.matchAll(/(read|parse|index) (\d+) ms/gu)].map((match) => [match[1], Number(match[2])]));
  const result = {
    kind,
    raw_read_ms: rawRead.ms,
    raw_bytes: rawRead.bytes,
    wasm_ready_ms: wasmReady - started,
    parse_ms: timings.parse ?? null,
    index_ms: timings.index ?? null,
    import_result_ms: imported.at - importStarted,
    page_to_import_result_ms: imported.at - started,
    ready_to_first_search_ms: ready - importStarted,
    search_after_import_ms: ready - imported.at,
  };
  await page.close();
  return result;
}

const archive = buildFixture();
await writeFile(fixturePath, archive);
const server = await startServer();
const origin = `http://127.0.0.1:${server.address().port}`;
try {
  const results = [];
  const coldRuns = Number(process.env.COLD_RUNS || 3);
  for (let index = 0; index < coldRuns; index += 1) {
    // A separate browser process makes cold numbers include module/WASM load,
    // while keeping the fixture and served production bundle identical.
    const coldBrowser = await chromium.launch({ headless: true });
    results.push(await benchmarkRun(coldBrowser, origin, 'cold'));
    await coldBrowser.close();
  }
  const warmBrowser = await chromium.launch({ headless: true });
  await benchmarkRun(warmBrowser, origin, 'warmup');
  results.push(await benchmarkRun(warmBrowser, origin, 'warm'));
  await warmBrowser.close();
  console.log(JSON.stringify({
    fixture: { messages: totalMessages, conversations: conversationCount, archive_bytes: archive.byteLength },
    results,
  }, null, 2));
} finally {
  await new Promise((resolve) => server.close(resolve));
  await unlink(fixturePath).catch(() => {});
}
