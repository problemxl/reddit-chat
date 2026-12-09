import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { chromium } from 'playwright';

const WEB_ROOT = join(process.cwd(), 'web');
const GOOD_MEDIA_URL = 'https://matrix.redditspace.com/_matrix/media/v3/download/reddit.com/synthetic-good';
const UNAVAILABLE_MEDIA_URL = 'https://matrix.redditspace.com/_matrix/media/v3/download/reddit.com/synthetic-unavailable';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const message = {
  message_id: 'synthetic-message-1',
  username: 'synthetic-account',
  message: `<script>synthetic-message-xss</script> Good ${GOOD_MEDIA_URL} and unavailable ${UNAVAILABLE_MEDIA_URL}.`,
  created_at: '2025-01-02 03:04:05 UTC',
  created_ts: 1735787045,
  subreddit: 'synthetic-topic',
};
const result = {
  ...message,
  conversation_id: 1,
  conversation_name: 'Synthetic room',
  snippet: `<script>synthetic-result-xss</script> Good [match]${GOOD_MEDIA_URL}[/match] and unavailable ${UNAVAILABLE_MEDIA_URL}.`,
};

function jsonResponse(response, data) {
  const body = JSON.stringify({ ok: true, data });
  response.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  response.end(body);
}

async function startFixtureServer() {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (path === '/app.js' || path === '/media-previews.js' || path === '/style.css') {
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
    if (path === '/api/stats') {
      jsonResponse(response, { messages: 1, conversations: 1, participants: 1 });
      return;
    }
    if (path === '/api/conversations') {
      jsonResponse(response, [{
        conversation_id: 1,
        channel_name: 'Synthetic room',
        conversation_type: 'direct',
        message_count: 1,
        participants: ['synthetic-account'],
        first_ts: message.created_ts,
        last_ts: message.created_ts,
      }]);
      return;
    }
    if (path === '/api/search') {
      jsonResponse(response, { results: [result], match_count: 1, query_time_ms: 0 });
      return;
    }
    if (path === '/api/conversations/1/messages') {
      jsonResponse(response, {
        conversation_id: 1,
        message_count: 1,
        messages: [message],
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

const browserAvailable = existsSync(chromium.executablePath());
test('loads media only after explicit click in result and conversation cards', {
  skip: !browserAvailable,
}, async () => {
  const fixture = await startFixtureServer();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const mediaRequests = [];
  await page.route('https://matrix.redditspace.com/**', async (route) => {
    mediaRequests.push(route.request().url());
    if (route.request().url() === UNAVAILABLE_MEDIA_URL) {
      await route.fulfill({ status: 404, contentType: 'text/plain', body: 'synthetic unavailable' });
    } else {
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    }
  });

  try {
    await page.goto(`${fixture.origin}/#/search`, { waitUntil: 'networkidle' });
    const resultPreviews = page.locator('.result-card .media-preview');
    assert.equal(await resultPreviews.count(), 2);
    assert.equal(await page.locator('.result-snippet script').count(), 0);
    assert.match(await page.locator('.result-snippet').textContent(), /synthetic-result-xss/);
    const resultImage = resultPreviews.nth(0).locator('img');
    assert.equal(await resultImage.getAttribute('src'), null);
    assert.equal(mediaRequests.length, 0);

    const goodResultRequest = page.waitForRequest(GOOD_MEDIA_URL);
    await resultPreviews.nth(0).getByRole('button', { name: /Load image from Reddit/ }).click();
    await goodResultRequest;
    await resultImage.waitFor({ state: 'visible' });
    assert.equal(await resultImage.getAttribute('src'), GOOD_MEDIA_URL);
    assert.equal(await resultImage.getAttribute('referrerpolicy'), 'no-referrer');
    assert.deepEqual(mediaRequests, [GOOD_MEDIA_URL]);

    const failedPreview = resultPreviews.nth(1);
    const failedResultRequest = page.waitForRequest(UNAVAILABLE_MEDIA_URL);
    await failedPreview.getByRole('button', { name: /Load image from Reddit/ }).click();
    await failedResultRequest;
    await failedPreview.locator('img').evaluate((image) => {
      if (!image.complete) throw new Error('synthetic image failure has not settled');
    });
    assert.match(await failedPreview.getByRole('status').textContent(), /Image unavailable/);
    const originalLink = failedPreview.getByRole('link');
    assert.equal(await originalLink.getAttribute('href'), UNAVAILABLE_MEDIA_URL);
    assert.equal(await originalLink.getAttribute('rel'), 'noopener noreferrer');

    await page.locator('.result-card .result-topline').click();
    await page.locator('.conversation-view').waitFor({ state: 'visible' });
    await page.locator('.message-row').waitFor({ state: 'visible' });
    const messagePreviews = page.locator('.message-row .media-preview');
    assert.equal(await messagePreviews.count(), 2);
    assert.equal(await page.locator('.message-body script').count(), 0);
    assert.equal(await page.locator('.message-body img').count(), 0);
    assert.match(await page.locator('.message-body').textContent(), /synthetic-message-xss/);
    assert.equal(await messagePreviews.nth(0).locator('img').getAttribute('src'), null);
    assert.equal(mediaRequests.length, 2);
    const goodMessageRequest = page.waitForRequest(GOOD_MEDIA_URL);
    await messagePreviews.nth(0).getByRole('button', { name: /Load image from Reddit/ }).click();
    await goodMessageRequest;
    await messagePreviews.nth(0).locator('img').waitFor({ state: 'visible' });
    assert.equal(await messagePreviews.nth(0).locator('img').getAttribute('src'), GOOD_MEDIA_URL);
    assert.equal(mediaRequests.length, 3);
  } finally {
    await browser.close();
    await new Promise((resolve, reject) => fixture.server.close((error) => error ? reject(error) : resolve()));
  }
});
