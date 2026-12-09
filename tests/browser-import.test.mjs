import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const run = promisify(execFile);
const ROOT = join(process.cwd(), 'dist');
const HEADER = 'message_id,created_at,updated_at,username,message,thread_parent_message_id,channel_url,subreddit,channel_name,conversation_type';
const csvValue = (value) => {
  const text = String(value ?? '');
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const csvRow = ({ id, channel, message, username = 'synthetic-account', timestamp = '2025-01-02 03:04:05 UTC' }) => [
  id, timestamp, '', username, message, '', `https://example.invalid/synthetic/${channel}`,
  'synthetic-topic', `synthetic-room-${channel}`, 'direct',
].map(csvValue).join(',');
const csvFile = (name, rows) => ({
  name,
  mimeType: 'text/csv',
  buffer: Buffer.from(`${HEADER}\n${rows.map(csvRow).join('\n')}\n`),
});

const browserAvailable = existsSync(chromium.executablePath());
test('browser import replaces safely, preserves duplicate and cursor semantics, and reports timings', {
  skip: !browserAvailable,
}, async () => {
  await run('node', ['scripts/build-static.mjs']);
  const server = createServer(async (request, response) => {
    const requestPath = new URL(request.url, 'http://127.0.0.1').pathname;
    const file = requestPath === '/' ? 'index.html' : requestPath.slice(1);
    try {
      const body = await readFile(join(ROOT, file));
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
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const duplicateRows = [
    { id: 'same-a', channel: 'room-a', message: 'same timestamp first' },
    { id: 'same-b', channel: 'room-a', message: 'same timestamp second' },
    { id: 'same-c', channel: 'room-a', message: 'same timestamp third' },
    { id: 'duplicate', channel: 'room-a', message: 'old duplicate token' },
  ];
  const replacementRows = [
    { id: 'duplicate', channel: 'room-a', message: 'new duplicate token' },
    ...Array.from({ length: 35 }, (_, index) => ({
      id: `many-${index}`,
      channel: `room-${index + 1}`,
      message: `searchable conversation token-${index}`,
    })),
  ];

  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/#/search`, { waitUntil: 'networkidle' });
    await page.setInputFiles('#archive-input', {
      name: 'invalid.csv', mimeType: 'text/csv', buffer: Buffer.from('not,a,chat,export\n'),
    });
    await page.locator('#import-archive').click();
    await page.locator('#import-status').filter({ hasText: 'Import failed' }).waitFor();
    assert.equal(await page.locator('#stats-line').textContent(), '0 messages · 0 conversations · 0 participants');

    await page.setInputFiles('#archive-input', [
      csvFile('chat_history.csv', duplicateRows),
      csvFile('chat_history_1.csv', replacementRows),
    ]);
    await page.locator('#import-archive').click();
    await page.locator('#import-status').filter({ hasText: 'Imported' }).waitFor({ timeout: 30000 });
    const importStatus = await page.locator('#import-status').textContent();
    assert.match(importStatus, /read \d+ ms/u);
    assert.match(importStatus, /parse \d+ ms/u);
    assert.match(importStatus, /index \d+ ms/u);
    const timingValues = [...importStatus.matchAll(/(?:read|parse|index) (\d+) ms/gu)].map((match) => Number(match[1]));
    assert.equal(timingValues.every((value) => Number.isFinite(value) && value >= 0), true);
    assert.equal(await page.locator('#conversation-filter option').count(), 37);
    assert.equal(await page.locator('#conversation-filter option').last().textContent().then((value) => value.includes('synthetic-room-room-35')), true);
    assert.equal(await page.locator('#import-progress').evaluate((element) => Number(element.value)), 100);

    await page.setInputFiles('#archive-input', {
      name: 'invalid.csv', mimeType: 'text/csv', buffer: Buffer.from('still,not,a,chat,export\n'),
    });
    await page.locator('#import-archive').click();
    await page.locator('#import-status').filter({ hasText: 'Import failed' }).waitFor();
    assert.equal(await page.locator('#stats-line').textContent(), '39 messages · 36 conversations · 1 participants');

    const search = async (query) => {
      await page.locator('#search-input').fill(query);
      await page.locator('#search-form button[type="submit"]').click();
      await page.waitForTimeout(50);
      return page.locator('.result-card').count();
    };
    assert.equal(await search('old duplicate token'), 0, 'old duplicate FTS tokens must be removed');
    assert.equal(await search('new duplicate token'), 1);
    assert.equal(await search('searchable'), 35, 'all imported conversations should be searchable');

    const conversationId = await page.locator('#conversation-filter option').filter({ hasText: 'synthetic-room-room-35' }).getAttribute('value');
    await page.locator('#conversation-filter').selectOption(conversationId);
    assert.equal(await search('searchable'), 1, 'all imported conversations should be filterable');
    await page.locator('#conversation-filter').selectOption('');

    const pages = await page.evaluate(async () => {
      const first = await window.__localApi('/conversations/1/messages', {
        limit: 2, after: 1735787045, after_id: 'duplicate',
      });
      const cursor = first.messages.at(-1);
      const second = await window.__localApi('/conversations/1/messages', {
        limit: 2, after: cursor.created_ts, after_id: cursor.message_id,
      });
      return { first, second };
    });
    assert.deepEqual(pages.first.messages.map((message) => message.message_id), ['same-a', 'same-b']);
    assert.deepEqual(pages.second.messages.map((message) => message.message_id), ['same-c']);

    await page.locator('#clear-archive').click();
    await page.locator('#import-status').filter({ hasText: 'Archive cleared' }).waitFor();
    assert.equal(await page.locator('#stats-line').textContent(), '0 messages · 0 conversations · 0 participants');
  } finally {
    await browser.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
