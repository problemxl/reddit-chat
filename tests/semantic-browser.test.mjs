import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright';

const ROOT = join(process.cwd(), 'dist');
const HEADER = 'message_id,created_at,updated_at,username,message,thread_parent_message_id,channel_url,subreddit,channel_name,conversation_type';
const browserAvailable = existsSync(chromium.executablePath());
const csv = (id, text) => [
  id, '2025-01-02 03:04:05 UTC', '', 'synthetic-account', text, '',
  'https://example.invalid/semantic/room', 'synthetic', 'semantic room', 'direct',
].join(',');

async function startServer() {
  const server = createServer(async (request, response) => {
    const requestPath = new URL(request.url, 'http://127.0.0.1').pathname;
    const file = requestPath === '/' ? 'index.html' : requestPath.slice(1);
    try {
      const body = await readFile(join(ROOT, file));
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
  return server;
}

async function makePage(browser, { delayed = false, backendSetupFailure = false, backendUnavailable = false } = {}) {
  const page = await browser.newPage();
  await page.addInitScript(({ delayed: isDelayed, backendSetupFailure: setupFailure, backendUnavailable: unavailable }) => {
    const NativeWorker = window.Worker;
    class MockSemanticWorker extends EventTarget {
      constructor() {
        super();
        this.delayed = isDelayed;
        this.backendSetupFailure = setupFailure;
        this.backendUnavailable = unavailable;
        this.indexRequestId = 0;
        this.loadMessages = [];
        this.cancelled = new Set();
        window.__semanticMock = this;
      }

      postMessage(message) {
        const reply = (payload, delay = 0) => window.setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: payload })), delay);
        if (message.type === 'cancel') {
          this.cancelled.add(message.id);
          return;
        }
        if (message.type === 'load') {
          this.loadRequestId = message.id;
          this.loadMessages.push(message);
          const data = this.backendUnavailable
            ? { cached: false, load_ms: 1, requested: message.backendMode, selected: 'wasm', fallback_reason: 'WebGPU is not available in this worker', smoke_ms: 2 }
            : this.backendSetupFailure
              ? { cached: false, load_ms: 1, requested: message.backendMode, selected: 'wasm', fallback_reason: 'WebGPU setup failed: synthetic adapter failure', smoke_ms: 2 }
              : { cached: false, load_ms: 1, requested: message.backendMode, selected: 'wasm', smoke_ms: 1 };
          reply({ id: message.id, ok: true, data }, this.delayed ? 80 : 0);
        } else if (message.type === 'index') {
          this.indexRequestId = message.id;
          const payload = { chunks: 1, messages: 1, index_ms: 1, timings: { embedding_ms: 1 }, counts: { embedding_batches: 1 } };
          reply({ id: message.id, ok: true, data: payload }, this.delayed ? 80 : 0);
        } else if (message.type === 'query') {
          reply({ id: message.id, ok: true, data: { results: [], match_count: 0 } });
        } else if (message.type === 'clear') {
          reply({ id: message.id, ok: true, data: { cleared: true } });
        }
      }
    }
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        if (String(url).includes('semantic-worker.js')) return new MockSemanticWorker();
        super(url, options);
      }
    };
  }, { delayed, backendSetupFailure, backendUnavailable });
  return page;
}

async function importOne(page) {
  await page.setInputFiles('#archive-input', {
    name: 'chat_history.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(`${HEADER}\n${csv('semantic-one', 'A local semantic fixture message.')}\n`),
  });
  await page.locator('#import-archive').click();
  await page.locator('#import-status').filter({ hasText: 'Imported' }).waitFor();
}

test('WebGPU absence reports the CPU fallback without hanging or retrying model setup', {
  skip: !browserAvailable,
}, async () => {
  const server = await startServer();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await makePage(browser, { backendUnavailable: true });
    await page.goto(`http://127.0.0.1:${server.address().port}/#/search`, { waitUntil: 'networkidle' });
    await importOne(page);
    await page.locator('#meaning-backend').selectOption('webgpu');
    await page.locator('#enable-meaning').click();
    await page.locator('#meaning-status').filter({ hasText: 'Meaning index ready' }).waitFor();
    assert.match(await page.locator('#meaning-backend-status').textContent(), /fallback/u);
    assert.equal(await page.evaluate(() => window.__semanticMock.loadMessages.length), 1);
    assert.equal(await page.locator('#search-mode option[value="meaning"]').evaluate((option) => option.disabled), false);

    const setupFailurePage = await makePage(browser, { backendSetupFailure: true });
    await setupFailurePage.goto(`http://127.0.0.1:${server.address().port}/#/search`, { waitUntil: 'networkidle' });
    await importOne(setupFailurePage);
    await setupFailurePage.locator('#meaning-backend').selectOption('webgpu');
    await setupFailurePage.locator('#enable-meaning').click();
    await setupFailurePage.locator('#meaning-status').filter({ hasText: 'Meaning index ready' }).waitFor();
    assert.match(await setupFailurePage.locator('#meaning-backend-status').textContent(), /fallback/u);
    assert.equal(await setupFailurePage.evaluate(() => window.__semanticMock.loadMessages.length), 1);
    await setupFailurePage.close();
  } finally {
    await browser.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('meaning UI requires consent, supports mode/clear, and ignores a stale canceled setup', {
  skip: !browserAvailable,
}, async () => {
  const server = await startServer();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await makePage(browser, { delayed: true });
    const modelRequests = [];
    page.on('request', (request) => {
      if (/huggingface\.co|\.hf\.co/u.test(request.url())) modelRequests.push(request.url());
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/#/search`, { waitUntil: 'networkidle' });
    assert.equal(modelRequests.length, 0, 'model hosts must not be contacted before consent');
    assert.equal(await page.locator('#search-mode option:disabled').count(), 2);
    await importOne(page);
    assert.equal(modelRequests.length, 0, 'import must not download the meaning model');

    await page.locator('#enable-meaning').click();
    await page.waitForTimeout(5);
    await page.locator('#cancel-meaning').click();
    assert.equal(await page.evaluate(() => window.__semanticMock.cancelled.has(window.__semanticMock.loadRequestId)), true);
    await page.locator('#meaning-status').filter({ hasText: 'canceled' }).waitFor();
    await page.waitForTimeout(140);
    assert.equal(await page.locator('#search-mode').inputValue(), 'keywords');
    assert.equal(await page.locator('#search-mode option[value="meaning"]').evaluate((option) => option.disabled), true);
    assert.equal(await page.locator('#search-mode option[value="both"]').evaluate((option) => option.disabled), true);
    await page.close();

    const readyPage = await makePage(browser);
    await readyPage.goto(`http://127.0.0.1:${server.address().port}/#/search`, { waitUntil: 'networkidle' });
    await importOne(readyPage);
    await readyPage.locator('#enable-meaning').click();
    await readyPage.locator('#meaning-status').filter({ hasText: 'Meaning index ready' }).waitFor();
    assert.equal(await readyPage.locator('#search-mode option[value="meaning"]').evaluate((option) => option.disabled), false);
    assert.equal(await readyPage.locator('#search-mode option[value="both"]').evaluate((option) => option.disabled), false);
    await readyPage.locator('#search-mode').selectOption('meaning');
    assert.equal(await readyPage.locator('#search-mode').inputValue(), 'meaning');
    await readyPage.locator('#clear-archive').click();
    await readyPage.locator('#import-status').filter({ hasText: 'Archive cleared' }).waitFor();
    assert.equal(await readyPage.locator('#search-mode').inputValue(), 'keywords');
    assert.equal(await readyPage.locator('#search-mode option[value="meaning"]').evaluate((option) => option.disabled), true);
    assert.equal(await readyPage.locator('#search-mode option[value="both"]').evaluate((option) => option.disabled), true);
    await readyPage.close();
  } finally {
    await browser.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
