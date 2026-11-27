import { createWriteStream } from 'node:fs';
import { open, rm, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { cdnUrl, Problem } from './providers.js';

const types = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/avif': 'avif', 'video/mp4': 'mp4'
};

const proxies = new Map();
export async function download(item, path, max, proxy, onProgress, fetcher = undiciFetch,
  relay = process.env.MEDIA_RELAY_URL) {
  const u = cdnUrl(item.url, item.type);
  const target = relay ? new URL(`/${item.type === 'photo' ? 'image' : 'video'}${u.pathname}${u.search}`, relay) : u;
  if (!relay && proxy && !proxies.has(proxy)) proxies.set(proxy, new ProxyAgent(proxy));
  const res = await fetcher(target, { signal: AbortSignal.timeout(45_000), redirect: 'error',
    headers: { 'accept-encoding': 'identity' }, dispatcher: relay ? undefined : proxies.get(proxy) });
  const format = types[res.headers.get('content-type')?.split(';')[0]];
  const total = Number(res.headers.get('content-length')) || null;
  if (!res.ok || !res.body || !format || (item.type !== 'photo') !== (format === 'mp4') || total > max) {
    await res.body?.cancel();
    throw new Problem(total > max ? '媒体超出单文件大小限制。' : '媒体下载失败。');
  }
  let bytes = 0;
  await pipeline(Readable.fromWeb(res.body), new Transform({
    transform(chunk, _, cb) {
      bytes += chunk.length;
      if (bytes > max) return cb(new Problem('媒体超出单文件大小限制。'));
      onProgress(total ? Math.min(100, Math.floor(bytes / total * 100)) : null);
      cb(null, chunk);
    }
  }), createWriteStream(path, { flags: 'wx' }));
  if (!bytes || (total && total !== bytes)) throw new Problem('媒体下载不完整。');
  return { size: bytes, format };
}

export async function convertGif(input, output, max, { ffmpeg = 'ffmpeg' } = {}) {
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-filter_complex_threads', '1',
        '-protocol_whitelist', 'file', '-threads', '1', '-i', input, '-an',
        '-filter_complex', 'fps=12,scale=min(480\\,iw):-2:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse',
        '-loop', '0', '-threads', '1', '-fs', String(max), '-f', 'gif', '-n', output
      ], { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => child.kill('SIGKILL'), 35_000);
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error('FFmpeg failed'));
      });
    });
    const { size } = await stat(output);
    // FFmpeg's -fs can stop early with a successful exit.
    if (size < 15 || size >= max - 1024) throw new Error('GIF exceeds output limit');
    const fd = await open(output);
    try {
      const header = Buffer.alloc(6);
      const tail = Buffer.alloc(1);
      await fd.read(header, 0, 6, 0);
      await fd.read(tail, 0, 1, size - 1);
      if (!/^GIF8[79]a$/.test(header.toString()) || tail[0] !== 0x3b) throw new Error('Invalid GIF');
    } finally { await fd.close(); }
    return { size, format: 'gif' };
  } catch (err) {
    await rm(output, { force: true });
    throw err;
  }
}
