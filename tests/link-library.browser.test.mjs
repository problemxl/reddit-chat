import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const run = promisify(execFile);
const ROOT = join(process.cwd(), 'dist');
const GOOD_MEDIA_URL = 'https://matrix.redditspace.com/_matrix/media/v3/download/reddit.com/synthetic-library-image';
const HEADER = 'message_id,created_at,updated_at,username,message,thread_parent_message_id,channel_url,subreddit,channel_name,conversation_type';
const csvValue = (value) => {
  const text = String(value ?? '');
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const csvRow = ({ id, message, username = 'synthetic-alice', timestamp = '2025-01-02 03:04:05 UTC' }) => [
  id, timestamp, '', username, message, '', 'https://example.invalid/synthetic/room', 'synthetic', 'Synthetic room', 'direct',
].map(csvValue).join(',');
const browserAvailable = existsSync(chromium.executablePath());

async function startServer() {
  const server = createServer(async (request, response) => {
    const requestPath = new URL(request.url, 'http://127.0.0.1').pathname;
    const file = requestPath === '/' ? 'index.html' : requestPath.slice(1);
    try {
      const body = await readFile(join(ROOT, file));
      let contentType = 'application/octet-stream';
      if (extname(file) === '.html') contentType = 'text/html';
      if (extname(file) === '.css') contentType = 'text/css';
      if (extname(file) === '.js') contentType = 'application/javascript';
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

test('static Links & Media tab indexes lazily, jumps to a source, consents to media, and clears safely', {
  skip: !browserAvailable,
}, async () => {
  await run('node', ['scripts/build-static.mjs']);
  const server = await startServer();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const mediaRequests = [];
  await page.route('https://matrix.redditspace.com/**', async (route) => {
    mediaRequests.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
    });
  });
  const rows = [
    { id: 'library-message-1', message: `<script>synthetic-xss</script> Read https://example.invalid/one?q=keep#fragment and ${GOOD_MEDIA_URL}.` },
    { id: 'library-message-2', message: `Repeat https://example.invalid/one?q=keep#fragment and https://other.invalid/two.`, username: 'synthetic-bob', timestamp: '2025-01-03 03:04:05 UTC' },
  ];
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/#/search`, { waitUntil: 'networkidle' });
    assert.equal(await page.locator('#link-library-panel').isVisible(), false);
    await page.setInputFiles('#archive-input', {
      name: 'chat_history.csv', mimeType: 'text/csv', buffer: Buffer.from(`${HEADER}\n${rows.map(csvRow).join('\n')}\n`),
    });
    await page.locator('#import-archive').click();
    await page.locator('#import-status').filter({ hasText: 'Imported' }).waitFor({ timeout: 30000 });
    assert.equal(await page.locator('#link-library-count').textContent(), '0 unique URLs · 0 occurrences');
    assert.equal(mediaRequests.length, 0);

    await page.locator('#open-link-library').click();
    await page.locator('#link-library-count').filter({ hasText: '3 unique URLs · 4 occurrences' }).waitFor();
    assert.equal(await page.locator('#link-library-panel').isVisible(), true);
    assert.equal(await page.locator('#link-library-list script').count(), 0);
    assert.doesNotMatch(await page.locator('#link-library-list').textContent(), /synthetic-xss/);
    assert.equal(mediaRequests.length, 0, 'media must not load while opening the library');

    const media = page.locator('.link-library-card').filter({ hasText: GOOD_MEDIA_URL });
    const mediaRequest = page.waitForRequest(GOOD_MEDIA_URL);
    await media.getByRole('button', { name: 'Load image from Reddit' }).click();
    assert.equal((await mediaRequest).url(), GOOD_MEDIA_URL);
    await page.waitForTimeout(20);
    assert.deepEqual(mediaRequests, [GOOD_MEDIA_URL]);

    await page.locator('.link-library-source').filter({ hasText: 'synthetic-alice' }).first().getByRole('button', { name: 'Open message' }).click();
    await page.locator('#conversation-view').waitFor({ state: 'visible' });
    await page.locator('#conversation-messages .message-row').first().waitFor();
    assert.match(page.url(), /focus=library-message-1/u);
    assert.equal(await page.locator('.message-body script').count(), 0);

    await page.locator('#open-link-library').click();
    await page.locator('#link-library-panel').waitFor({ state: 'visible' });
    await page.locator('#clear-archive').click();
    await page.locator('#import-status').filter({ hasText: 'Archive cleared' }).waitFor();
    await page.locator('#open-link-library').click();
    assert.equal(await page.locator('#link-library-count').textContent(), '0 unique URLs · 0 occurrences');
    assert.equal(await page.locator('.link-library-card').count(), 0);

    await page.setInputFiles('#archive-input', {
      name: 'chat_history.csv', mimeType: 'text/csv',
      buffer: Buffer.from(`${HEADER}\n${csvRow({ id: 'replacement-message', message: 'Replacement https://replacement.invalid/new', username: 'synthetic-replacement' })}\n`),
    });
    await page.locator('#import-archive').click();
    await page.locator('#import-status').filter({ hasText: 'Imported' }).waitFor({ timeout: 30000 });
    await page.locator('#open-link-library').click();
    await page.locator('#link-library-count').filter({ hasText: '1 unique URL · 1 occurrence' }).waitFor();
    assert.equal(await page.locator('.link-library-url').textContent(), 'https://replacement.invalid/new');
  } finally {
    await browser.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
