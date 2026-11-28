import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Cache, DAY } from './cache.js';
import { createResolver, parseLink, Problem } from './providers.js';
import { download, convertGif } from './media.js';
import { androidWebOrigin } from '../public/entry.js';

const token = () => randomBytes(18).toString('base64url');
const mime = { mp4: 'video/mp4', jpg: 'image/jpeg', png: 'image/png', avif: 'image/avif',
  webp: 'image/webp', gif: 'image/gif' };
const publicDir = new URL('../public/', import.meta.url);

function releaseURL(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash && /\.apk$/i.test(url.pathname)) {
      return url.href;
    }
  } catch {}
  throw new Error('ANDROID_APK_URL must be an absolute HTTPS URL to an APK.');
}

function nativeCors(req, res, path) {
  const media = /^\/media\/[\w-]{24}$/.test(path);
  const methods = media || /^\/api\/(?:details\/\d{1,20}|job\/[\w-]{24})$/.test(path) ? ['GET', 'HEAD']
    : /^\/api\/replies\/\d{1,20}$/.test(path) ? ['GET']
    : /^\/api\/(?:parse|quote\/\d{1,20}|link\/[\w-]{24})$/.test(path) ? ['POST'] : null;
  if (!methods) return false;
  res.setHeader('vary', 'Origin');
  if (req.method === 'OPTIONS') {
    res.setHeader('vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
    const method = req.headers['access-control-request-method'];
    const headers = req.headers['access-control-request-headers']?.split(',').map(h => h.trim().toLowerCase()) ?? [];
    const allowedHeaders = media ? ['range'] : methods[0] === 'POST' ? ['content-type'] : [];
    if (req.headers.origin !== androidWebOrigin || !methods.includes(method) ||
        headers.some(h => !allowedHeaders.includes(h))) {
      res.writeHead(403, { 'cache-control': 'no-store' }).end();
      return true;
    }
    res.setHeader('access-control-allow-origin', androidWebOrigin);
    res.setHeader('access-control-allow-methods', methods.join(', '));
    if (headers.length) res.setHeader('access-control-allow-headers', allowedHeaders.join(', '));
    res.writeHead(204).end();
    return true;
  }
  if (req.headers.origin === androidWebOrigin && methods.includes(req.method)) {
    res.setHeader('access-control-allow-origin', androidWebOrigin);
    if (media) res.setHeader('access-control-expose-headers', 'Content-Disposition, Content-Range, Accept-Ranges');
  }
  return false;
}

export async function createApp({ dir = resolve(process.env.DATA_DIR ?? 'data'),
  resolver = createResolver({ selfHosted: process.env.FX_LOCAL_URL, selfHostHeader: process.env.FX_LOCAL_HOST }),
  downloader = download, converter = convertGif, proxy = process.env.MEDIA_PROXY_URL,
  origin = process.env.PUBLIC_ORIGIN, trustProxy = process.env.TRUST_PROXY === '1',
  androidApkUrl = process.env.ANDROID_APK_URL,
  cacheOptions = {}, mediaLimit = 256_000_000, gifLimit = 32_000_000 } = {}) {
  const apk = releaseURL(androidApkUrl);
  const cache = new Cache(dir, cacheOptions);
  const jobs = new Map(), byPost = new Map(), limits = new Map(), downloads = new Map(), queue = [];
  const detailTasks = new Map();
  const detailsTTL = 10 * 60_000;
  const replyTasks = new Map();
  let running = 0, converting = false;
  const gifQueue = [];
  async function gifTurn(fn) {
    if (converting) await new Promise(r => gifQueue.push(r));
    converting = true;
    try { return await fn(); } finally {
      if (gifQueue.length) gifQueue.shift()();
      else converting = false;
    }
  }

  async function work(job) {
    let reserved = 0;
    const paths = [], files = [], attachments = [];
    const reserve = (n) => { cache.reserve(n, job.post.id); reserved += n; };
    try {
      job.stage = 'reading';
      const post = await resolver(job.post);
      if (post.details) cache.setDetails(job.post.id, post.details);
      const key = `${job.post.id}:${token()}`;
      for (let i = 0; i < post.media.length; i++) {
        job.stage = 'downloading'; job.item = i + 1; job.total = post.media.length; job.percent = null;
        const m = post.media[i];
        const max = m.type === 'photo' ? Math.min(mediaLimit, 25_000_000) : mediaLimit;
        reserve(max);
        const id = token(), path = cache.path(id);
        paths.push(path);
        const raw = { id, ...await downloader(m, path, max, proxy, p => { job.percent = p; }) };
        cache.reserved -= max - raw.size; reserved -= max - raw.size;
        files.push(raw);
        const result = { type: m.type, preview: id, download: id, format: raw.format };
        if (m.type === 'gif') {
          job.stage = 'converting'; job.percent = null;
          const gifID = token(), out = cache.path(gifID);
          try {
            reserve(gifLimit);
            paths.push(out);
            let gif;
            try { gif = await gifTurn(() => converter(path, out, gifLimit)); }
            catch (e) {
              cache.reserved -= gifLimit; reserved -= gifLimit;
              await rm(out, { force: true });
              throw e;
            }
            cache.reserved -= gifLimit - gif.size; reserved -= gifLimit - gif.size;
            files.push({ id: gifID, ...gif });
            result.download = gifID; result.format = 'gif';
          } catch { result.warning = 'GIF 转换未完成，可下载原 MP4。'; }
        }
        attachments.push(result);
      }
      const result = { id: job.post.id, text: post.text, author: post.author, handle: post.handle, media: attachments };
      cache.put(key, result, files);
      try { cache.countParses(job.parseRequests); }
      catch (e) { console.error('Stats write failed:', e.code ?? e.name); }
      job.result = result; job.stage = 'done'; job.percent = 100;
    } catch (e) {
      await Promise.allSettled(paths.map(p => rm(p, { force: true })));
      job.stage = 'error';
      job.error = e instanceof Problem ? e.message : '媒体获取失败，请稍后重试。';
      if (!(e instanceof Problem)) console.error('Job failed:', e.name, e.cause?.code ?? e.code ?? '');
    } finally {
      cache.reserved -= reserved;
      job.until = Date.now() + 180_000;
      byPost.delete(job.post.id);
    }
  }

  function next() {
    while (running < 2 && queue.length) {
      running++;
      void work(queue.shift()).finally(() => { running--; next(); });
    }
  }
  function submit(post, refresh = false, count = false) {
    if (!refresh) {
      const cached = cache.latest(post.id);
      if (cached) {
        if (count) cache.countParses(1);
        return { stage: 'done', result: cached, percent: 100 };
      }
    }
    if (byPost.has(post.id)) {
      const job = byPost.get(post.id);
      if (count) job.parseRequests++;
      return job;
    }
    if (queue.length >= 12) throw new Problem('解析队列已满，请稍后重试。', 503);
    const job = { id: token(), stage: 'queued', post, parseRequests: Number(count) };
    jobs.set(job.id, job); byPost.set(post.id, job); queue.push(job); next();
    return job;
  }

  const list = [['/', 'index.html', 'text/html'], ['/stats', 'stats.html', 'text/html'],
    ['/style.css', 'style.css', 'text/css'], ['/stats.js', 'stats.js', 'text/javascript'],
    ['/entry.js', 'entry.js', 'text/javascript'], ['/app.js', 'app.js', 'text/javascript'],
    ['/android-download.js', 'android-download.js', 'text/javascript'], ['/android-qr.svg', 'android-qr.svg', 'image/svg+xml'],
    ['/favicon.svg', 'favicon.svg', 'image/svg+xml']];
  const staticFiles = new Map(await Promise.all(list.map(async ([path, filename, type]) => [path, [
    await readFile(new URL(filename, publicDir)), `${type}; charset=utf-8`
  ]])));
  if (apk) {
    const [home, type] = staticFiles.get('/');
    staticFiles.set('/', [home.toString().replace('data-android-release="off"', 'data-android-release="on"')
      .replace('<!-- android-download-script -->', '<script type="module" src="/android-download.js"></script>'), type]);
  }
  staticFiles.set('/autoparse', staticFiles.get('/'));
  function rate(ip, group, max) {
    const key = `${group}:${ip}`, now = Date.now();
    if (limits.size > 30_000 && !limits.has(key)) throw new Problem('请求繁忙，请稍后再试。', 429);
    let current = limits.get(key);
    if (!current || current.end <= now) limits.set(key, current = { end: now + 60_000, count: 0 });
    if (++current.count > max) throw new Problem('请求过于频繁，请稍后再试。', 429);
  }
  function send(res, status, data) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  }
  async function body(req) {
    if (!req.headers['content-type']?.startsWith('application/json')) throw new Problem('需要 JSON 请求。', 415);
    let s = '';
    for await (const b of req) {
      s += b;
      if (s.length > 4096) throw new Problem('请求过大。', 413);
    }
    try { return JSON.parse(s) ?? {}; } catch { throw new Problem('无效请求。', 400); }
  }
  function state({ id, stage, item, total, percent, result, error }) {
    const details = result && cache.getDetails(result.id);
    return { id, stage, item, total, percent, result: details ? { ...result, details } : result, error };
  }
  async function replyChain(id, first, limit) {
    const posts = [], seen = new Set([id]);
    const deadline = AbortSignal.timeout(22_000);
    let next = first;
    let truncated = null;
    while (next && posts.length < limit) {
      if (seen.has(next.id)) { truncated = 'cycle'; break; }
      seen.add(next.id);
      try {
        const cached = cache.latest(next.id);
        const details = cached && cache.getDetails(next.id);
        const p = details && Object.hasOwn(details, 'replyTo') && cache.clock() - details.updatedAt < detailsTTL
          ? { ...cached, details, hasMedia: Boolean(cached.media.length) }
          : await resolver(next, { summaryOnly: true, signal: deadline });
        posts.push({ id: next.id, text: p.text, author: p.author, handle: p.handle,
          details: p.details, hasMedia: p.hasMedia });
        next = p.details?.replyTo;
      } catch {
        truncated = 'unavailable';
        break;
      }
    }
    return { posts: posts.reverse(), truncated: truncated ?? (next && limit > 1 ? 'limit' : null) };
  }
  async function serve(req, res, f, attachment, ip) {
    if (!f) throw new Problem('文件或分享链接不存在，或已过期。', 404);
    if ((downloads.get(ip) ?? 0) >= 6 || [...downloads.values()].reduce((a, b) => a + b, 0) >= 64) {
      throw new Problem('下载繁忙，请稍后再试。', 429);
    }
    let start = 0, end = f.size - 1, code = 200;
    const headers = { 'content-type': mime[f.format], 'accept-ranges': 'bytes', 'cache-control': 'private, no-store',
      'content-disposition': `${attachment ? 'attachment' : 'inline'}; filename="xparse-${f.id}.${f.format}"` };
    if (req.headers.range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
      if (m) {
        if (m[1]) start = Number(m[1]);
        else start = Math.max(0, f.size - Number(m[2]));
        if (m[1] && m[2]) end = Math.min(end, Number(m[2]));
      }
      if (!m || (!m[1] && !m[2]) || start > end || start >= f.size) return res.writeHead(416,
        { 'content-range': `bytes */${f.size}` }).end();
      headers['content-range'] = `bytes ${start}-${end}/${f.size}`; code = 206;
    }
    headers['content-length'] = end - start + 1;
    if (req.method === 'HEAD') return res.writeHead(code, headers).end();
    downloads.set(ip, (downloads.get(ip) ?? 0) + 1);
    const release = cache.hold(f.post);
    try {
      res.writeHead(code, headers);
      await pipeline(createReadStream(cache.path(f.id), { start, end }), res);
    } finally {
      release();
      if (downloads.get(ip) === 1) downloads.delete(ip);
      else downloads.set(ip, downloads.get(ip) - 1);
    }
  }

  const server = createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    const ip = String((trustProxy && req.headers['x-real-ip']) || req.socket.remoteAddress || '');
    try {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      const method = req.method;
      const read = method === 'GET' || method === 'HEAD';
      if (nativeCors(req, res, pathname)) return;
      if (read && pathname === '/android') {
        if (!apk) throw new Problem('Android 版暂未发布。', 404);
        return res.writeHead(302, { location: apk, 'cache-control': 'no-store' }).end();
      }
      if (read && staticFiles.has(pathname)) {
        const [data, type] = staticFiles.get(pathname);
        return res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' }).end(method === 'HEAD' ? undefined : data);
      }
      if (read && pathname === '/healthz') return send(res, 200, { ok: true });
      if (read && pathname === '/api/stats') return send(res, 200, cache.stats());
      if (method === 'POST' && pathname === '/api/parse') {
        rate(ip, 'parse', 12);
        const { url } = await body(req);
        return send(res, 200, state(submit(parseLink(typeof url === 'string' ? url : ''), false, true)));
      }
      const detailsRoute = /^\/api\/details\/(\d{1,20})$/.exec(pathname);
      if (read && detailsRoute) {
        rate(ip, 'details', 12);
        const id = detailsRoute[1];
        const post = cache.latest(id);
        if (!post) throw new Problem('请先解析帖子。', 404);
        const old = cache.getDetails(id);
        if (old && Object.hasOwn(old, 'replyTo') && Object.hasOwn(old, 'quoteTo') &&
            cache.clock() - old.updatedAt < detailsTTL) return send(res, 200, old);
        if (!detailTasks.has(id)) {
          if (detailTasks.size >= 4) {
            if (old) return send(res, 200, { ...old, stale: true });
            throw new Problem('数据更新繁忙，请稍后重试。', 503);
          }
          const handle = /^[a-z0-9_]{1,15}$/i.test(post.handle ?? '') ? post.handle : undefined;
          detailTasks.set(id, Promise.resolve().then(async () => {
            const latest = await resolver({ id, handle }, { metadataOnly: true });
            if (!latest.details) throw new Problem('暂时无法获取帖子数据。');
            return cache.setDetails(id, latest.details);
          }).finally(() => detailTasks.delete(id)));
        }
        try {
          return send(res, 200, await detailTasks.get(id));
        } catch (e) {
          if (old) return send(res, 200, { ...old, stale: true });
          throw e;
        }
      }
      const quoteRoute = /^\/api\/quote\/(\d{1,20})$/.exec(pathname);
      if (method === 'POST' && quoteRoute) {
        rate(ip, 'quote', 24);
        const id = quoteRoute[1];
        if (!cache.latest(id)) throw new Problem('请先解析帖子。', 404);
        const target = cache.getDetails(id)?.quoteTo;
        if (!target || target.id === id) throw new Problem('找不到可解析的引用。', 404);
        return send(res, 200, state(submit(target)));
      }
      const replyRoute = /^\/api\/replies\/(\d{1,20})$/.exec(pathname);
      if (method === 'GET' && replyRoute) {
        const preview = searchParams.get('mode') === 'parent';
        rate(ip, preview ? 'parent-preview' : 'replies', preview ? 12 : 6);
        const id = replyRoute[1];
        if (!cache.latest(id)) throw new Problem('请先解析帖子。', 404);
        const first = cache.getDetails(id)?.replyTo;
        if (!first) return send(res, 200, { posts: [], truncated: null });
        const key = `${id}:${Number(preview)}`;
        if (!replyTasks.has(key)) {
          if (replyTasks.size >= 3) throw new Problem('回复链查询繁忙，请稍后重试。', 503);
          replyTasks.set(key, replyChain(id, first, preview ? 1 : 10).finally(() => replyTasks.delete(key)));
        }
        return send(res, 200, await replyTasks.get(key));
      }
      const route = /^\/(api\/job|api\/link|media|d)\/([A-Za-z0-9_-]{24})$/.exec(pathname);
      if (route) {
        const [, kind, id] = route;
        if (read && kind === 'api/job') {
          rate(ip, 'poll', 120);
          const job = jobs.get(id);
          if (job) return send(res, 200, state(job));
        }
        if (method === 'POST' && kind === 'api/link') {
          rate(ip, 'link', 30);
          const f = cache.file(id);
          if (f && f.expires - cache.clock() < cache.lease) {
            rate(ip, 'parse', 12);
            const refreshed = submit({ id: f.post.split(':')[0] }, true);
            return send(res, 202, state(refreshed));
          }
          const link = cache.link(id, token());
          return send(res, 200, { url: `${origin ?? ''}/d/${link.token}`, expires: link.expires });
        }
        if (read && (kind === 'media' || kind === 'd')) {
          rate(ip, 'download', 180);
          return await serve(req, res, kind === 'd' ? cache.shared(id) : cache.file(id),
            kind === 'd' || new URL(req.url, 'http://localhost').searchParams.has('download'), ip);
        }
      }
      throw new Problem('找不到此页面。', 404);
    } catch (e) {
      if (res.headersSent || res.destroyed) return res.destroy();
      send(res, e instanceof Problem ? e.status : 500, { error: e instanceof Problem ? e.message : '服务暂不可用。' });
    }
  });
  server.requestTimeout = 30_000;
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [id, job] of jobs) if (job.until <= now) jobs.delete(id);
    for (const [key, val] of limits) if (val.end <= now) limits.delete(key);
    try { cache.sweep(); } catch (e) { console.error('Cache cleanup failed:', e.code ?? e.name); }
  }, 30_000).unref();
  server.once('close', () => { clearInterval(timer); cache.db.close(); });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await createApp({ cacheOptions: { diskFloor: 5_000_000_000, ttl: 14 * DAY } });
  const host = process.env.HOST ?? '127.0.0.1', port = Number(process.env.PORT ?? 8080);
  server.listen(port, host, () => console.log(`XParse listening on ${host}:${port}`));
}
