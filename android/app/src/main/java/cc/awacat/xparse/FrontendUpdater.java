package cc.awacat.xparse;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import javax.net.ssl.HttpsURLConnection;

/** Single-process updater. Supply an app-private, non-backed-up directory. Requires API 26+. */
public final class FrontendUpdater {
    private static final long ZIP_LIMIT = 8L * 1024 * 1024;
    private static final long TOTAL_LIMIT = 24L * 1024 * 1024;
    private static final long FILE_LIMIT = 4L * 1024 * 1024;
    private static final int ENTRY_LIMIT = 256;
    private static final int TIMEOUT_MS = 5000;
    // Matches the ABI 1 shell's WebView allowlist and Gradle's bundled web tree.
    private static final String[] REQUIRED_ASSETS = {"index.html", "app.js", "entry.js", "style.css", "favicon.svg"};
    private static final Pattern MANIFEST = Pattern.compile(
            "xparse-frontend-v1\nversion=([1-9][0-9]{0,17})\nshellAbi=([1-9][0-9]{0,9})\n"
            + "size=([1-9][0-9]{0,7})\nsha256=([0-9a-f]{64})\n");
    private static final Pattern SEGMENT = Pattern.compile("[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}");
    private static final Pattern DEVICE = Pattern.compile("(?i)(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\\..*)?");
    private static final Pattern VERSION_DIR = Pattern.compile("v-[1-9][0-9]{0,17}");

    public static final class Launch {
        private final long version;
        private final File directory;
        private Launch(long version, File directory) { this.version = version; this.directory = directory; }
        public File getDirectory() { return directory; }
        public long getVersion() { return version; }
    }

    // Package-private transport seam, so JVM tests need no live host or TLS bypass.
    interface Transport { void get(String name, OutputStream out, long limit, long deadline) throws IOException; }
    private final Path root;
    private final PublicKey key;
    private final String binding;
    private final int shellAbi;
    private final long bundledVersion;
    private final Transport transport;
    private Launch current;
    private boolean checking;

    public FrontendUpdater(File filesDir, String updateBaseUrl, String publicKeyBase64,
                           long bundledVersion, int shellAbi) {
        this(filesDir, updateBaseUrl, publicKeyBase64, bundledVersion, shellAbi, null);
    }

    FrontendUpdater(File filesDir, String updateBaseUrl, String publicKeyBase64,
                    long bundledVersion, int shellAbi, Transport testTransport) {
        root = filesDir.toPath().resolve("xparse-frontend-v1");
        this.bundledVersion = bundledVersion;
        this.shellAbi = shellAbi;
        URI base = null;
        PublicKey parsed = null;
        String fingerprint = null;
        try {
            if (updateBaseUrl == null || publicKeyBase64 == null || publicKeyBase64.length() > 2048
                    || bundledVersion <= 0 || bundledVersion > 999999999999999999L || shellAbi <= 0) {
                throw new IllegalArgumentException("Missing update configuration");
            }
            base = URI.create(updateBaseUrl);
            if (!"https".equals(base.getScheme()) || base.getHost() == null
                    || base.getPort() != -1 || base.getRawUserInfo() != null
                    || base.getRawQuery() != null || base.getRawFragment() != null
                    || base.getRawPath() == null || !base.getRawPath().matches("(?:/[A-Za-z0-9_-]+)+/")) {
                throw new IllegalArgumentException("Expected an HTTPS update directory");
            }
            parsed = KeyFactory.getInstance("RSA").generatePublic(
                    new X509EncodedKeySpec(Base64.getDecoder().decode(publicKeyBase64)));
            int bits = ((RSAPublicKey) parsed).getModulus().bitLength();
            if (bits < 2048 || bits > 4096) throw new IllegalArgumentException("RSA key size");
            fingerprint = hex(sha256().digest((base.toASCIIString() + "\n"
                    + Base64.getEncoder().encodeToString(parsed.getEncoded()) + "\n"
                    + bundledVersion + "\n" + shellAbi).getBytes(StandardCharsets.US_ASCII)));
        } catch (GeneralSecurityException | IllegalArgumentException ex) {
            // Missing/malformed build configuration is indistinguishable from disabled.
        }
        key = fingerprint == null ? null : parsed;
        binding = fingerprint;
        final URI endpoint = base;
        transport = testTransport != null ? testTransport
                : (name, out, limit, deadline) -> download(endpoint.resolve(name).toURL(), out, limit, deadline);
    }

    public boolean isEnabled() { return key != null; }

    /** Select before constructing/loading the WebView; call once for each new frontend launch. */
    public synchronized Launch selectForLaunch() {
        current = bundled();
        if (!isEnabled()) return current;
        try {
            Files.createDirectories(root);
            State state = readState();
            // The last confirmed tree remains safe if we cannot publish a trial transition.
            if (usable(state.good)) current = new Launch(state.good, versionPath(state.good).toFile());
            if (state.trial != 0) {
                // A persisted, unacknowledged trial never gets another automatic attempt.
                state.trial = 0;
                writeState(state);
            } else if (state.pending != 0) {
                long pending = state.pending;
                state.pending = 0;
                boolean canLaunch = usable(pending);
                if (canLaunch) state.trial = pending;
                writeState(state); // Record the trial before returning any of its files.
                if (canLaunch) current = new Launch(pending, versionPath(pending).toFile());
            }
        } catch (IOException | RuntimeException ex) {
            // Keep confirmed assets if already checked, or bundled if state cannot be read.
        }
        return current;
    }

    /** Accept readiness only for this exact launch. Returns true for a committed trial. */
    public synchronized boolean acknowledgeReady(Launch launch) {
        if (launch == null || launch != current || launch.directory == null) return false;
        try {
            State state = readState();
            if (state.trial != launch.version || !usable(state.trial)) return false;
            state.good = state.trial;
            state.trial = 0;
            writeState(state);
            return true;
        } catch (IOException | RuntimeException ex) {
            return false;
        }
    }

    /** Blocking network/disk check. Stages a verified update without changing the running launch. */
    public boolean checkForUpdate() {
        synchronized (this) {
            if (!isEnabled() || checking) return false;
            checking = true;
        }
        Path work = root.resolve("work");
        try {
            long deadline = System.nanoTime() + 30_000_000_000L;
            byte[] raw = fetch("manifest.txt", 1024, deadline);
            byte[] signed = fetch("manifest.sig", 512, deadline);
            Signature verifier = Signature.getInstance("SHA256withRSA");
            verifier.initVerify(key);
            verifier.update(raw);
            if (!verifier.verify(signed)) return false;
            Matcher m = MANIFEST.matcher(new String(raw, StandardCharsets.US_ASCII));
            if (!m.matches()) return false;
            long version = Long.parseLong(m.group(1));
            if (Long.parseLong(m.group(2)) != shellAbi) return false;
            long size = Long.parseLong(m.group(3));
            if (size > ZIP_LIMIT) return false;
            synchronized (this) {
                Files.createDirectories(root);
                State state = readState();
                // Safe to remove superseded files, but leave the currently displayed tree in place.
                cleanVersions(state);
                if (version <= state.high) return false;
            }
            deleteTree(work);
            Files.createDirectory(work);
            Path zip = work.resolve("frontend.zip");
            MessageDigest digest = sha256();
            try (OutputStream out = new java.security.DigestOutputStream(
                    Files.newOutputStream(zip, StandardOpenOption.CREATE_NEW), digest)) {
                transport.get("frontend.zip", out, size, deadline);
            }
            if (Files.size(zip) != size || !hex(digest.digest()).equals(m.group(4))) return false;
            Path unpacked = work.resolve("unpacked");
            Files.createDirectory(unpacked);
            extract(zip, unpacked);
            synchronized (this) {
                State state = readState();
                if (version <= state.high) return false;
                Path destination = versionPath(version);
                deleteTree(destination); // Only an orphan can exist at a version above the watermark.
                Files.move(unpacked, destination, StandardCopyOption.ATOMIC_MOVE);
                state.pending = version;
                state.high = version;
                writeState(state);
                return true;
            }
        } catch (IOException | GeneralSecurityException | RuntimeException ex) {
            return false;
        } finally {
            try { deleteTree(work); } catch (IOException | RuntimeException ignored) { }
            synchronized (this) { checking = false; }
        }
    }

    private Launch bundled() { return new Launch(bundledVersion, null); }
    private Path versionPath(long version) { return root.resolve("v-" + version); }
    private boolean usable(long version) {
        if (version <= bundledVersion) return false;
        try {
            requireAssets(versionPath(version));
            return true;
        } catch (IOException ex) {
            return false;
        }
    }

    private static void requireAssets(Path dir) throws IOException {
        if (!Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS)) throw new IOException("Missing frontend tree");
        for (String name : REQUIRED_ASSETS) {
            java.nio.file.attribute.BasicFileAttributes attrs = Files.readAttributes(
                    dir.resolve(name), java.nio.file.attribute.BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            if (!attrs.isRegularFile() || attrs.size() <= 0 || attrs.size() > FILE_LIMIT) {
                throw new IOException("Missing or invalid required frontend asset: " + name);
            }
        }
    }

    private static final class State {
        long high, good, pending, trial;
        State(long high) { this.high = high; }
    }

    private State readState() throws IOException {
        Path path = root.resolve("state");
        State state = new State(bundledVersion);
        if (Files.notExists(path, LinkOption.NOFOLLOW_LINKS)) return state;
        byte[] raw;
        try (InputStream in = Files.newInputStream(path)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            copy(in, out, 256, Long.MAX_VALUE);
            raw = out.toByteArray();
        }
        String[] fields = new String(raw, StandardCharsets.US_ASCII).split("\n", -1);
        if (fields.length != 6 || !fields[0].matches("[0-9a-f]{64}") || !fields[5].isEmpty()) {
            throw new IOException("Invalid frontend state");
        }
        if (!binding.equals(fields[0])) return state; // Native APK configuration changed.
        long[] versions = new long[4];
        for (int i = 0; i < versions.length; i++) {
            if (!fields[i + 1].matches("0|[1-9][0-9]{0,17}")) throw new IOException("Invalid version");
            versions[i] = Long.parseLong(fields[i + 1]);
        }
        state.high = versions[0];
        state.good = versions[1];
        state.pending = versions[2];
        state.trial = versions[3];
        if (state.high < bundledVersion || !validVersion(state.good, state.high)
                || !validVersion(state.pending, state.high) || !validVersion(state.trial, state.high)
                || (state.trial != 0 && state.trial <= state.good)
                || (state.pending != 0 && (state.pending != state.high
                || state.pending <= Math.max(state.good, state.trial)))) {
            throw new IOException("Inconsistent frontend state");
        }
        return state;
    }

    private boolean validVersion(long version, long high) {
        return version == 0 || (version > bundledVersion && version <= high);
    }

    private void writeState(State state) throws IOException {
        Path tmp = root.resolve("state.tmp");
        byte[] bytes = (binding + "\n" + state.high + "\n" + state.good + "\n"
                + state.pending + "\n" + state.trial + "\n").getBytes(StandardCharsets.US_ASCII);
        try (FileOutputStream out = new FileOutputStream(tmp.toFile())) {
            out.write(bytes);
            out.getFD().sync();
        }
        Files.move(tmp, root.resolve("state"), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
    }

    private void cleanVersions(State state) throws IOException {
        try (java.nio.file.DirectoryStream<Path> paths = Files.newDirectoryStream(root)) {
            for (Path path : paths) {
                String name = path.getFileName().toString();
                if (!VERSION_DIR.matcher(name).matches()) continue;
                long v = Long.parseLong(name.substring(2));
                if (v != state.good && v != state.pending && v != state.trial
                        && (current == null || current.directory == null || v != current.version)) {
                    deleteTree(path);
                }
            }
        }
    }

    private static void deleteTree(Path path) throws IOException {
        if (Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS)) {
            try (java.nio.file.DirectoryStream<Path> paths = Files.newDirectoryStream(path)) {
                for (Path child : paths) deleteTree(child);
            }
        }
        Files.deleteIfExists(path);
    }

    private byte[] fetch(String name, int limit, long deadline) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        transport.get(name, out, limit, deadline);
        return out.toByteArray();
    }

    private static void download(URL url, OutputStream out, long limit, long deadline) throws IOException {
        remaining(deadline);
        HttpsURLConnection connection = (HttpsURLConnection) url.openConnection();
        try {
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setRequestProperty("Accept-Encoding", "identity");
            if (connection.getResponseCode() != 200) throw new IOException("Unexpected update response");
            long length = connection.getContentLengthLong();
            String encoding = connection.getContentEncoding();
            if (length > limit || (encoding != null && !"identity".equalsIgnoreCase(encoding))) {
                throw new IOException("Unexpected update response size or encoding");
            }
            try (InputStream in = connection.getInputStream()) {
                long actual = copy(in, out, limit, deadline);
                if (length != -1 && actual != length) throw new IOException("Truncated update");
            }
        } finally {
            connection.disconnect();
        }
    }

    private static void remaining(long deadline) throws IOException {
        if (deadline != Long.MAX_VALUE && System.nanoTime() - deadline >= 0) {
            throw new IOException("Update download timed out");
        }
    }

    private static long copy(InputStream in, OutputStream out, long limit, long deadline) throws IOException {
        byte[] buf = new byte[16384];
        long total = 0;
        while (true) {
            remaining(deadline);
            int n = in.read(buf);
            remaining(deadline);
            if (n == -1) return total;
            total += n;
            if (total > limit) throw new IOException("Update byte limit exceeded");
            out.write(buf, 0, n);
        }
    }

    private static final class EntryPath {
        final String spelling;
        final boolean dir;
        boolean explicit;
        EntryPath(String spelling, boolean dir, boolean explicit) {
            this.spelling = spelling; this.dir = dir; this.explicit = explicit;
        }
    }

    private static void extract(Path zipPath, Path dest) throws IOException {
        Map<String, EntryPath> paths = new HashMap<>();
        long total = 0;
        try (ZipFile zip = new ZipFile(zipPath.toFile(), StandardCharsets.UTF_8)) {
            if (zip.size() < 1 || zip.size() > ENTRY_LIMIT) throw new IOException("ZIP entry count");
            Enumeration<? extends ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                ZipEntry entry = entries.nextElement();
                String name = entry.getName();
                boolean dir = entry.isDirectory();
                if (dir) name = name.substring(0, name.length() - 1);
                if (name.length() > 200) throw new IOException("ZIP path length");
                String[] segments = name.split("/", -1);
                if (segments.length > 12) throw new IOException("ZIP path depth");
                Path target = dest;
                String spelling = "";
                for (int i = 0; i < segments.length; i++) {
                    String s = segments[i];
                    if (!SEGMENT.matcher(s).matches() || s.endsWith(".") || DEVICE.matcher(s).matches()) {
                        throw new IOException("Unsafe ZIP entry");
                    }
                    boolean leaf = i == segments.length - 1;
                    boolean isDir = dir || !leaf;
                    spelling = spelling.isEmpty() ? s : spelling + "/" + s;
                    String folded = spelling.toLowerCase(Locale.ROOT);
                    EntryPath prior = paths.get(folded);
                    if (prior == null) paths.put(folded, new EntryPath(spelling, isDir, leaf));
                    else {
                        if (!spelling.equals(prior.spelling) || isDir != prior.dir || (leaf && prior.explicit)) {
                            throw new IOException("Duplicate or conflicting ZIP entry");
                        }
                        if (leaf) prior.explicit = true;
                    }
                    target = target.resolve(s);
                    if (isDir) Files.createDirectories(target);
                }
                long size = entry.getSize();
                if (dir) {
                    if (size != 0) throw new IOException("Directory with data");
                    continue;
                }
                if (size < 0 || size > FILE_LIMIT || total + size > TOTAL_LIMIT) {
                    throw new IOException("ZIP expansion limit");
                }
                CRC32 crc = new CRC32();
                try (InputStream in = new java.util.zip.CheckedInputStream(zip.getInputStream(entry), crc);
                        OutputStream out = Files.newOutputStream(target, StandardOpenOption.CREATE_NEW)) {
                    if (copy(in, out, size, Long.MAX_VALUE) != size || crc.getValue() != entry.getCrc()) {
                        throw new IOException("Corrupt ZIP entry");
                    }
                }
                total += size;
            }
        }
        requireAssets(dest);
    }

    private static MessageDigest sha256() throws GeneralSecurityException { return MessageDigest.getInstance("SHA-256"); }
    private static String hex(byte[] bytes) {
        char[] hex = "0123456789abcdef".toCharArray();
        char[] result = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            result[i * 2] = hex[(bytes[i] & 255) >>> 4];
            result[i * 2 + 1] = hex[bytes[i] & 15];
        }
        return new String(result);
    }
}
