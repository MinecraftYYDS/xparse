const el = id => document.getElementById(id);
try { document.documentElement.dataset.theme = localStorage.getItem('theme') === 'dark' ? 'dark' : 'light'; } catch {}
const number = new Intl.NumberFormat('zh-CN');
const volume = bytes => {
  const gb = bytes / 1e9;
  return gb >= 0.01 || !bytes ? `${number.format(gb)} GB` : `${number.format(Math.round(bytes / 1000))} KB`;
};
try {
  const response = await fetch('/api/stats');
  if (!response.ok) throw new Error();
  const { cacheBytes, cacheLimit, total, today, date } = await response.json();
  el('stats-cache').textContent = `${volume(cacheBytes)} / ${volume(cacheLimit)}`;
  el('stats-capacity').value = cacheBytes / cacheLimit * 100;
  el('stats-total').textContent = number.format(total);
  el('stats-today').textContent = number.format(today);
  el('stats-status').textContent = `${date} · 北京时间`;
} catch { el('stats-status').textContent = '暂时无法读取统计，请刷新重试。'; }
