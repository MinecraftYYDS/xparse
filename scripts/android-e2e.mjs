import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/server.js';
import { androidWebOrigin } from '../public/entry.js';

const [serial, adbPort = '5037'] = process.argv.slice(2);
assert.match(serial ?? '', /^emulator-\d+$/, 'Specify an emulator serial; physical devices are not supported.');
assert.match(adbPort, /^\d+$/);
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
assert.ok(sdk, 'Set ANDROID_HOME to an installed SDK.');
const root = fileURLToPath(new URL('../', import.meta.url));
const windows = process.platform === 'win32';
const appId = 'cc.awacat.xparse.e2e';
const adb = (...args) => execFileSync(join(sdk, 'platform-tools', windows ? 'adb.exe' : 'adb'),
  ['-P', adbPort, '-s', serial, ...args], { encoding: 'utf8', timeout: 30_000 }).trim();
assert.equal(adb('shell', 'getprop', 'ro.kernel.qemu'), '1', 'ADB target is not an emulator.');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZlUAAAAASUVORK5CYII=', 'base64');
const scratch = await mkdtemp(join(tmpdir(), 'xparse-android-e2e-'));
const resDir = join(scratch, 'res');
const certFile = join(resDir, 'raw', 'xparse_e2e_cert.pem');
const keyFile = join(scratch, 'fixture-key.pem');
const visits = [];
let app, server, reverse, forward, ws;

async function browser() {
  ws?.close();
  if (forward) adb('forward', '--remove', forward);
  const pid = adb('shell', 'pidof', appId);
  assert.match(pid, /^\d+$/);
  const port = adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${pid}`);
  forward = `tcp:${port}`;
  const url = await until(async () => {
    try { return (await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })).json())[0]?.webSocketDebuggerUrl; }
    catch { return null; }
  }, 'WebView debugger');
  ws = new WebSocket(url);
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
  const channel = ws;
  let id = 0;
  return async (expression) => {
    const current = ++id;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { channel.removeEventListener('message', receive); reject(Error('WebView evaluation timed out')); }, 8000);
      function receive({ data }) {
        const message = JSON.parse(data);
        if (message.id !== current) return;
        clearTimeout(timer);
        channel.removeEventListener('message', receive);
        if (message.error || message.result.exceptionDetails) reject(Error(JSON.stringify(message.error || message.result.exceptionDetails)));
        else resolve(message.result.result.value);
      }
      channel.addEventListener('message', receive);
    });
    channel.send(JSON.stringify({ id: current, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    return response;
  };
}

async function until(predicate, label) {
  for (let i = 0; i < 48; i++) {
    const value = await predicate();
    if (value) return value;
    await delay(250);
  }
  throw Error(`Timed out waiting for ${label}; backend requests: ${JSON.stringify(visits)}`);
}

const share = (text) => adb('shell', `am start -W -a android.intent.action.SEND -t text/plain -p ${appId} --es android.intent.extra.TEXT '${text}'`);
const marker = (id) => `XParse emulator fixture ${id}`;
const httpsRequest = (url, ca, options = {}) => new Promise((resolve, reject) => {
  const req = request(url, { ...options, ca, timeout: 5000 }, async (res) => {
    try { const chunks = []; for await (const chunk of res) chunks.push(chunk); resolve({ status: res.statusCode, headers: res.headers, data: Buffer.concat(chunks) }); }
    catch (error) { reject(error); }
  });
  req.on('timeout', () => req.destroy(Error('HTTPS request timed out')));
  req.on('error', reject);
  req.end();
});

try {
  await mkdir(join(resDir, 'raw'), { recursive: true });
  execFileSync(process.env.OPENSSL || 'openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=XParse Emulator Fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyFile, '-out', certFile], { stdio: ['ignore', 'ignore', 'pipe'] });
  const ca = await readFile(certFile);
  server = createServer({ key: await readFile(keyFile), cert: ca }, (req, res) => {
    res.on('finish', () => visits.push({ path: req.url, method: req.method, origin: req.headers.origin,
      status: res.statusCode, allowed: res.getHeader('access-control-allow-origin') }));
    app.emit('request', req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const site = `https://127.0.0.1:${port}`;
  app = await createApp({ dir: join(scratch, 'cache'), origin: site, androidApkUrl: '',
    resolver: async ({ id }) => {
      assert.ok(['58101', '58102'].includes(id), `Unrecognized fixture ${id}`);
      return { handle: 'fixture', author: 'Android E2E', text: marker(id), media: [{ type: 'photo' }],
        details: { replyTo: null, quoteTo: null, counts: { likes: 5 } } };
    }, downloader: async (_, path) => { await writeFile(path, png); return { size: png.length, format: 'png' }; } });
  console.log(`Isolated HTTPS fixture: ${site}; building opt-in debug and checking release outputs`);
  const args = ['-p', 'android', ':app:assembleDebug', ':app:generateReleaseBuildConfig', ':app:mergeReleaseAssets',
    ':app:mergeReleaseResources', ':app:processReleaseMainManifest', `-PxparseE2ePort=${port}`, `-PxparseE2eCertRes=${resDir}`, '--console=plain'];
  execFileSync(windows ? 'cmd.exe' : 'sh', windows
    ? ['/d', '/s', '/c', `android\\gradlew.bat ${args.map(arg => arg.includes(' ') ? `"${arg}"` : arg).join(' ')}`]
    : ['android/gradlew', ...args], { cwd: root, stdio: 'inherit', timeout: 150_000 });
  const build = join(root, 'android', 'app', 'build-e2e');
  const debugEntry = await readFile(join(build, 'intermediates/assets/debug/mergeDebugAssets/web/entry.js'), 'utf8');
  assert.ok(debugEntry.includes(site), 'Merged debug assets must point at the isolated HTTPS fixture.');
  const releaseJava = await readFile(join(build, 'generated/source/buildConfig/release/cc/awacat/xparse/BuildConfig.java'), 'utf8');
  const releaseEntry = await readFile(join(build, 'intermediates/assets/release/mergeReleaseAssets/web/entry.js'), 'utf8');
  const releaseManifest = await readFile(join(build, 'intermediates/merged_manifest/release/processReleaseMainManifest/AndroidManifest.xml'), 'utf8');
  const releaseResources = await readdir(join(build, 'intermediates/merged_res/release/mergeReleaseResources'), { recursive: true });
  for (const entry of [releaseJava, releaseEntry]) {
    assert.match(entry, /https:\/\/xparse\.awacat\.cc/);
    assert.ok(!entry.includes(site));
  }
  assert.ok(!releaseManifest.includes('networkSecurityConfig') && !releaseManifest.includes(appId));
  assert.ok(!releaseResources.some(name => name.includes('xparse_e2e')));
  console.log('Release invariant passed: production origin, no E2E trust config, no debug app ID.');
  reverse = `tcp:${port}`;
  adb('reverse', reverse, reverse);
  const apk = join(build, 'outputs/apk/debug/app-debug.apk');
  console.log(adb('install', '-r', apk));
  assert.equal(adb('shell', 'pm', 'clear', appId), 'Success');
  const cold = share('https://x.com/fixture/status/58101');
  assert.match(cold, /Status: ok/);
  assert.match(cold, /LaunchState: COLD/);
  const evaluate = await browser();
  const page = (id) => evaluate(`document.querySelector('#text')?.textContent === ${JSON.stringify(marker(id))} && document.querySelector('#media img')?.naturalWidth === 1`);
  await until(() => page('58101'), 'cold result and real PNG preview');
  assert.equal(await evaluate('location.origin'), androidWebOrigin);
  const pid = adb('shell', 'pidof', appId);
  assert.match(share('Shared https://mobile.twitter.com/fixture/status/58102?ref=e2e'), /delivered to currently running/);
  await until(() => page('58102'), 'warm result and real PNG preview');
  assert.equal(adb('shell', 'pidof', appId), pid);
  assert.equal(await evaluate("document.querySelector('#url').value"), 'https://x.com/fixture/status/58102');
  const before = visits.filter(r => r.method === 'POST' && r.path === '/api/parse').length;
  share('https://example.invalid/no-post');
  await until(() => evaluate("document.querySelector('#error')?.textContent.includes('没有有效')"), 'invalid share error');
  assert.ok(await page('58102'));
  await delay(400);
  assert.equal(visits.filter(r => r.method === 'POST' && r.path === '/api/parse').length, before);
  assert.equal(before, 2);
  assert.ok(visits.some(r => r.path === '/api/parse' && r.method === 'OPTIONS' && r.status === 204 && r.origin === androidWebOrigin && r.allowed === androidWebOrigin));
  assert.ok(visits.some(r => r.path.startsWith('/api/job/') && r.status === 200));
  const rejected = await httpsRequest(`${site}/api/parse`, ca, { method: 'OPTIONS', headers: {
    origin: 'https://other.invalid', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type',
  } });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers['access-control-allow-origin'], undefined);
  const attachment = await evaluate(`(async () => {
    const url = document.querySelector('#media a.button').href;
    const r = await fetch(url);
    const token = new URL(url).pathname.split('/').at(-1);
    const link = await (await fetch(${JSON.stringify(site)}+'/api/link/'+token, {method:'POST', headers:{'content-type':'application/json'},body:'{}'})).json();
    return {status:r.status, disposition:r.headers.get('content-disposition'), bytes:Array.from(new Uint8Array(await r.arrayBuffer())), link:link.url};
  })()`);
  assert.equal(attachment.status, 200);
  assert.match(attachment.disposition, /^attachment; filename="xparse-.+\.png"$/);
  assert.deepEqual(Buffer.from(attachment.bytes), png);
  const published = new URL(attachment.link);
  assert.equal(published.origin, site);
  assert.match(published.pathname, /^\/d\/[\w-]{24}$/);
  const leased = await httpsRequest(published.href, ca);
  assert.equal(leased.status, 200);
  assert.deepEqual(leased.data, png);
  console.log(`PASS: cold/warm/invalid shares; ${before} real parse POSTs; CORS, polling, PNG preview, attachment bytes and leased share URL.`);
  console.log(`Fixture APK (temporary trust; rerun harness to refresh): ${apk}`);
} finally {
  ws?.close();
  if (forward) try { adb('forward', '--remove', forward); } catch {}
  if (reverse) try { adb('reverse', '--remove', reverse); } catch {}
  if (server?.listening) {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
  app?.emit('close');
  await rm(scratch, { recursive: true, force: true });
}
