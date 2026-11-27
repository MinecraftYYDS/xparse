export class Problem extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

export function parseLink(value) {
  try {
    const u = new URL(value.trim());
    const post = /^\/([a-z0-9_]{1,15})\/status\/(\d{1,20})(?:\/(?:photo|video)\/[1-9]\d*)?\/?$/i.exec(u.pathname);
    const web = /^\/i\/web\/status\/(\d{1,20})\/?$/.exec(u.pathname);
    if (u.protocol !== 'https:' || u.port || u.username || u.password ||
        !/^(?:(?:www|mobile)\.)?(x|twitter)\.com$/.test(u.hostname)) throw new Error();
    if (web) return { id: web[1] };
    if (post) return { handle: post[1], id: post[2] };
  } catch { /* show one validation message */ }
  throw new Problem('请输入有效的 X / Twitter 帖子链接。', 400);
}

export function cdnUrl(value, type) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.port || u.username || u.password ||
      (type === 'photo'
        ? u.hostname !== 'pbs.twimg.com' || !/^\/media\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]+)?$/.test(u.pathname)
        : u.hostname !== 'video.twimg.com' || !/^\/(?:amplify_video|ext_tw_video|tweet_video)\/[A-Za-z0-9_./-]+\.mp4$/.test(u.pathname))) {
    throw new Error('Unexpected media URL');
  }
  return u;
}

async function json(response) {
  if (!response.headers.get('content-type')?.includes('application/json') || !response.body) {
    await response.body?.cancel();
    throw new Error('Expected JSON');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 2_000_000) throw new Error('Oversized response');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

function normalize(data, id, vx, { metadataOnly, summaryOnly }) {
  const p = vx ? data : data.status;
  if (String(vx ? p?.tweetID : p?.id) !== id || typeof p?.text !== 'string' ||
      p.author?.protected || p.status === 'private') throw new Error('Missing post data');
  const rawDate = vx ? p.date_epoch : p.created_timestamp;
  const fallbackDate = vx ? p.date : p.created_at;
  const time = typeof rawDate === 'number' && rawDate > 0 ? rawDate * 1000 : Date.parse(fallbackDate);
  const counters = {
    likes: p.likes, replies: p.replies, reposts: vx ? p.retweets : p.reposts,
    views: vx ? (p.views ?? p.viewCount) : p.views, quotes: vx ? p.quoteCount : p.quotes,
    bookmarks: p.bookmarks
  };
  const parentId = vx ? p.replyingToID : p.replying_to?.status;
  const parentHandle = vx ? p.replyingTo : p.replying_to?.screen_name;
  const replyTo = typeof parentId === 'string' && /^\d{1,20}$/.test(parentId) && parentId !== id
    ? { id: parentId, handle: /^[a-z0-9_]{1,15}$/i.test(parentHandle ?? '') ? parentHandle : undefined }
    : null;
  const quote = vx ? p.qrt : p.quote;
  const quoteLink = vx ? p.qrtURL ?? quote?.tweetURL : quote?.url;
  let quoted;
  try { if (typeof quoteLink === 'string') quoted = parseLink(quoteLink); } catch {}
  const quoteId = vx ? quote?.tweetID ?? quoted?.id : quote?.id ?? quoted?.id;
  const quoteHandle = (vx ? quote?.user_screen_name : quote?.author?.screen_name) ?? quoted?.handle;
  const quoteTo = typeof quoteId === 'string' && /^\d{1,20}$/.test(quoteId)
    ? { id: quoteId, handle: /^[a-z0-9_]{1,15}$/i.test(quoteHandle ?? '') ? quoteHandle : undefined }
    : null;
  const details = {
    replyTo,
    quoteTo,
    createdAt: Number.isFinite(time) && time > 0 && time < 8.64e15 ? time : null,
    counts: Object.fromEntries(Object.entries(counters).flatMap(([key, value]) => {
      const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
      return Number.isSafeInteger(n) && n >= 0 ? [[key, n]] : [];
    }))
  };
  const post = { id, text: p.text, details, author: String(vx ? p.user_name ?? '' : p.author?.name ?? ''),
    handle: String(vx ? p.user_screen_name ?? '' : p.author?.screen_name ?? '') };
  const entries = vx ? p.media_extended : p.media?.all;
  if (metadataOnly) return { details };
  if (summaryOnly) return { ...post, hasMedia: Boolean(p.hasMedia ||
    (Array.isArray(entries) && entries.some(m => ['photo', 'image', 'video', 'gif'].includes(m?.type)))) };
  if (entries != null && !Array.isArray(entries)) throw new Error('Invalid media list');
  const media = [];
  for (const m of entries ?? []) {
    if (!['photo', 'image', 'video', 'gif'].includes(m.type)) continue;
    const type = m.type === 'image' ? 'photo' : m.type;
    media.push({ type, url: cdnUrl(m.url, type).href });
    if (media.length > 10) throw new Error('Too many attachments');
  }
  if ((vx && p.hasMedia && !media.length) || (!p.text && !media.length)) throw new Error('Empty result');
  return { ...post, media };
}

export function createResolver({ selfHosted, selfHostHeader = 'api.fxtwitter.com', fetcher = fetch } = {}) {
  const cooldown = new Map();
  return async ({ id, handle }, { metadataOnly = false, summaryOnly = false, signal } = {}) => {
    const candidates = [
      { url: `https://api.fxtwitter.com/2/status/${id}`, name: 'fx' },
      ...(selfHosted ? [{ url: new URL(`/2/status/${id}`, selfHosted).href,
        name: 'local', headers: { host: selfHostHeader } }] : []),
      ...(handle ? [{ url: `https://api.vxtwitter.com/${handle}/status/${id}`, name: 'vx', vx: true }] : []),
    ];
    let notFound = false;
    for (const source of candidates) {
      signal?.throwIfAborted();
      if ((cooldown.get(source.name) ?? 0) > Date.now()) continue;
      try {
        const timeout = AbortSignal.timeout(6500);
        const r = await fetcher(source.url, { headers: source.headers, redirect: 'error',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
        if ([429, 503].includes(r.status)) {
          const delay = Number(r.headers.get('retry-after')) || 30;
          cooldown.set(source.name, Date.now() + Math.max(5, Math.min(delay, 300)) * 1000);
        }
        const d = await json(r);
        if (d.message === 'PRIVATE_TWEET' || d.message === 'DELETED_TWEET') {
          throw new Problem('帖子为私密内容或已删除。', 404);
        }
        if (r.status === 404 || d.code === 404) notFound = true;
        if (!r.ok || (!source.vx && d.code !== 200)) continue;
        return normalize(d, id, source.vx, { metadataOnly, summaryOnly });
      } catch (e) {
        if (e instanceof Problem) throw e;
      }
    }
    throw notFound ? new Problem('找不到这条公开帖子。', 404)
      : new Problem('解析来源暂不可用，请稍后再试。');
  };
}
