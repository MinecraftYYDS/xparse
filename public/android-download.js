const downloadPath = '/android';

export function downloadDevice({ userAgent = '', userAgentData } = {}, native = false) {
  if (native || /iPhone|iPad|iPod|Macintosh|Mac OS X|\bwv\b|\bWebView\b|MicroMessenger|WeChat|QQ\/|MQQBrowser|FBAN|FBAV|Instagram|Line\/|Twitter|TikTok|Bytedance|Snapchat|LinkedInApp|Discord|Telegram|GSA\/|Electron/i.test(userAgent)) return null;
  const platform = userAgentData?.platform;
  if (/\bAndroid\b/i.test(userAgent) && /\bMobile\b/i.test(userAgent) &&
      (!platform || platform === 'Android') && userAgentData?.mobile !== false &&
      /\b(?:Chrome|Firefox|SamsungBrowser|EdgA|OPR)\//i.test(userAgent) && !/\bVersion\//i.test(userAgent)) return 'android';
  if (/\bWindows NT\b/i.test(userAgent) && !/\b(?:Mobile|Android|Phone)\b/i.test(userAgent) &&
      (!platform || platform === 'Windows') && userAgentData?.mobile !== true &&
      /\b(?:Chrome|Firefox|Edg|OPR)\//i.test(userAgent)) return 'windows';
  return null;
}

export function initAndroidDownload(doc, nav, native = false) {
  const root = doc.getElementById('android-release');
  if (root?.dataset.androidRelease !== 'on') return;
  const device = downloadDevice(nav, native);
  if (!device) return;
  if (device === 'android') {
    const apk = doc.getElementById('android-apk');
    apk.href = downloadPath;
    apk.hidden = false;
  } else {
    const button = doc.getElementById('android-qr-button');
    const panel = doc.getElementById('android-qr-panel');
    const qr = doc.getElementById('android-qr-code');
    doc.getElementById('android-download-page').href = downloadPath;
    let hovering = false, focused = false, pinned = false;
    function render() {
      const open = hovering || focused || pinned;
      if (open && !qr.hasAttribute('src')) qr.src = '/android-qr.svg';
      panel.hidden = !open;
      button.setAttribute('aria-expanded', String(open));
    }
    function dismiss() {
      hovering = focused = pinned = false;
      render();
    }
    root.addEventListener('pointerenter', event => {
      if (event.pointerType === 'mouse') { hovering = true; render(); }
    });
    root.addEventListener('pointerleave', event => {
      if (event.pointerType === 'mouse') { hovering = false; render(); }
    });
    root.addEventListener('focusin', event => {
      if (event.target.matches(':focus-visible')) { focused = true; render(); }
    });
    root.addEventListener('focusout', event => {
      if (!root.contains(event.relatedTarget)) { focused = false; render(); }
    });
    button.addEventListener('click', () => {
      if (pinned) dismiss();
      else { pinned = true; render(); }
    });
    doc.addEventListener('pointerdown', event => {
      if (!root.contains(event.target)) dismiss();
    });
    doc.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || panel.hidden) return;
      if (panel.contains(doc.activeElement)) button.focus();
      dismiss();
    });
    button.hidden = false;
  }
  root.hidden = false;
}

if (typeof document !== 'undefined') {
  initAndroidDownload(document, navigator);
}
