# XParse Android shell

Build with JDK 17 or 21, Android SDK 35, and the included Gradle wrapper. From this directory, use `gradlew.bat :app:assembleDebug` on Windows or `sh gradlew :app:assembleDebug` on Linux/macOS. The debug APK is `app/build/outputs/apk/debug/app-debug.apk`; use it for local testing only. The app supports Android 10 (API 29) and later, with an up-to-date system WebView.

The build syncs the exact frontend tree into `app/build/generated/xparse-assets/web`. Java loads it from `https://appassets.androidplatform.net`; the backend must allow that exact CORS origin. `/api/` and `/media/` go to `https://xparse.awacat.cc`; only local pages can own the WebView. System Downloads handles media attachments separately from WebView network requests.

The shell's updater ABI is `1`. To enable signed frontend updates in a separate test/release build, set `-PxparseFrontendUpdateBase=...`, `-PxparseFrontendUpdateKey=...` (public key only), and optionally `-PxparseFrontendVersion=...` (default `1`). The update base and public key both default to blank, so the default candidate only loads bundled assets. See `../docs/android-frontend-updater.md` for the artifact format and signing workflow. APK metadata can be set separately via `-PxparseVersionCode=...` and `-PxparseVersionName=...`.

## Isolated emulator E2E

From the repository root, with dependencies installed (`npm ci`), Node 24, JDK, `ANDROID_HOME`, OpenSSL on `PATH` (or `OPENSSL` set to the executable), and an already booted emulator with current WebView:

```sh
node scripts/android-e2e.mjs emulator-5568 5038
```

Use the attached emulator serial and its ADB server port (default `5037`). Run one harness at a time in this worktree/emulator. The script rejects physical devices and only clears the dedicated test package `cc.awacat.xparse.e2e`. The regular candidate remains untouched. The script uses real `src/server.js` routes with fixture resolver and PNG downloader, over ephemeral loopback HTTPS through `adb reverse`. The certificate is trusted only by the opt-in debug build for `127.0.0.1`; its private key and the fixture database are held in a temporary directory outside the repo and removed on cleanup. ADB port mappings are removed at the end. The fixture APK is placed under `app/build-e2e/`, separate from the regular candidate, and is not useful without rerunning the fixture.

The harness checks the generated release origin and absence of fixture trust, accepts valid cold/warm shares, rejects invalid shares without a parse request, and verifies real CORS preflights, polling, the rendered PNG, attachment response bytes, and the leased media URL. WebView DevTools only reads/checks state and initiates the attachment request; it does not intercept responses. The system Download Manager is outside the app trust configuration, so this test does not verify writing to Android Downloads. Do not install the fixture certificate into the emulator system store to work around that limitation.
