export function xPostUrl(value, short = false) {
  try {
    let input = value?.trim();
    if (!input || input.length > 2048) return null;
    if (short && /^(?:[a-z0-9_]{1,15}|i\/web)\/status\//i.test(input)) input = `https://x.com/${input}`;
    if (/^(?:(?:www|mobile)\.)?(?:x|twitter)\.com\//i.test(input)) input = `https://${input}`;
    const u = new URL(input);
    if (u.protocol !== 'https:' || u.port || u.username || u.password ||
        !/^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(u.hostname)) return null;
    const post = /^\/((?:[a-z0-9_]{1,15}|i\/web)\/status\/\d{1,20})(?:\/(?:photo|video)\/[1-9]\d*)?\/?$/i.exec(u.pathname);
    return post ? `https://x.com/${post[1]}` : null;
  } catch { return null; }
}

export function autoPost(search) {
  const query = new URLSearchParams(search);
  return query.has('xurl') ? xPostUrl(query.get('xurl')) : xPostUrl(query.get('url'), true);
}

export const androidWebOrigin = 'https://appassets.androidplatform.net';
export const publicOrigin = 'https://xparse.awacat.cc';

export function sharedPost(text) {
  if (typeof text !== 'string') return null;
  return xPostUrl(text) ?? Array.from(text.slice(0, 8192).matchAll(
    /(?:^|[\s(（\[【<「『"'“‘：])((?:https:\/\/)?(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/[^\s<>"'“”‘’）】」』，。！？、]+)(?=$|[\s<>"'“”‘’）】」』，。！？、])/gi),
  ([, candidate]) => xPostUrl(candidate.replace(/[)\].,!?;:]+$/, ''))).find(Boolean) ?? null;
}

export function publicShareUrl(value, base) {
  const url = new URL(value, base);
  if (url.origin !== base || url.username || url.password || !/^\/d\/[\w-]{24}$/.test(url.pathname) ||
      url.search || url.hash) throw new Error('分享链接无效。');
  return url.href;
}

export function bookmarkCode(origin) {
  return `javascript:void(function(){const post=(${xPostUrl.toString()})(location.href);if(!post){alert('请先在 𝕏 打开一条帖子，再点书签。');return;}window.open(${JSON.stringify(`${origin}/autoparse?xurl=`)}+encodeURIComponent(post),'_blank','noopener,noreferrer');}());`;
}
