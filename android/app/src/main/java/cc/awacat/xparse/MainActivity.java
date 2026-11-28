package cc.awacat.xparse;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.ByteArrayInputStream;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

public final class MainActivity extends Activity {
    static final String SITE = BuildConfig.SITE;
    private static final String WEB_HOST = "appassets.androidplatform.net";
    private static final String WEB = "https://" + WEB_HOST;
    private static final String SITE_AUTHORITY = Uri.parse(SITE).getEncodedAuthority();
    private static final String POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; "
            + "img-src 'self' " + SITE + "; media-src " + SITE + "; connect-src " + SITE
            + "; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
    private static final Pattern MEDIA = Pattern.compile("/media/([A-Za-z0-9_-]{24})");
    private static final Pattern API = Pattern.compile("/api/(?:parse|(?:job|link)/[A-Za-z0-9_-]{24}|(?:details|quote|replies)/[0-9]{1,20})");
    private static final Pattern POST = Pattern.compile("/(?:[A-Za-z0-9_]{1,15}|i/web)/status/[0-9]{1,20}");
    private static final String[] POST_HOSTS = {"x.com", "www.x.com", "mobile.x.com",
            "twitter.com", "www.twitter.com", "mobile.twitter.com"};
    private static final ExecutorService UPDATE_EXECUTOR = Executors.newSingleThreadExecutor();
    private static FrontendUpdater updater;

    private WebView webView;
    private JavaScriptReplyProxy page;
    private String pendingShare;
    private long shareId;
    private FrontendUpdater.Launch frontend;
    private boolean frontendReady;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (saved != null) pendingShare = saved.getString("share");
        acceptShare(getIntent());
        if (updater == null) {
            updater = new FrontendUpdater(getNoBackupFilesDir(), BuildConfig.FRONTEND_UPDATE_BASE,
                    BuildConfig.FRONTEND_UPDATE_KEY, BuildConfig.BUNDLED_FRONTEND_VERSION, 1);
        }
        boolean messageBridge = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER);
        frontend = messageBridge ? updater.selectForLaunch() : null;
        File frontendDir = frontend == null ? null : frontend.getDirectory();
        WebViewAssetLoader.PathHandler assets = frontendDir == null
                ? new WebViewAssetLoader.AssetsPathHandler(this)
                : new WebViewAssetLoader.InternalStoragePathHandler(this, frontendDir);
        String assetPrefix = frontendDir == null ? "web/" : "";
        WebViewAssetLoader loader = new WebViewAssetLoader.Builder().setDomain(WEB_HOST)
                .addPathHandler("/", path -> {
                    String file = switch (path) {
                        case "", "autoparse" -> "index.html";
                        case "app.js", "entry.js", "style.css", "favicon.svg" -> path;
                        default -> null;
                    };
                    if (file == null) return blocked();
                    WebResourceResponse response = assets.handle(assetPrefix + file);
                    if (response == null || response.getData() == null) return blocked();
                    HashMap<String, String> headers = new HashMap<>();
                    headers.put("Content-Security-Policy", POLICY);
                    headers.put("Referrer-Policy", "no-referrer");
                    headers.put("X-Content-Type-Options", "nosniff");
                    headers.put("Cache-Control", "no-store");
                    response.setResponseHeaders(headers);
                    response.setStatusCodeAndReasonPhrase(200, "OK");
                    if (file.endsWith(".html")) response.setMimeType("text/html");
                    if (file.endsWith(".css")) response.setMimeType("text/css");
                    if (file.endsWith(".js")) response.setMimeType("text/javascript");
                    if (file.endsWith(".svg")) response.setMimeType("image/svg+xml");
                    if (!file.endsWith(".svg")) response.setEncoding("UTF-8");
                    return response;
                }).build();

        webView = new WebView(this);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);
        webView.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                page = null;
            }

            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (request.isForMainFrame() && localPage(uri)) return false;
                if (request.isForMainFrame() && request.hasGesture() && !request.isRedirect() && externalPage(uri)) {
                    openExternal(uri);
                }
                return true;
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (atHost(uri, WEB_HOST)) {
                    if (request.isForMainFrame() && !localPage(uri)) return blocked();
                    WebResourceResponse response = loader.shouldInterceptRequest(uri);
                    return response == null ? blocked() : response;
                }
                if (!request.isForMainFrame() && atSite(uri) && uri.getPath() != null
                        && (API.matcher(uri.getPath()).matches() || MEDIA.matcher(uri.getPath()).matches())) return null;
                return blocked();
            }
        });

        if (messageBridge) {
            WebViewCompat.addWebMessageListener(webView, "XParseNative", Collections.singleton(WEB),
                    (view, message, origin, mainFrame, reply) -> {
                        if (!mainFrame || !atHost(origin, WEB_HOST)) return;
                        handleMessage(message.getData(), reply);
                    });
        }
        setContentView(webView);
        String previous = saved == null ? null : saved.getString("page");
        webView.loadUrl(pendingShare == null && previous != null && localPage(Uri.parse(previous)) ? previous : WEB + "/");
        if (messageBridge && updater.isEnabled()) UPDATE_EXECUTOR.execute(updater::checkForUpdate);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        acceptShare(intent);
        deliverShare();
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putString("share", pendingShare);
        state.putString("page", webView.getUrl());
    }

    @Override public void onBackPressed() {
        if (webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }

    @Override protected void onDestroy() {
        page = null;
        if (webView.getParent() instanceof ViewGroup parent) parent.removeView(webView);
        webView.destroy();
        super.onDestroy();
    }

    private void acceptShare(Intent intent) {
        if (intent != null && Intent.ACTION_SEND.equals(intent.getAction()) && "text/plain".equals(intent.getType())) {
            CharSequence text = null;
            try { text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT); }
            catch (RuntimeException ignored) { /* malformed external parcel */ }
            pendingShare = text == null ? "" : text.subSequence(0, Math.min(text.length(), 8192)).toString();
            shareId++;
            setIntent(new Intent(this, MainActivity.class).setAction(Intent.ACTION_MAIN));
        }
    }

    private void deliverShare() {
        if (page == null || pendingShare == null) return;
        page.postMessage("{\"type\":\"share\",\"id\":" + shareId + ",\"text\":" + JSONObject.quote(pendingShare) + "}");
    }

    private void handleMessage(String data, JavaScriptReplyProxy reply) {
        if (data == null || data.length() > 65536) return;
        try {
            JSONObject request = new JSONObject(data);
            switch (request.optString("type")) {
                case "ready" -> {
                    page = reply;
                    if (!frontendReady) {
                        frontendReady = true;
                        updater.acknowledgeReady(frontend);
                    }
                    deliverShare();
                }
                case "share-received" -> {
                    if (request.optLong("value", -1) == shareId) pendingShare = null;
                }
                case "copy" -> {
                    if (request.opt("value") instanceof String text) {
                        getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("XParse", text));
                    }
                }
                case "download" -> {
                    JSONObject value = request.optJSONObject("value");
                    if (value != null) download(Uri.parse(value.optString("url")), value.optString("format"));
                }
            }
        } catch (JSONException ignored) { /* not a bridge request */ }
    }

    private void download(Uri uri, String format) {
        String path = uri.getPath();
        String mime = switch (format) {
            case "jpg", "jpeg" -> "image/jpeg";
            case "png", "webp", "gif", "avif" -> "image/" + format;
            case "mp4" -> "video/mp4";
            default -> null;
        };
        if (!atSite(uri) || path == null || !MEDIA.matcher(path).matches()
                || !path.equals(uri.getEncodedPath()) || !"download".equals(uri.getEncodedQuery())
                || uri.getFragment() != null || mime == null) {
            toast("媒体下载链接无效。");
            return;
        }
        String file = "xparse-" + uri.getLastPathSegment() + "." + format;
        try {
            DownloadManager.Request request = new DownloadManager.Request(uri)
                    .setTitle(file).setMimeType(mime)
                    .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, file);
            getSystemService(DownloadManager.class).enqueue(request);
            toast("已开始下载，可在系统通知中查看进度。");
        } catch (RuntimeException e) {
            toast("无法开始下载，请检查系统下载服务和存储空间。");
        }
    }

    private void openExternal(Uri uri) {
        try { startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)); }
        catch (android.content.ActivityNotFoundException | SecurityException e) { toast("没有可打开链接的应用。"); }
    }

    private void toast(String text) { Toast.makeText(this, text, Toast.LENGTH_SHORT).show(); }

    private static boolean atHost(Uri uri, String host) {
        return "https".equals(uri.getScheme()) && host.equals(uri.getHost()) && uri.getUserInfo() == null
                && (host.equals(uri.getEncodedAuthority()) || (host + ":443").equals(uri.getEncodedAuthority()));
    }

    private static boolean localPage(Uri uri) {
        return atHost(uri, WEB_HOST) && ("/".equals(uri.getEncodedPath()) || "/autoparse".equals(uri.getEncodedPath()));
    }

    private static boolean atSite(Uri uri) {
        return "https".equals(uri.getScheme()) && SITE_AUTHORITY.equals(uri.getEncodedAuthority());
    }

    private static boolean externalPage(Uri uri) {
        String host = uri.getHost(), path = uri.getEncodedPath();
        if (host == null || path == null || uri.getQuery() != null || uri.getFragment() != null) return false;
        return (atSite(uri) && "/stats".equals(path))
                || (atHost(uri, host) && Arrays.asList(POST_HOSTS).contains(host) && POST.matcher(path).matches());
    }

    private static WebResourceResponse blocked() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }
}
