# XParse Android v0.1 acceptance plan

Scope: official website distribution only. This milestone delivers a locally signed test candidate and a verification report; no production key, live deployment, push, public release, or installation on a physical phone.

| Area | Acceptance | Verification |
| --- | --- | --- |
| Local UI | Bundled home screen starts without network; no remote HTML owns the WebView. | Android emulator offline cold start. |
| Sharing | Standard ACTION_SEND text opens XParse directly for valid public X links, both cold and warm. Invalid shares do not trigger parsing. | ADB emulator intents and official X on physical device before release (not part of unattended milestone). |
| API and media | App points to canonical HTTPS production origin; candidate can test using an isolated compatible backend. Copying share links produces public URLs; previews and downloads work. | Automated backend tests plus emulator against isolated service. Production compatibility must be rechecked after approved deployment. |
| UI updates | An incompatible, corrupt, or unsigned bundle must not replace working UI. A verified version starts next launch. Failed startup recovers known-good assets. No full APK replacement. | Fixture signing key, valid/invalid package tests, offline startup, staged activation and rollback as available. |
| Site download | Not visible without a release. Android phones receive a real APK link; Windows browsers get a QR on hover and an accessible activation path. Apple/unknown/in-app hidden. | Device classifier and route tests; browser checks. |
| Delivery | Build via Gradle wrapper, record local APK path, SHA-256, signing type, test results and release blockers. | Rebuild in clean CI or isolated toolchain; inspect APK signature. |

Release gates: approve final APK identity and production signing key custody (keep it private and backed up), publish a separate web-update manifest signing key, validate a real share from current X on a physical device, approve deployment and enable site download only after checking the actual release asset. Debug/test signatures are not upgrade-compatible with an official APK of the same package name.