# Android frontend hot updates

This is an opt-in build-time feature. An empty/malformed pinned key or update URL disables both network updates and disk-based overrides. No key or update endpoints are enabled by this change. The native APK, Android permissions, and backend do not update through this mechanism.

## Shell integration contract

`cc.awacat.xparse.FrontendUpdater` requires API 26+. In the main app process, use a shared instance:

```java
FrontendUpdater updater = new FrontendUpdater(
        getNoBackupFilesDir(), updateBaseUrl, publicKeyBase64, bundledFrontendVersion, shellAbi);
FrontendUpdater.Launch launch = updater.selectForLaunch();
File frontendRoot = launch.getDirectory(); // null: bundled APK assets
```

- `updateBaseUrl`: trusted build constant only. For a release, the proposed base is `https://xparse.awacat.cc/android/frontend/`. The class accepts a build-time HTTPS host and directory path (standard port, trailing slash, no credentials/query/fragment), never network-provided URLs. Use blank by default.
- `publicKeyBase64`: blank by default; otherwise standard Base64 of a 2048–4096-bit RSA public key in X.509 SubjectPublicKeyInfo DER, no PEM markers or newlines. Do not put a private key in the project or APK.
- `bundledFrontendVersion`: positive release floor, same monotonic sequence as the bundle manifest (`1` for an initial shell). Set to at least the previously released frontend version when shipping a new APK if changing updater config. `shellAbi`: positive integer identifying the native bridge/asset contract (`1` initially); the manifest must match exactly. Config changes invalidate old local state, so advance the bundled floor when rotating a key/URL or changing the ABI to carry the anti-replay floor forward.
- The Android Gradle build exposes `xparseFrontendUpdateBase`, `xparseFrontendUpdateKey`, and `xparseFrontendVersion`, respectively. Leave URL/key unset for normal local APK builds. To check the artifact pipeline without an endpoint, use the offline test below instead.
- Call `selectForLaunch()` once before each new WebView frontend launch, not on `onResume` or for a warm share intent. Keep the exact returned object and bind it to that WebView. Serve selected assets at the same trusted HTTPS origin and URLs as bundled, using the shell's asset allowlist for this ABI. Restrict reads to that root with safe path handling; don't mix APK files into a selected update tree or allow network fallback for missing app assets. Keep normal WebView origin, navigation, and bridge restrictions in place.
- From a **main-frame, trusted asset-origin** ready message after frontend initialization, call `updater.acknowledgeReady(launch)`. It only promotes the exact current trial; `false` is expected for already-confirmed and bundled launches. Never acknowledge from `onPageFinished` alone, a frame, or remote content. Acknowledge/state operations do small private-storage I/O.
- The shell should skip both hot-update selection and checks when `WebViewFeature.WEB_MESSAGE_LISTENER` is unsupported: that WebView cannot acknowledge a trial. Enable updates only with a compatible WebView, not just a sufficiently recent Android SDK.
- Run `updater.checkForUpdate()` on a background executor after choosing the launch. It returns `true` only when a candidate is staged; do not reload the WebView on this result. It handles failure silently and does not change the running selection. `isEnabled()` can gate scheduling.
- If a trial never acknowledges readiness (process death, renderer failure, or broken JS), the next `selectForLaunch()` skips it and returns the last confirmed tree or bundled assets. The shell may also destroy the failed WebView and select again in the same process to recover immediately after a fatal startup error or timeout. Prefer one such recovery attempt, and scope timers/messages to the exact WebView and launch. Trials consume their version on staging, even if they fail; publish a higher version to recover. Rollback uses the last locally confirmed release, never a downgrade served by the update host.
- A trial can only start after its state is atomically recorded. If a state write fails, the updater continues to use the last usable confirmed tree or APK assets, and only retries the transition on a subsequent launch.

## Artifact format and local packaging

Run from the repo root with Python 3 and Node.js (existing project dependency):

```sh
python scripts/package-android-frontend.py path/to/generated/xparse-assets/web /outside/repo/artifacts 2 1 /outside/repo/frontend-signing-private.pem
```

Use the exact standalone tree staged by the Android asset build, not `public/` wholesale. The output directory must not exist and must be outside the asset tree. The script signs with RSA PKCS#1 v1.5/SHA-256 and emits the three fixed names: `manifest.txt` (ASCII and LF, exact bytes are signed), `manifest.sig` (raw bytes, not Base64), and `frontend.zip`. The manifest is:

```text
xparse-frontend-v1
version=2
shellAbi=1
size=<exact ZIP bytes>
sha256=<lowercase hex SHA-256 of the ZIP>
```

The ZIP limit is 8 MiB compressed, 24 MiB expanded, 4 MiB per file, 256 entries including explicit directories. For ABI 1, the root must contain nonempty regular files `index.html`, `app.js`, `entry.js`, `style.css`, and `favicon.svg`, matching the native allowlist and bundled tree. These files are checked on staging, selection, and acknowledgement. A damaged pending release falls back to the last usable confirmed tree; a damaged confirmed release falls back to bundled assets. Paths are limited to 200 ASCII characters, 12 segments, portable letters/digits/underscore first then letters/digits/underscore/dot/hyphen, no trailing dot or Windows device names, no case-collisions or repeated entries. Extraction creates only fresh regular files/directories in app-private storage, ignoring archive permissions and never creating symlinks. The client first authenticates the manifest, then checks ABI, monotonic version, exact ZIP length and SHA-256, then expands inside a byte-bounded temporary tree. State publication and directory rotation use same-filesystem atomic renames. The store trusts app-private storage; it is not intended to defend against a rooted device or native code already inside the app.

No deployment setup is included. If enabling later, use a single trusted HTTPS origin with no redirects or HTTP content encoding. Publish matching artifacts together if possible. During a partial update, mismatch is safe and the next check can retry. The app enforces connect/read timeouts and a download read deadline. Use a dedicated offline frontend signing key; rotate via an APK release and retain the old build's update endpoint policy separately. For local tests use disposable keys only.

## Offline verification

```sh
python test/run-frontend-updater.py
```

The runner compiles and runs plain JVM tests using a temporary directory and generated fixture keys. No device, network request, live configuration, or formal signing key is required.
