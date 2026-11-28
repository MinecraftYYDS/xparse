import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadDevice } from '../public/android-download.js';
import { androidWebOrigin } from '../public/entry.js';
import { createApp } from '../src/server.js';

const phone = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36';
const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0';

async function app(t, androidApkUrl = '') {
  const dir = await mkdtemp(join(tmpdir(), 'xparse-android-site-'));
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise((done, fail) => server.close(e => e ? fail(e) : done()));
    await rm(dir, { recursive: true, force: true });
  });
  server = await createApp({ dir, androidApkUrl });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return (path, opts) => fetch(`${base}${path}`, opts);
}

test('download device classification is opt-in for Android phones and Windows browsers', () => {
  assert.equal(downloadDevice({ userAgent: phone }), 'android');
  assert.equal(downloadDevice({ userAgent: windows }), 'windows');
  assert.equal(downloadDevice({ userAgent: phone, userAgentData: { platform: 'Android', mobile: true } }), 'android');
  assert.equal(downloadDevice({ userAgent: phone, userAgentData: { platform: 'Android', mobile: false } }), null);
  assert.equal(downloadDevice({ userAgent: phone }, true), null);
  for (const userAgent of ['', 'Only Windows NT', 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/131.0',
    'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) Mobile Safari/537.36',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) Firefox/131.0', phone.replace(' Mobile', ''),
    phone.replace('Pixel 8)', 'Pixel 8; wv)'), `${phone} MicroMessenger/8.0`, `${phone} Instagram 420`,
    `${phone} Twitter/10.0`, `${windows} Electron/30.0`, `${windows} WebView`,
    phone.replace('Chrome/', 'Version/4.0 Chrome/')]) {
    assert.equal(downloadDevice({ userAgent }), null, userAgent);
  }
});

test('unreleased pages do not load a download entry or direct anyone to an APK', async t => {
  const get = await app(t);
  for (const path of ['/', '/autoparse?xurl=ignored']) {
    const html = await (await get(path)).text();
    assert.match(html, /data-android-release="off" data-web-only hidden/);
    assert.doesNotMatch(html, /android-download\.js|href="\/android"/);
  }
  const res = await get('/android', { redirect: 'manual' });
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('location'), null);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('configured download enables the same-origin controls and redirects only to the configured APK', async t => {
  const apk = 'https://downloads.example/releases/xparse.apk?release=1';
  const get = await app(t, apk);
  for (const path of ['/', '/autoparse']) {
    const html = await (await get(path)).text();
    assert.match(html, /data-android-release="on" data-web-only hidden/);
    assert.match(html, /<script type="module" src="\/android-download\.js"><\/script>/);
    assert.ok(!html.includes(apk));
  }
  for (const method of ['GET', 'HEAD']) {
    const res = await get('/android?to=https://untrusted.example', { method, redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), apk);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  const code = await get('/android-qr.svg');
  assert.match(code.headers.get('content-type'), /^image\/svg\+xml/);
  assert.match(await code.text(), /<title[^>]*>https:\/\/xparse\.awacat\.cc\/android<\/title>/);
});

test('invalid APK configuration fails fast', async () => {
  for (const value of ['/some.apk', 'http://downloads.example/app.apk', 'https://user:pw@example.com/app.apk',
    'https://downloads.example/releases', 'https://downloads.example/app.apk#fragment']) {
    await assert.rejects(createApp({ androidApkUrl: value }), /ANDROID_APK_URL/);
  }
});

test('native CORS matches only app routes, exact origin, methods, and required headers', async t => {
  const get = await app(t);
  const origin = androidWebOrigin;
  const token = 'a'.repeat(24);
  const allow = res => {
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.equal(res.headers.get('access-control-allow-credentials'), null);
  };
  const options = (path, method, requestedHeaders, requestOrigin = origin) => get(path, {
    method: 'OPTIONS', headers: { origin: requestOrigin, 'access-control-request-method': method,
      ...(requestedHeaders ? { 'access-control-request-headers': requestedHeaders } : {}) }
  });
  for (const path of ['/api/parse', '/api/quote/123', `/api/link/${token}`]) {
    const res = await options(path, 'POST', 'Content-Type');
    assert.equal(res.status, 204);
    allow(res);
    assert.equal(res.headers.get('access-control-allow-methods'), 'POST');
    assert.equal(res.headers.get('access-control-allow-headers'), 'content-type');
    assert.equal(res.headers.get('vary'), 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
  }
  const rejectedHeaders = await options('/api/parse', 'POST', 'content-type, authorization');
  assert.equal(rejectedHeaders.status, 403);
  assert.equal(rejectedHeaders.headers.get('access-control-allow-origin'), null);
  assert.equal((await options('/api/parse', 'PUT', 'content-type')).status, 403);
  const media = await options(`/media/${token}`, 'GET', 'Range');
  assert.equal(media.status, 204);
  allow(media);
  assert.equal(media.headers.get('access-control-allow-headers'), 'range');

  for (const path of ['/api/details/123', '/api/replies/123?mode=parent', `/api/job/${token}`, `/media/${token}`]) {
    const res = await get(path, { headers: { origin } });
    assert.equal(res.status, 404);
    allow(res);
    assert.equal(res.headers.get('vary'), 'Origin');
  }
  const invalid = await get('/api/parse', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(invalid.status, 400);
  allow(invalid);
  for (const other of ['http://localhost', 'https://localhost', 'null', `${origin}.evil.example`, `${origin}:444`]) {
    const preflight = await options('/api/parse', 'POST', 'content-type', other);
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  }
  for (const path of ['/', '/android', '/healthz', '/api/stats', `/d/${token}`, '/api/unknown']) {
    assert.equal((await get(path, { headers: { origin } })).headers.get('access-control-allow-origin'), null);
  }
  const noOrigin = await get('/api/details/123');
  assert.equal(noOrigin.headers.get('vary'), 'Origin');
  assert.equal(noOrigin.headers.get('access-control-allow-origin'), null);
  assert.equal((await get('/api/parse', { headers: { origin } })).headers.get('access-control-allow-origin'), null);
});
