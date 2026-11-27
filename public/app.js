const el = (id) => document.getElementById(id);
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
  const r = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error ?? '服务暂不可用。');
  return data;
}
async function wait(data, seq) {
  while (seq === current) {
    if (data.stage === 'error') throw new Error(data.error);
    el('progress').hidden = false;
    el('stage').textContent = `${stages[data.stage] ?? ''}${data.total ? ` · ${data.item}/${data.total}` : ''}${data.percent != null ? ` · ${data.percent}%` : ''}`;
    if (data.percent == null) el('bar').removeAttribute('value');
    else el('bar').value = data.percent;
    if (data.stage === 'done') return data.result;
    await new Promise(r => setTimeout(r, 1000));
    data = await api(`/api/job/${data.id}`);
  }
}
function error(message) {
  el('error').textContent = message;
  el('error').hidden = !message;
}
async function copy(value, btn, label) {
  await navigator.clipboard.writeText(value);
  btn.textContent = label;
}
const countLabels = { likes: '点赞', replies: '回复', reposts: '转发', views: '浏览', quotes: '引用', bookmarks: '收藏' };
const number = new Intl.NumberFormat('zh-CN');
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
let rendered = 0;
function postUrl({ id, handle }) {
  return `https://x.com/${/^[a-z0-9_]{1,15}$/i.test(handle ?? '') ? handle : 'i/web'}/status/${id}`;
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
  const message = (text) => { status.textContent = text; status.hidden = !text; };
  async function full(post) {
    return wait(await api('/api/parse', { url: postUrl(post) }), seq);
  }
  function row(post, expanded) {
    const item = document.createElement('li');
    item.className = 'reply-post';
    if (post.id === result.id) item.setAttribute('aria-current', 'true');
    const name = document.createElement('strong');
    name.textContent = [post.author, post.handle && `@${post.handle}`].filter(Boolean).join(' · ') || '公开帖子';
    const meta = document.createElement('div');
    meta.className = 'reply-meta';
    const link = document.createElement('a');
    link.href = postUrl(post); link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.textContent = post.id === result.id ? '当前帖子 ↗' : '查看原帖 ↗';
    if (post.details?.createdAt) meta.append(`${dateTime.format(post.details.createdAt)} · `);
    meta.append(link);
    const text = document.createElement('p');
    text.className = 'reply-text'; text.textContent = post.text;
    item.append(name, meta, text);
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
      media.className = 'reply-media';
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
  async function open(isChain) {
    parent.disabled = chain.disabled = true;
    list.hidden = true; list.replaceChildren();
    message(isChain ? '正在查找回复上下文…' : '正在解析被回复帖…');
    try {
      const data = isChain ? await api(`/api/replies/${result.id}`) : await full(details.replyTo);
      if (!active() || !data) return;
      const posts = isChain ? [...data.posts, { ...result, details }] : [data];
      list.replaceChildren(...posts.map(post => row(post, !isChain)));
      list.hidden = false;
      if (isChain) {
        const warning = data.truncated === 'limit' ? '最多显示向上的 10 条回复。'
          : data.truncated ? '部分较早的帖子不可用，已保留查到的内容。' : '';
        message(warning);
      } else message('');
    } catch (e) { if (active()) message(e.message); }
    finally { if (active()) parent.disabled = chain.disabled = false; }
  }
  parent.disabled = chain.disabled = false;
  parent.onclick = () => open(false);
  chain.onclick = () => open(true);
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
  renderDetails(result.details);
  setupReplies(result, result.details, seq, view);
  if (!result.details || !Object.hasOwn(result.details, 'replyTo') || Date.now() - result.details.updatedAt >= 600_000) {
    void api(`/api/details/${result.id}`).then(details => {
      if (seq === current && view === rendered) {
        renderDetails(details);
        if (details.replyTo?.id !== result.details?.replyTo?.id) setupReplies(result, details, seq, view);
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
    preview.src = `/media/${file.preview}`;
    if (file.type === 'photo') { preview.alt = `帖子图片 ${index + 1}`; preview.loading = 'lazy'; }
    else { preview.controls = true; preview.preload = 'metadata'; preview.playsInline = true; preview.loop = file.type === 'gif'; }
    const actions = document.createElement('div');
    actions.className = 'actions';
    const download = document.createElement('a');
    download.href = `/media/${file.download}?download`;
    download.textContent = `下载 ${file.format.toUpperCase()}`;
    download.className = 'button';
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
        const url = new URL(link.url, location.origin).href;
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
    tile.append(preview, actions);
    if (file.warning) {
      const note = document.createElement('p');
      note.className = 'warning'; note.textContent = file.warning; tile.append(note);
    }
    return tile;
  });
}
el('form').onsubmit = async (e) => {
  e.preventDefault();
  const seq = ++current;
  error('');
  el('result').hidden = true;
  el('parse').disabled = true;
  try {
    const initial = await api('/api/parse', { url: el('url').value });
    const result = await wait(initial, seq);
    if (result) show(result);
  } catch (e) { error(e.message); el('progress').hidden = true; }
  finally { el('parse').disabled = false; }
};
