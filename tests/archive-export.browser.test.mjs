import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright';

const WEB_ROOT = join(process.cwd(), 'web');
const browserAvailable = existsSync(chromium.executablePath());
const messages = Array.from({ length: 501 }, (_, index) => ({
  message_id: `m-${String(index).padStart(4, '0')}`,
  username: index % 2 ? 'alice' : 'bob',
  message: `synthetic export message ${index}`,
  created_at: `2025-01-01 00:00:00 UTC`,
  created_ts: 1000,
}));

function sendJson(response, data) {
  const body = JSON.stringify({ ok: true, data });
  response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(body);
}

async function startFixtureServer() {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = url.pathname;
    if (['/app.js', '/archive-export.js', '/media-previews.js', '/style.css'].includes(path)) {
      const file = await readFile(join(WEB_ROOT, path.slice(1)));
      const contentType = extname(path) === '.css' ? 'text/css' : 'application/javascript';
      response.writeHead(200, { 'Content-Type': `${contentType}; charset=utf-8` });
      response.end(file);
      return;
    }
    if (path === '/') {
      const file = await readFile(join(WEB_ROOT, 'index.html'));
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(file);
      return;
    }
    if (path === '/api/stats') return sendJson(response, { messages: messages.length, conversations: 1, participants: 2 });
    if (path === '/api/conversations') return sendJson(response, [{
      conversation_id: 1,
      channel_name: 'Synthetic export room',
      conversation_type: 'direct',
      message_count: messages.length,
      participants: ['alice', 'bob'],
    }]);
    if (path === '/api/search') return sendJson(response, { results: [], match_count: 0, query_time_ms: 0 });
    if (path === '/api/conversations/1/messages') {
      const offset = Number(url.searchParams.get('offset') || 0);
      const limit = Number(url.searchParams.get('limit') || 100);
      // Initial conversation loading and export both use newest-first offset
      // slices, returned ascending like the Python and browser APIs.
      const newestFirst = messages.slice().reverse();
      return sendJson(response, {
        conversation_id: 1,
        message_count: messages.length,
        messages: newestFirst.slice(offset, offset + limit).reverse(),
      });
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function readDownload(download) {
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

test('captures a user-triggered full conversation CSV download', { skip: !browserAvailable }, async () => {
  const fixture = await startFixtureServer();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  try {
    await page.goto(`${fixture.origin}/#/conversation/1`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Download conversation/ }).waitFor();
    await page.locator('#conversation-export-format').selectOption('csv');
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: /Download conversation/ }).click();
    const download = await downloadPromise;
    const content = await readDownload(download);
    const lines = content.trimEnd().split('\n');
    assert.equal(lines.length, messages.length + 1);
    assert.match(lines[1], /m-0000/);
    assert.match(lines.at(-1), /m-0500/);
    assert.equal(await page.locator('img').count(), 0);
  } finally {
    await browser.close();
    await new Promise((resolve, reject) => fixture.server.close((error) => error ? reject(error) : resolve()));
  }
});
