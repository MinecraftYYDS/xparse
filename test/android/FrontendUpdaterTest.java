package cc.awacat.xparse;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.Signature;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

public final class FrontendUpdaterTest {
    private static final String BASE = "https://xparse.example.com/android/frontend/";
    private static final byte[] PAGE = "<!doctype html><title>XParse</title>".getBytes(StandardCharsets.US_ASCII);
    private static final Map<String, byte[]> PAYLOADS = new HashMap<>();
    private static Path root;
    private static KeyPair keys;
    private static String pin;
    private static int requests;

    public static void main(String[] args) throws Exception {
        root = Path.of(args[0]);
        KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA");
        generator.initialize(2048);
        keys = generator.generateKeyPair();
        pin = Base64.getEncoder().encodeToString(keys.getPublic().getEncoded());
        disabledAndConfig();
        lifecycle();
        damagedTreeFallback();
        atomicStateFallback();
        rejectionCases();
        packagerRoundTrip(Path.of(args[1]), args[2]);
        System.out.println("Frontend updater tests passed (offline JVM and packager round trip)");
    }

    private static void damagedTreeFallback() throws Exception {
        String area = "damaged";
        FrontendUpdater u = fresh(area);
        install(2, 1, goodZip());
        check(u.checkForUpdate(), "confirmed fixture not staged");
        FrontendUpdater.Launch good = u.selectForLaunch();
        assertUpdated(good, 2);
        check(u.acknowledgeReady(good), "confirmed fixture not promoted");
        install(3, 1, goodZip());
        check(u.checkForUpdate(), "damaged fixture not staged");
        Path store = root.resolve(area).resolve("xparse-frontend-v1");
        Files.delete(store.resolve("v-3/app.js"));
        u = fresh(area);
        assertUpdated(u.selectForLaunch(), 2);
        check(!u.checkForUpdate(), "damaged pending release replayed");
        Files.write(store.resolve("v-2/entry.js"), new byte[0]);
        assertBundled(fresh(area).selectForLaunch(), "confirmed tree lost a required asset");
        install(4, 1, goodZip());
        check(u.checkForUpdate(), "recovery release not staged");
        FrontendUpdater.Launch trial = u.selectForLaunch();
        assertUpdated(trial, 4);
        Files.delete(store.resolve("v-4/style.css"));
        check(!u.acknowledgeReady(trial), "damaged trial was promoted");
        assertBundled(fresh(area).selectForLaunch(), "neither installed release is usable");
    }

    private static void atomicStateFallback() throws Exception {
        String area = "unwritable";
        FrontendUpdater u = fresh(area);
        install(2, 1, goodZip());
        check(u.checkForUpdate() && u.acknowledgeReady(u.selectForLaunch()), "confirmed fixture not installed");
        install(3, 1, goodZip());
        check(u.checkForUpdate(), "pending fixture not staged");
        Path tempState = root.resolve(area).resolve("xparse-frontend-v1/state.tmp");
        Files.createDirectory(tempState); // Force state writes to fail on Windows and Unix.
        assertUpdated(u.selectForLaunch(), 2);
        Files.delete(tempState);
        FrontendUpdater.Launch trial = u.selectForLaunch();
        assertUpdated(trial, 3);
        Files.createDirectory(tempState);
        check(!u.acknowledgeReady(trial), "unwritten acknowledgement reported success");
        assertUpdated(u.selectForLaunch(), 2);
        Files.delete(tempState);
        assertUpdated(fresh(area).selectForLaunch(), 2);
        check(!u.acknowledgeReady(trial) && !u.checkForUpdate(), "failed trial still accepted");
    }

    private static FrontendUpdater fresh(String area) { return updater(area, BASE, pin, 1, 1); }

    private static FrontendUpdater updater(String area, String base, String pin, long bundle, int abi) {
        return new FrontendUpdater(root.resolve(area).toFile(), base, pin, bundle, abi,
                (name, out, limit, deadline) -> {
                    requests++;
                    byte[] data = PAYLOADS.get(name);
                    if (data == null || data.length > limit) throw new IOException("Fixture response over limit or absent");
                    out.write(data);
                });
    }

    private static void disabledAndConfig() {
        int start = requests;
        for (String base : Arrays.asList("", "http://example.com/a/", "https://example.com:443/a/",
                "https://example.com/a/?q=1", "https://example.com/a/#f", "https://example.com/%61/",
                "https://example.com/a/../b/", "https://user@example.com/a/", null)) {
            FrontendUpdater disabled = updater("off", base, pin, 1, 1);
            check(!disabled.isEnabled(), "unsafe endpoint enabled: " + base);
            check(disabled.selectForLaunch().getDirectory() == null, "disabled loader not bundled");
            check(!disabled.checkForUpdate(), "disabled updater staged");
        }
        for (String badKey : Arrays.asList("", "invalid", null)) {
            check(!updater("off", BASE, badKey, 1, 1).checkForUpdate(), "invalid pin enabled");
        }
        check(requests == start && !Files.exists(root.resolve("off")), "disabled updater touched network/store");
    }

    private static void lifecycle() throws Exception {
        FrontendUpdater u = fresh("lifecycle");
        FrontendUpdater.Launch original = u.selectForLaunch();
        assertBundled(original, "fresh launch");
        install(2, 1, goodZip());
        check(u.checkForUpdate(), "v2 not staged");
        check(original.getDirectory() == null && !u.acknowledgeReady(original), "running launch changed");
        u = fresh("lifecycle");
        FrontendUpdater.Launch failed = u.selectForLaunch();
        assertUpdated(failed, 2);
        u = fresh("lifecycle");
        assertBundled(u.selectForLaunch(), "first trial failed");
        check(!u.acknowledgeReady(failed) && !u.checkForUpdate(), "failed candidate replayed");
        install(3, 1, goodZip());
        check(u.checkForUpdate(), "higher candidate not staged");
        u = fresh("lifecycle");
        FrontendUpdater.Launch trial = u.selectForLaunch();
        assertUpdated(trial, 3);
        check(!u.acknowledgeReady(failed), "stale launch acknowledged");
        check(u.acknowledgeReady(trial) && !u.acknowledgeReady(trial), "trial readiness not committed once");
        u = fresh("lifecycle");
        assertUpdated(u.selectForLaunch(), 3);
        install(4, 1, goodZip());
        check(u.checkForUpdate(), "replacement not staged");
        assertUpdated(u.selectForLaunch(), 4);
        install(5, 1, goodZip());
        check(u.checkForUpdate(), "newer version not staged during unconfirmed trial");
        u = fresh("lifecycle");
        assertUpdated(u.selectForLaunch(), 3); // One startup to recover from failed v4.
        u = fresh("lifecycle");
        assertUpdated(u.selectForLaunch(), 5); // A newer pending release is still available.
        assertUpdated(u.selectForLaunch(), 3); // Also models a same-process timeout/relaunch.
        install(4, 1, goodZip());
        check(!u.checkForUpdate(), "watermark rolled back with frontend");
        assertBundled(updater("lifecycle", "", pin, 1, 1).selectForLaunch(), "disabled ignores cache");
        assertBundled(updater("lifecycle", BASE, pin, 1, 2).selectForLaunch(), "ABI change ignores cache");
        Path state = root.resolve("lifecycle/xparse-frontend-v1/state");
        Files.writeString(state, "corrupt");
        assertBundled(fresh("lifecycle").selectForLaunch(), "bad state fail-closed");
    }

    private static void rejectionCases() throws Exception {
        FrontendUpdater u = fresh("rejections");
        assertBundled(u.selectForLaunch(), "initial bundled");
        byte[] good = goodZip();
        install(1, 1, good);
        check(!u.checkForUpdate(), "bundled version replay accepted");
        install(2, 2, good);
        check(!u.checkForUpdate(), "ABI mismatch accepted");
        install(2, 1, good);
        PAYLOADS.get("manifest.sig")[0] ^= 1;
        check(!u.checkForUpdate(), "bad signature accepted");
        install(2, 1, good);
        String changed = new String(PAYLOADS.get("manifest.txt"), StandardCharsets.US_ASCII).replace("version=2", "version=3");
        PAYLOADS.put("manifest.txt", changed.getBytes(StandardCharsets.US_ASCII));
        check(!u.checkForUpdate(), "tampered manifest accepted");
        install(2, 1, good);
        byte[] bad = good.clone();
        bad[0] ^= 1;
        PAYLOADS.put("frontend.zip", bad);
        check(!u.checkForUpdate(), "tampered archive accepted");
        install(2, 1, good);
        PAYLOADS.put("frontend.zip", Arrays.copyOf(good, good.length - 1));
        check(!u.checkForUpdate(), "truncated archive accepted");
        install(2, 1, good);
        PAYLOADS.put("frontend.zip", Arrays.copyOf(good, good.length + 1));
        check(!u.checkForUpdate(), "oversize archive response accepted");
        putManifest("xparse-frontend-v1\nversion=2\nshellAbi=1\nsize=8388609\nsha256=" + "0".repeat(64) + "\n");
        int before = requests;
        check(!u.checkForUpdate() && requests == before + 2, "oversize size declaration fetched");
        putManifest("xparse-frontend-v1\nversion=02\nshellAbi=1\nsize=10\nsha256=" + "0".repeat(64) + "\n");
        check(!u.checkForUpdate(), "ambiguous signed manifest accepted");
        install(2, 1, new byte[] {0, 1, 2, 3});
        check(!u.checkForUpdate(), "invalid ZIP accepted");
        for (String path : Arrays.asList("../outside.txt", "/absolute.txt", "a/../outside.txt", "C:/drive.txt",
                "a\\windows.txt", "a//b.js", "name%2Ejs", "dir./file.js", "a/COM1.js", "INDEX.HTML")) {
            install(2, 1, zip(withAssets(Map.of(path, PAGE))));
            check(!u.checkForUpdate(), "unsafe path accepted: " + path);
        }
        install(2, 1, zip(withAssets(Map.of("Assets/a.js", PAGE, "assets/b.js", PAGE))));
        check(!u.checkForUpdate(), "case-aliased parent accepted");
        install(2, 1, zip(withAssets(Map.of("asset", PAGE, "asset/other.js", PAGE))));
        check(!u.checkForUpdate(), "file/dir conflict accepted");
        install(2, 1, zip(withAssets(Map.of("index.html", new byte[0]))));
        check(!u.checkForUpdate(), "empty index accepted");
        Map<String, byte[]> incomplete = requiredFiles();
        incomplete.remove("entry.js");
        install(2, 1, zip(incomplete));
        check(!u.checkForUpdate(), "signed archive missing a shell asset accepted");
        Map<String, byte[]> nestedIndex = withAssets(Map.of("shell/index.html", PAGE));
        nestedIndex.remove("index.html");
        install(2, 1, zip(nestedIndex));
        check(!u.checkForUpdate(), "missing root index accepted");
        Map<String, byte[]> many = requiredFiles();
        for (int i = many.size(); i < 257; i++) many.put("file-" + i, PAGE);
        install(2, 1, zip(many));
        check(!u.checkForUpdate(), "too many entries accepted");
        int fileLimit = 4 * 1024 * 1024;
        install(2, 1, zip(withAssets(Map.of("too-big.js", new byte[fileLimit + 1]))));
        check(!u.checkForUpdate(), "per-file expanded limit ignored");
        many = requiredFiles();
        byte[] filler = new byte[fileLimit];
        for (int i = 0; i < 6; i++) many.put("expanded-" + i, filler);
        install(2, 1, zip(many));
        check(!u.checkForUpdate(), "aggregate expanded limit ignored");
        assertBundled(u.selectForLaunch(), "rejected update selected");
        install(2, 1, good);
        check(u.checkForUpdate(), "invalid releases poisoned watermark");
        assertUpdated(u.selectForLaunch(), 2);
    }

    private static void packagerRoundTrip(Path artifacts, String packagerPin) throws Exception {
        for (String name : Arrays.asList("manifest.txt", "manifest.sig", "frontend.zip")) {
            PAYLOADS.put(name, Files.readAllBytes(artifacts.resolve(name)));
        }
        FrontendUpdater u = updater("packager", BASE, packagerPin, 1, 1);
        check(u.checkForUpdate(), "packager failed to produce an installable bundle");
        assertUpdated(u.selectForLaunch(), 7);
    }

    private static void assertBundled(FrontendUpdater.Launch launch, String reason) {
        check(launch.getDirectory() == null && launch.getVersion() == 1, reason + ": wanted bundled");
    }

    private static void assertUpdated(FrontendUpdater.Launch launch, long expected) throws IOException {
        check(launch.getVersion() == expected && launch.getDirectory() != null, "wanted update " + expected);
        Path dir = launch.getDirectory().toPath();
        check(Arrays.equals(Files.readAllBytes(dir.resolve("index.html")), PAGE), "incorrect extracted index");
        check(Files.isRegularFile(dir.resolve("static/app.js")), "nested assets missing");
    }

    private static Map<String, byte[]> requiredFiles() {
        return new LinkedHashMap<>(Map.of("index.html", PAGE, "app.js", PAGE, "entry.js", PAGE,
                "style.css", PAGE, "favicon.svg", PAGE));
    }

    private static byte[] goodZip() throws IOException {
        return zip(withAssets(Map.of("static/app.js", PAGE)));
    }

    private static Map<String, byte[]> withAssets(Map<String, byte[]> extras) {
        Map<String, byte[]> files = requiredFiles();
        files.putAll(extras);
        return files;
    }

    private static byte[] zip(Map<String, byte[]> entries) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (ZipOutputStream zip = new ZipOutputStream(bytes)) {
            for (Map.Entry<String, byte[]> entry : entries.entrySet()) {
                zip.putNextEntry(new ZipEntry(entry.getKey()));
                zip.write(entry.getValue());
                zip.closeEntry();
            }
        }
        return bytes.toByteArray();
    }

    private static void install(long version, int abi, byte[] zip) throws Exception {
        String hex = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(zip));
        putManifest("xparse-frontend-v1\nversion=" + version + "\nshellAbi=" + abi
                + "\nsize=" + zip.length + "\nsha256=" + hex + "\n");
        PAYLOADS.put("frontend.zip", zip);
    }

    private static void putManifest(String manifest) throws Exception {
        byte[] data = manifest.getBytes(StandardCharsets.US_ASCII);
        Signature signer = Signature.getInstance("SHA256withRSA");
        signer.initSign(keys.getPrivate());
        signer.update(data);
        PAYLOADS.put("manifest.txt", data);
        PAYLOADS.put("manifest.sig", signer.sign());
    }

    private static void check(boolean ok, String problem) { if (!ok) throw new AssertionError(problem); }
}
