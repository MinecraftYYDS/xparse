import { androidWebOrigin, autoPost, bookmarkCode, publicOrigin, publicShareUrl, sharedPost } from './entry.js';

const el = (id) => document.getElementById(id);
const android = location.origin === androidWebOrigin;
const native = android ? window.XParseNative : null;
const site = android ? publicOrigin : location.origin;
const endpoint = path => android ? `${site}${path}` : path;
function nativeMessage(type, value) {
  if (!native) throw new Error('当前 Android 系统 WebView 不支持此 App，请更新后重试。');
  native.postMessage(JSON.stringify({ type, value }));
}
const theme = el('theme');
function setTheme(value) {
  document.documentElement.dataset.theme = value;
  theme.textContent = value === 'dark' ? '切换亮色' : '切换暗色';
  theme.setAttribute('aria-pressed', String(value === 'dark'));
}
try { setTheme(localStorage.getItem('theme') === 'dark' ? 'dark' : 'light'); } catch { setTheme('light'); }
theme.onclick = () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  setTheme(next);
  try { localStorage.setItem('theme', next); } catch { /* optional */ }
};

const stages = { queued: '排队中', reading: '读取帖子', downloading: '下载媒体', converting: '转换 GIF', done: '完成' };
let current = 0;
async function api(path, body) {
  let r;
  try {
    r = await fetch(endpoint(path), body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
  } catch { throw new Error('无法连接 XParse 服务，请检查网络后重试。'); }
  const data = await r.json();
  if (!r.ok) throw new Error(data.error ?? '服务暂不可用。');
  return data;
}
async function wait(data, seq, inlineStatus) {
  while (seq === current) {
    if (data.stage === 'error') throw new Error(data.error);
    if (inlineStatus) {
      if (!inlineStatus.isConnected) return;
      if (data.stage === 'done') return data.result;
      inlineStatus.textContent = `${stages[data.stage] ?? '处理中'}${data.percent != null ? ` · ${data.percent}%` : ''}`;
      await new Promise(r => setTimeout(r, 1000));
      if (seq !== current || !inlineStatus.isConnected) return;
      data = await api(`/api/job/${data.id}`);
      continue;
    }
    el('progress').hidden = false;
    const label = data.stage === 'done' ? '解析完成' : `${stages[data.stage] ?? ''}${data.total ? ` · ${data.item}/${data.total}` : ''}`;
    if (el('stage').textContent !== label) el('stage').textContent = label;
    el('progress-value').textContent = data.stage === 'done' ? '完成' : data.percent != null ? `${data.percent}%` : '进行中';
    el('progress').dataset.stage = data.stage;
    if (data.stage === 'done') el('bar').value = 100;
    else if (data.percent == null) el('bar').removeAttribute('value');
    else el('bar').value = data.percent;
    const steps = ['reading', 'downloading', 'converting', 'done'];
    for (const node of el('progress-steps').children) {
      const step = node.dataset.step;
      if (step === 'converting' && data.stage === step) node.hidden = false;
      if (step === data.stage) node.setAttribute('aria-current', 'step');
      else node.removeAttribute('aria-current');
      node.classList.toggle('done-step', steps.indexOf(step) < steps.indexOf(data.stage));
    }
    if (data.stage === 'done') return data.result;
    await new Promise(r => setTimeout(r, 1000));
    if (seq !== current) return;
    data = await api(`/api/job/${data.id}`);
  }
}
function error(message) {
  el('error').textContent = message;
  el('error').hidden = !message;
}
async function copy(value, btn, label) {
  if (android) nativeMessage('copy', value);
  else await navigator.clipboard.writeText(value);
  btn.textContent = label;
}
const countLabels = { likes: '点赞', replies: '回复', reposts: '转发', views: '浏览', quotes: '引用', bookmarks: '收藏' };
const number = new Intl.NumberFormat('zh-CN');
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
let rendered = 0;
function postUrl({ id, handle }) {
  return `https://x.com/${/^[a-z0-9_]{1,15}$/i.test(handle ?? '') ? handle : 'i/web'}/status/${id}`;
}
function parseUrl(post) {
  return `/autoparse?xurl=${encodeURIComponent(postUrl(post))}`;
}
function linkPostCard(card, name, post) {
  const href = parseUrl(post);
  const link = document.createElement('a');
  link.className = 'post-parse-link';
  link.href = href;
  link.title = '单独解析这条帖子';
  link.setAttribute('aria-label', `单独解析：${name.textContent}`);
  link.append(name);
  card.classList.add('post-clickable');
  card.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
        event.target.closest('.post-clickable') !== card ||
        event.target.closest('a, button, video, audio, input, label, select, textarea, summary, [contenteditable], [role=button]')) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.containsNode(card, true)) return;
    location.assign(href);
  });
  return link;
}
function setupQuote(result, details, seq, view) {
  const section = el('quote-context');
  const active = () => seq === current && view === rendered;
  const seen = new Set([result.id]);
  section.replaceChildren();
  section.hidden = !details?.quoteTo;
  if (section.hidden) return;

  function level(container, source, target, depth) {
    const status = document.createElement('p');
    status.className = 'quote-status'; status.setAttribute('role', 'status');
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'soft'; button.textContent = '解析嵌套引用';
    container.append(status, button);
    status.hidden = true;
    button.hidden = depth === 1;
    if (depth > 10 || seen.has(target.id)) {
      button.hidden = false; button.remove();
      status.hidden = false;
      status.textContent = depth > 10 ? '已达到 10 层引用上限。' : '发现重复引用，已停止展开。';
      return;
    }
    async function load() {
      button.disabled = true; status.hidden = false; status.textContent = '正在解析引用…';
      try {
        const initial = await api(`/api/quote/${source}`, {});
        const post = await wait(initial, seq, status);
        if (!post || !active() || !status.isConnected) return;
        if (post.id !== target.id || seen.has(post.id)) throw new Error('引用关系已变化，或出现重复引用。');
        seen.add(post.id);
        status.remove(); button.remove();
        const card = document.createElement('article'); card.className = 'quote-card';
        const label = document.createElement('div'); label.className = 'eyebrow'; label.textContent = `引用 · 第 ${depth} 层`;
        const name = document.createElement('strong');
        name.textContent = post.author || (post.handle ? `@${post.handle}` : '公开帖子');
        const link = document.createElement('a');
        link.href = postUrl(post); if (!android) link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = '查看原帖 ↗';
        const text = document.createElement('p');
        text.className = 'reply-text'; text.textContent = post.text;
        card.append(label, linkPostCard(card, name, post), link, text);
        const media = document.createElement('div'); media.className = 'media-grid';
        const paint = value => media.replaceChildren(...mediaTiles(value, { onUpdate: paint }));
        if (post.media.length) { paint(post); card.append(media); }
        container.append(card);
        let info = post.details;
        if (!info || !Object.hasOwn(info, 'quoteTo')) {
          try { info = await api(`/api/details/${post.id}`); } catch {}
        }
        if (!active() || !card.isConnected || !info?.quoteTo) return;
        const nested = document.createElement('div');
        nested.className = 'quote-nested';
        card.append(nested);
        level(nested, post.id, info.quoteTo, depth + 1);
      } catch {
        if (!active() || !status.isConnected) return;
        status.textContent = '引用暂不可用，可能已删除、设为私密或上游请求失败。';
        button.hidden = false; button.textContent = depth === 1 ? '重试解析引用' : '解析嵌套引用';
      } finally { button.disabled = false; }
    }
    button.onclick = load;
    if (depth === 1) void load();
  }
  level(section, result.id, details.quoteTo, 1);
}
function renderDetails(details) {
  const date = el('post-date');
  date.hidden = !details?.createdAt;
  if (!date.hidden) {
    date.dateTime = new Date(details.createdAt).toISOString();
    date.textContent = `发布于 ${dateTime.format(details.createdAt)}`;
  }
  const counts = el('post-counts');
  counts.replaceChildren();
  for (const [key, label] of Object.entries(countLabels)) {
    const value = details?.counts?.[key];
    if (typeof value !== 'number') continue;
    const item = document.createElement('div');
    const term = document.createElement('dt'), display = document.createElement('dd');
    term.textContent = label;
    display.textContent = number.format(value);
    item.append(term, display);
    counts.append(item);
  }
  counts.hidden = !counts.childElementCount;
  const updated = el('post-updated');
  updated.hidden = counts.hidden || !details?.updatedAt;
  if (!updated.hidden) updated.textContent = `数据获取于 ${dateTime.format(details.updatedAt)}${details.stale ? ' · 暂未更新' : ''}`;
}
function setupReplies(result, details, seq, view) {
  const section = el('reply-context');
  const parent = el('reply-parent'), chain = el('reply-chain');
  const list = el('reply-posts'), status = el('reply-status');
  if (!details?.replyTo) { section.hidden = true; return; }
  section.hidden = false;
  const active = () => seq === current && view === rendered;
  let requestId = 0, expanded = false, direct;
  const message = (text) => { status.textContent = text; status.hidden = !text; };
  async function full(post) {
    return wait(await api('/api/parse', { url: postUrl(post) }), seq);
  }
  function row(post, expanded) {
    const item = document.createElement('li');
    item.className = 'reply-post';
    const avatar = document.createElement('span');
    avatar.className = 'reply-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = [...(post.author || post.handle || '?').trim()][0]?.toUpperCase() || '?';
    const name = document.createElement('strong');
    name.textContent = [post.author, post.handle && `@${post.handle}`].filter(Boolean).join(' · ') || '公开帖子';
    const meta = document.createElement('div');
    meta.className = 'reply-meta';
    const link = document.createElement('a');
    link.href = postUrl(post); if (!android) link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.textContent = post.id === result.id ? '当前帖子 ↗' : '查看原帖 ↗';
    if (post.details?.createdAt) meta.append(`${dateTime.format(post.details.createdAt)} · `);
    meta.append(link);
    const text = document.createElement('p');
    text.className = 'reply-text'; text.textContent = post.text;
    item.append(avatar, linkPostCard(item, name, post), meta, text);
    if (expanded && post.details?.counts) {
      const metrics = document.createElement('div');
      metrics.className = 'reply-meta';
      metrics.textContent = Object.entries(countLabels)
        .filter(([key]) => typeof post.details.counts[key] === 'number')
        .map(([key, label]) => `${label} ${number.format(post.details.counts[key])}`).join(' · ');
      if (metrics.textContent) item.append(metrics);
    }
    if (expanded && post.media?.length) {
      const media = document.createElement('div');
      media.className = 'media-grid';
      media.append(...mediaTiles(post, { onUpdate: updated => item.replaceWith(row(updated, true)) }));
      item.append(media);
    } else if (!expanded && post.hasMedia && post.id !== result.id) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'soft'; button.textContent = '加载这条帖子的媒体';
      button.onclick = async () => {
        button.disabled = true;
        message('正在解析这条帖子…');
        try {
          const updated = await full(post);
          if (active() && item.isConnected && updated) { item.replaceWith(row(updated, true)); message(''); }
        } catch (e) { if (active() && item.isConnected) message(e.message); }
        finally { button.disabled = false; }
      };
      item.append(button);
    }
    return item;
  }
  function paint(posts) {
    list.replaceChildren(...posts.map(post => row(post, post === direct && Boolean(direct?.media))));
    list.hidden = !posts.length;
    el('current-post').classList.toggle('connected-post', Boolean(posts.length));
  }
  async function open(isChain) {
    const request = ++requestId;
    parent.disabled = chain.disabled = true;
    message(isChain ? '正在查找回复上下文…' : '正在解析被回复帖…');
    try {
      const data = isChain ? await api(`/api/replies/${result.id}`) : await full(details.replyTo);
      if (!active() || request !== requestId || !data) return;
      if (isChain) {
        direct ??= data.posts.at(-1)?.id === details.replyTo.id ? data.posts.at(-1) : undefined;
        paint(data.posts.length ? data.posts.map(post => post.id === direct?.id ? direct : post) : direct ? [direct] : []);
        expanded = true;
        chain.textContent = '收起回复链';
        chain.setAttribute('aria-expanded', 'true');
        message(data.truncated === 'limit' ? '已到显示上限：仅展示最近的 10 条上文。'
          : data.truncated ? '↳ 更早的帖子不可用，以下是已找到的对话。' : '');
      } else {
        direct = data;
        paint([direct]);
        expanded = false;
        chain.textContent = '展开回复链';
        chain.setAttribute('aria-expanded', 'false');
        message('');
      }
    } catch (e) { if (active() && request === requestId) message(e.message); }
    finally { if (active() && request === requestId) parent.disabled = chain.disabled = false; }
  }
  parent.disabled = chain.disabled = false;
  parent.onclick = () => open(false);
  chain.textContent = '展开回复链';
  chain.setAttribute('aria-expanded', 'false');
  chain.onclick = () => {
    if (!expanded) return open(true);
    expanded = false;
    chain.textContent = '展开回复链';
    chain.setAttribute('aria-expanded', 'false');
    paint(direct ? [direct] : []);
    message('');
  };
  const preview = requestId;
  void api(`/api/replies/${result.id}?mode=parent`).then(data => {
    if (!active() || preview !== requestId) return;
    direct = data.posts[0];
    if (direct) paint([direct]);
    else if (data.truncated) message('直接被回复的帖子暂不可用。');
  }).catch(() => {});
}
function show(result) {
  const view = ++rendered, seq = current;
  el('result').hidden = false;
  el('author').textContent = result.author || '公开帖子';
  el('handle').textContent = result.handle ? `@${result.handle}` : '';
  el('text').textContent = result.text;
  el('post-link').href = postUrl(result);
  el('reply-posts').replaceChildren();
  el('reply-posts').hidden = el('reply-status').hidden = true;
  el('current-post').classList.remove('connected-post');
  el('result-label').textContent = result.details?.replyTo ? '当前回复' : '解析结果';
  renderDetails(result.details);
  setupReplies(result, result.details, seq, view);
  setupQuote(result, result.details, seq, view);
  if (!result.details || !Object.hasOwn(result.details, 'replyTo') || !Object.hasOwn(result.details, 'quoteTo') ||
      Date.now() - result.details.updatedAt >= 600_000) {
    void api(`/api/details/${result.id}`).then(details => {
      if (seq === current && view === rendered) {
        renderDetails(details);
        el('result-label').textContent = details.replyTo ? '当前回复' : '解析结果';
        if (details.replyTo?.id !== result.details?.replyTo?.id) setupReplies(result, details, seq, view);
        if (details.quoteTo?.id !== result.details?.quoteTo?.id) setupQuote(result, details, seq, view);
      }
    }).catch(() => {
      if (seq === current && view === rendered && result.details) renderDetails({ ...result.details, stale: true });
    });
  }
  el('copy-text').hidden = !result.text;
  el('copy-text').textContent = '复制正文';
  el('copy-text').onclick = async () => {
    try { await copy(result.text, el('copy-text'), '已复制'); }
    catch { error('无法自动复制，可手动选中正文。'); }
  };
  el('media').replaceChildren(...mediaTiles(result, { onUpdate: show }));
}
function mediaTiles(result, { onUpdate }) {
  return result.media.map((file, index) => {
    const tile = document.createElement('section');
    tile.className = 'tile';
    const preview = document.createElement(file.type === 'photo' ? 'img' : 'video');
    const photo = file.type === 'photo';
    const size = () => {
      const width = photo ? preview.naturalWidth : preview.videoWidth;
      const height = photo ? preview.naturalHeight : preview.videoHeight;
      if (!width || !height) return;
      tile.classList.toggle('tile-wide', width / height >= 2);
      tile.classList.toggle('tile-portrait', width < height);
    };
    if (photo) { preview.alt = `帖子图片 ${index + 1}`; preview.loading = 'lazy'; }
    else { preview.controls = true; preview.preload = 'metadata'; preview.playsInline = true; preview.loop = file.type === 'gif'; }
    preview.addEventListener(photo ? 'load' : 'loadedmetadata', size);
    preview.src = endpoint(`/media/${file.preview}`);
    const actions = document.createElement('div');
    actions.className = 'actions';
    const download = document.createElement('a');
    download.href = endpoint(`/media/${file.download}?download`);
    download.textContent = `下载 ${file.format.toUpperCase()}`;
    download.className = 'button';
    if (android) download.onclick = event => {
      event.preventDefault();
      try { nativeMessage('download', { url: download.href, format: file.format }); }
      catch (e) { error(e.message); }
    };
    const share = document.createElement('button');
    share.className = 'soft'; share.textContent = '复制分享链接';
    share.onclick = async () => {
      share.disabled = true;
      const seq = current;
      try {
        error('');
        let link = await api(`/api/link/${file.download}`, {});
        if (link.stage) {
          const updated = await wait(link, seq);
          if (!updated || current !== seq) return;
          const entry = updated.media[index];
          if (!entry || entry.type !== file.type || entry.format !== file.format) {
            onUpdate(updated); throw new Error('帖子媒体已变化，请从最新结果重新分享。');
          }
          link = await api(`/api/link/${entry.download}`, {});
        }
        const url = android ? publicShareUrl(link.url, site) : new URL(link.url, site).href;
        try { await copy(url, share, '已复制 · 至少 24 小时'); }
        catch {
          const field = document.createElement('input');
          field.value = url; field.readOnly = true; field.setAttribute('aria-label', '分享链接');
          actions.append(field); field.select();
        }
      } catch (e) { if (seq === current) error(e.message); }
      finally { share.disabled = false; }
    };
    actions.append(download, share);
    const footer = document.createElement('div');
    footer.className = 'tile-footer';
    footer.append(actions);
    tile.append(preview, footer);
    if (file.warning) {
      const note = document.createElement('p');
      note.className = 'warning'; note.textContent = file.warning; footer.append(note);
    }
    return tile;
  });
}
async function startParse(url) {
  const seq = ++current;
  error('');
  el('result').hidden = true;
  el('progress').hidden = true;
  el('parse').disabled = true;
  el('progress-steps').querySelector('[data-step=converting]').hidden = true;
  try {
    const initial = await api('/api/parse', { url });
    const result = await wait(initial, seq);
    if (result) {
      const url = parseUrl(result);
      if (location.pathname + location.search !== url) history.replaceState(history.state, '', url);
      show(result);
    }
  } catch (e) { if (seq === current) { error(e.message); el('progress').hidden = true; } }
  finally { if (seq === current) el('parse').disabled = false; }
}
el('form').onsubmit = event => {
  event.preventDefault();
  void startParse(el('url').value);
};

const bookmark = el('bookmark');
const script = bookmarkCode(location.origin).replace(/\r?\n/g, '');
const mobile = navigator.userAgentData?.mobile || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
el('bookmark-help').hidden = android || Boolean(mobile);
if (!android) bookmark.href = script;
function bookmarkMessage(text) {
  el('bookmark-status').hidden = false;
  el('bookmark-status').textContent = text;
}
bookmark.onclick = event => {
  event.preventDefault();
  bookmarkMessage('请拖到书签栏，不要在本站直接点击运行。');
};
el('bookmark-copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(script);
    bookmarkMessage('已复制。新建书签，名称填「点我𝕏解析」，网址粘贴脚本（保留 javascript: 开头）。');
  } catch { bookmarkMessage('无法复制，请用拖动方式添加。'); }
};
if (android) {
  for (const node of document.querySelectorAll('[data-web-only]')) node.hidden = true;
  el('post-link').removeAttribute('target');
  const stats = document.querySelector('footer a[href="/stats"]');
  if (stats) stats.href = `${site}/stats`;
  if (native) {
    native.onmessage = ({ data }) => {
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (message?.type !== 'share') return;
      nativeMessage('share-received', message.id);
      const url = sharedPost(message.text);
      if (!url) { error('分享内容中没有有效的公开 X 帖子链接。'); return; }
      el('url').value = url;
      void startParse(url);
    };
    nativeMessage('ready');
  } else error('当前 Android 系统 WebView 不支持 App 分享或下载，请更新后重试。');
}
if (location.pathname === '/autoparse') {
  const url = autoPost(location.search);
  if (url) {
    el('url').value = url;
    void startParse(url);
  } else error('自动解析链接无效，请输入公开的 X 帖子链接。');
}
