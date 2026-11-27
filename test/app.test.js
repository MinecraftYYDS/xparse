import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { runInNewContext } from 'node:vm';
import { autoPost, bookmarkCode } from '../public/entry.js';
import { createApp } from '../src/server.js';
import { convertGif } from '../src/media.js';
import { Cache, DAY } from '../src/cache.js';
import { createResolver, parseLink, cdnUrl } from '../src/providers.js';

test('validates input and restricts media destinations', () => {
  assert.deepEqual(parseLink('https://x.com/NASA/status/20/photo/1?s=1'), { id: '20', handle: 'NASA' });
  for (const url of ['https://x.com.evil.test/foo/status/20', 'http://twitter.com/foo/status/20',
    'https://x.com@localhost/foo/status/20', 'https://x.com:999/foo/status/20']) {
    assert.throws(() => parseLink(url));
  }
  assert.throws(() => cdnUrl('http://video.twimg.com/tweet_video/test.mp4', 'video'));
  assert.throws(() => cdnUrl('https://127.0.0.1/media/test.png', 'photo'));
});

test('autoparse formats and bookmark navigation', () => {
  const expected = 'https://x.com/Tsukiscarlet/status/2126235940213625262';
  assert.equal(autoPost('?xurl=x.com/Tsukiscarlet/status/2126235940213625262'), expected);
  assert.equal(autoPost('?url=Tsukiscarlet/status/2126235940213625262'), expected);
  assert.equal(autoPost('?xurl='+encodeURIComponent(`${expected}/photo/1?s=20&test=1`)), expected);
  assert.equal(autoPost('?xurl=https://example.org/user/status/20'), null);
  assert.equal(autoPost('?url=home'), null);
  const code = bookmarkCode('https://xparse.example').slice('javascript:'.length).replace(/\r?\n/g, '');
  let called;
  runInNewContext(code, { URL, location: { href: `${expected}/video/1?source=x` },
    window: { open: (...args) => { called = args; } }, alert: () => assert.fail() });
  assert.deepEqual(called, [`https://xparse.example/autoparse?xurl=${encodeURIComponent(expected)}`, '_blank', 'noopener,noreferrer']);
  runInNewContext(code, { URL, location: { href: 'https://x.com/home' },
    window: { open: () => assert.fail() }, alert: () => { called = 'alert'; } });
  assert.equal(called, 'alert');
});

test('statistics survive restart and roll over at midnight Beijing time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xparse-stats-'));
  let now = Date.parse('2026-11-27T15:59:59Z');
  let c = new Cache(dir, { clock: () => now });
  try {
    c.countParses(2);
    assert.equal(c.stats().today, 2);
    c.db.close();
    now += 1000;
    c = new Cache(dir, { clock: () => now });
    assert.equal(c.stats().total, 2);
    assert.equal(c.stats().today, 0);
    c.countParses(1);
    assert.deepEqual(c.stats(), { cacheBytes: 0, cacheLimit: 50_000_000_000, total: 3, today: 1, date: '2026-11-28' });
  } finally { c.db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('resolver falls back and preserves every media type', async () => {
  const calls = [];
  const data = { code: 200, status: { id: '20', text: 'body', created_timestamp: 1234,
    likes: 0, replies: 2, reposts: 3, views: null, quotes: '4',
    quote: { id: '21', author: { screen_name: 'quoted' }, quote: { id: '22' } }, media: { all: [
    { type: 'photo', url: 'https://pbs.twimg.com/media/test.jpg' },
    { type: 'video', url: 'https://video.twimg.com/ext_tw_video/test.mp4' },
    { type: 'gif', url: 'https://video.twimg.com/tweet_video/test.mp4' }
  ] } } };
  const resolve = createResolver({ selfHosted: 'http://localhost:8787', fetcher: async (url, opts) => {
    calls.push([url, opts.headers?.host]);
    return calls.length === 1 ? new Response('<html>error</html>') : Response.json(data);
  } });
  assert.deepEqual((await resolve({ id: '20', handle: 'jack' })).media.map(m => m.type), ['photo', 'video', 'gif']);
  assert.equal(calls[1][1], 'api.fxtwitter.com');
  assert.deepEqual(await resolve({ id: '20' }, { metadataOnly: true }), {
    details: { replyTo: null, quoteTo: { id: '21', handle: 'quoted' },
      createdAt: 1234000, counts: { likes: 0, replies: 2, reposts: 3, quotes: 4 } }
  });
});

test('evicts unpinned entries and never issues a lease shorter than one day', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xparse-'));
  let now = DAY;
  const c = new Cache(dir, { cap: 10, ttl: 2 * DAY, clock: () => now });
  try {
    c.put('1:a', {}, [{ id: 'a', size: 5, format: 'jpg' }]);
    c.put('2:b', {}, [{ id: 'b', size: 5, format: 'jpg' }]);
    assert.ok(c.link('a', 'share').expires - now >= DAY);
    c.reserve(5, '');
    assert.ok(c.file('a'));
    assert.equal(c.file('b'), undefined);
    now += DAY + 1;
    assert.equal(c.shared('share'), undefined);
    assert.throws(() => c.link('a', 'again'), { status: 409 });
    now += DAY;
    c.sweep();
    assert.equal(c.bytes, 0);
  } finally { c.db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('creates a genuine GIF using FFmpeg', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xparse-gif-'));
  try {
    const mp4 = join(dir, 'clip.mp4'), gif = join(dir, 'clip.gif');
    execFileSync('ffmpeg', ['-loglevel','error','-f','lavfi','-i','color=c=blue:s=64x64:r=12:d=1',
      '-c:v','libx264','-pix_fmt','yuv420p',mp4]);
    assert.equal((await convertGif(mp4, gif, 1_000_000)).format, 'gif');
    assert.match((await readFile(gif)).subarray(0, 6).toString(), /^GIF8[79]a$/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('job, cache hit, link and range download work together', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xparse-http-'));
  let calls = 0, detailCalls = 0, now = DAY;
  const server = await createApp({ dir, mediaLimit: 100, cacheOptions: { clock: () => now },
    resolver: async (_, { metadataOnly } = {}) => {
      if (metadataOnly) {
        if (++detailCalls > 1) throw new Error('upstream unavailable');
        return { details: { replyTo: null, quoteTo: null, counts: { likes: 2 } } };
      }
      calls++;
      return { author: 'Test', text: 'example', media: [{ type: 'video' }], details: { replyTo: null, quoteTo: null, counts: { likes: 1 } } };
    },
    downloader: async (_, path) => { await writeFile(path, '123456'); return { size: 6, format: 'mp4' }; } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = (path, opts) => fetch(`http://127.0.0.1:${server.address().port}${path}`, opts);
  const post = (path, data = {}) => request(path, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  async function finish(job) {
    for (let i = 0; i < 30 && job.stage !== 'done'; i++) {
      await new Promise(r => setTimeout(r, 10));
      job = await (await request(`/api/job/${job.id}`)).json();
    }
    assert.equal(job.stage, 'done');
    return job.result.media[0].download;
  }
  try {
    const icon = await request('/favicon.svg');
    assert.equal(icon.status, 200);
    assert.match(icon.headers.get('content-type'), /^image\/svg\+xml\b/);
    assert.match(await icon.text(), /^<svg\b/);
    const page = await (await request('/')).text();
    assert.match(page, /rel="icon"[^>]+href="\/favicon\.svg"/);
    assert.match(page, /id="media"[\s\S]*id="quote-context"[\s\S]*id="post-counts"/);
    const options = { url: 'https://x.com/jack/status/20' };
    const id = await finish(await (await post('/api/parse', options)).json());
    assert.equal((await (await post('/api/parse', options)).json()).stage, 'done');
    assert.equal(calls, 1);
    assert.equal((await (await request('/api/stats')).json()).total, 2);
    assert.equal((await request('/stats')).status, 200);
    assert.equal((await request('/autoparse?url=jack/status/20')).status, 200);
    assert.equal((await (await request('/api/details/20')).json()).counts.likes, 1);
    now += 600_001;
    assert.equal((await (await request('/api/details/20')).json()).counts.likes, 2);
    assert.equal((await (await request('/api/details/20')).json()).updatedAt, now);
    assert.equal(detailCalls, 1);
    assert.equal(calls, 1);
    now += 600_001;
    assert.deepEqual(await (await request('/api/details/20')).json(), {
      replyTo: null, quoteTo: null, counts: { likes: 2 }, updatedAt: now - 600_001, stale: true
    });
    const link = await (await post(`/api/link/${id}`)).json();
    assert.ok(link.expires >= now + DAY);
    const file = await request(link.url, { headers: { range: 'bytes=1-3' } });
    assert.equal(file.status, 206);
    assert.equal(await file.text(), '234');
    now += 13 * DAY + 1;
    assert.equal((await request(link.url)).status, 404);
    const refresh = await post(`/api/link/${id}`);
    assert.equal(refresh.status, 202);
    assert.notEqual(await finish(await refresh.json()), id);
    assert.equal(calls, 2);
  } finally {
    await new Promise(r => server.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test('reply chain returns ancestors in order without downloading their media, and retains partial results', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xparse-replies-'));
  let blocked = false;
  const visits = [];
  const parent = { '3': '2', '2': '1' };
  const server = await createApp({ dir, downloader: async () => assert.fail('Unexpected download'),
    resolver: async ({ id }, { summaryOnly } = {}) => {
      if (summaryOnly) visits.push(id);
      if (blocked && id === '1') throw new Error('Unavailable');
      return { id, author: `Author ${id}`, handle: `user${id}`, text: id, media: [],
        hasMedia: summaryOnly && id === '2', details: { replyTo: parent[id] ? { id: parent[id] } : null } };
    } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = (path, opts) => fetch(`http://127.0.0.1:${server.address().port}${path}`, opts);
  try {
    let parsed = await (await request('/api/parse', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://x.com/user3/status/3' }) })).json();
    if (parsed.stage !== 'done') parsed = await (await request(`/api/job/${parsed.id}`)).json();
    assert.equal(parsed.result.details.replyTo.id, '2');
    const preview = await (await request('/api/replies/3?mode=parent')).json();
    assert.deepEqual(preview.posts.map(p => p.id), ['2']);
    assert.equal(preview.truncated, null);
    visits.length = 0;
    const chain = await (await request('/api/replies/3')).json();
    assert.deepEqual(visits, ['2', '1']);
    assert.deepEqual(chain.posts.map(p => [p.id, p.hasMedia]), [['1', false], ['2', true]]);
    assert.equal(chain.truncated, null);
    blocked = true;
    const partial = await (await request('/api/replies/3')).json();
    assert.deepEqual(partial.posts.map(p => p.id), ['2']);
    assert.equal(partial.truncated, 'unavailable');
  } finally {
    await new Promise(r => server.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test('quote endpoint resolves one hop and does not count automatic quotes as user parses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xparse-quotes-'));
  const seen = [];
  const server = await createApp({ dir, resolver: async ({ id }) => {
    seen.push(id);
    const next = { '10': '20', '20': '30', '30': '30' }[id];
    return { text: id, author: 'Test', media: [], details: { replyTo: null, quoteTo: next ? { id: next } : null } };
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = (path, opts) => fetch(`http://127.0.0.1:${server.address().port}${path}`, opts);
  async function finish(response) {
    let data = await response.json();
    if (data.stage !== 'done') data = await (await request(`/api/job/${data.id}`)).json();
    assert.equal(data.stage, 'done');
    return data.result;
  }
  try {
    await finish(await request('/api/parse', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://x.com/test/status/10' }) }));
    const first = await finish(await request('/api/quote/10', { method: 'POST' }));
    assert.equal(first.id, '20');
    assert.equal(first.details.quoteTo.id, '30');
    assert.deepEqual(seen, ['10', '20']);
    const second = await finish(await request('/api/quote/20', { method: 'POST' }));
    assert.equal(second.id, '30');
    assert.equal((await request('/api/quote/30', { method: 'POST' })).status, 404);
    assert.equal((await (await request('/api/stats')).json()).total, 1);
  } finally {
    await new Promise(r => server.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});
