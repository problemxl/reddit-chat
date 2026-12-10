import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright';

const ROOT = join(process.cwd(), 'dist');
const browserAvailable = existsSync(chromium.executablePath());
const csvValue = (value) => {
  const text = String(value ?? '');
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const csvFile = (name, headers, rows) => ({
  name,
  mimeType: 'text/csv',
  buffer: Buffer.from(`${headers.join(',')}\n${rows.map((row) => row.map(csvValue).join(',')).join('\n')}\n`),
});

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
      if (extname(file) === '.wasm') contentType = 'application/wasm';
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

test('Reddit data explorer imports all categories locally without changing chat search or fetching external data', {
  skip: !browserAvailable,
}, async () => {
  const server = await startServer();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const networkRequests = [];
  page.on('request', (request) => networkRequests.push(request.url()));
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/#/search`, { waitUntil: 'networkidle' });
    assert.equal(await page.locator('#reddit-data-panel').isVisible(), false);

    await page.locator('#open-reddit-data').click();
    await page.locator('#reddit-data-panel').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#search-view').isVisible(), false);
    assert.equal(await page.locator('#reddit-data-list .reddit-data-card').count(), 0);

    await page.setInputFiles('#reddit-data-input', [
      csvFile('posts.csv', ['id', 'permalink', 'date', 'ip', 'subreddit', 'gildings', 'title', 'url', 'body'], [
        ['post-1', 'https://example.invalid/post-1', '2025-01-02', '203.0.113.1', 'synthetic', '', '<script>title-xss</script>', 'javascript:alert(1)', '<img src=x> post body'],
      ]),
      csvFile('comments.csv', ['id', 'permalink', 'date', 'ip', 'subreddit', 'body'], [
        ['comment-1', 'https://example.invalid/comment-1', '2025-01-03', '203.0.113.2', 'synthetic', 'comment body'],
      ]),
      csvFile('saved_posts.csv', ['id', 'permalink', 'date', 'body', 'ip'], [
        ['saved-post-1', 'https://example.invalid/saved-post-1', '2025-01-04', 'must not be retained', '203.0.113.3'],
      ]),
      csvFile('saved_comments.csv', ['id', 'permalink', 'date', 'body', 'ip'], [
        ['saved-comment-1', 'https://example.invalid/saved-comment-1', '2025-01-05', 'must not be retained', '203.0.113.4'],
      ]),
      csvFile('messages_archive.csv', ['id', 'permalink', 'thread_id', 'date', 'ip', 'from', 'to', 'subject', 'body'], [
        ['pm-1', '', 'thread-1', '2025-01-06', '203.0.113.5', 'synthetic-alice', 'synthetic-bob', 'private subject', 'private body'],
      ]),
      csvFile('preferences.csv', ['ip', 'email'], [['203.0.113.9', 'private@example.invalid']]),
    ]);
    await page.locator('#reddit-data-import').click();
    await page.locator('#reddit-data-status').filter({ hasText: 'Indexed 5 Reddit records' }).waitFor({ timeout: 30000 });

    assert.equal(await page.locator('#reddit-data-tab-count').count(), 0);
    const tabText = await page.locator('.reddit-data-tab').allTextContents();
    assert.ok(tabText.some((text) => text.includes('Posts') && text.includes('1')));
    assert.ok(tabText.some((text) => text.includes('Private messages') && text.includes('1')));
    assert.equal(await page.locator('#reddit-data-list script').count(), 0);
    assert.equal(await page.locator('#reddit-data-list img').count(), 0);
    assert.match(await page.locator('#reddit-data-list').textContent(), /<script>title-xss<\/script>/);
    assert.doesNotMatch(await page.locator('#reddit-data-list').textContent(), /203\.0\.113/);
    assert.doesNotMatch(await page.locator('#reddit-data-list').textContent(), /must not be retained/);
    assert.equal(networkRequests.some((url) => /reddit\.com|example\.invalid|api\/upload/iu.test(url)), false);

    await page.locator('.reddit-data-tab').filter({ hasText: 'Private messages' }).click();
    await page.locator('#reddit-data-search').fill('private subject');
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.reddit-data-card').count(), 1);
    assert.match(await page.locator('.reddit-data-list').textContent(), /synthetic-alice/);
    assert.match(await page.locator('.reddit-data-list').textContent(), /synthetic-bob/);

    await page.locator('#reddit-data-search').fill('');
    await page.locator('.reddit-data-tab').filter({ hasText: 'Saved posts' }).click();
    await page.locator('#reddit-data-list').filter({ hasText: 'Only the saved link is retained' }).waitFor();
    assert.match(await page.locator('.reddit-data-list').textContent(), /Only the saved link is retained/);
    assert.doesNotMatch(await page.locator('.reddit-data-list').textContent(), /must not be retained/);

    await page.locator('#close-reddit-data').click();
    assert.equal(await page.locator('#reddit-data-panel').isVisible(), false);
    await page.locator('#open-reddit-data').click();
    await page.getByRole('button', { name: /^Posts \d+$/u }).click();
    await page.locator('#reddit-data-search').fill('title-xss');
    await page.waitForTimeout(250);
    assert.equal(await page.locator('.reddit-data-card').count(), 1);
    assert.equal(await page.locator('.reddit-data-card script').count(), 0);

    await page.locator('#clear-reddit-data').click();
    await page.locator('#reddit-data-status').filter({ hasText: 'cleared' }).waitFor();
    assert.equal(await page.locator('#reddit-data-count').textContent(), '0 records');
    assert.equal(await page.locator('#stats-line').textContent(), '0 messages · 0 conversations · 0 participants');
  } finally {
    await browser.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
