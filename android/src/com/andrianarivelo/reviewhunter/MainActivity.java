package com.andrianarivelo.reviewhunter;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.content.res.Configuration;
import android.view.View;
import android.view.WindowInsetsController;
import android.os.Bundle;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.ArrayList;

/** Only the signed assets at this HTTPS origin are allowed to run with the device bridge. */
public final class MainActivity extends Activity {
    private static final String ORIGIN = "https://appassets.androidplatform.net";
    private static final int IMPORT = 1, CAMERA = 2;
    private WebView web;
    private FrameLayout root;
    private Device device;
    private PermissionRequest pendingCamera;
    private ValueCallback<Uri[]> pendingImport;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        root = new FrameLayout(this);
        web = new WebView(this);
        root.addView(web);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, window) -> {
                android.graphics.Insets insets = window.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(insets.left, insets.top, insets.right, insets.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(root);
        setDark(getPreferences(MODE_PRIVATE).getBoolean("dark", systemDark()));

        WebSettings settings = web.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setDomStorageEnabled(true);
        settings.setJavaScriptEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        CookieManager.getInstance().setAcceptCookie(false);
        device = new Device(this);
        device.receiveShare(getIntent());
        if (Intent.ACTION_VIEW.equals(getIntent().getAction())) {
            message("The connection request ended. Open Drive and connect through the web app again.");
        }
        web.addJavascriptInterface(device, "ReviewDevice");
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String address = uri.toString();
                if (address.startsWith(ORIGIN + "/") && request.getMethod().equals("GET")) {
                    String path = uri.getPath().substring(1);
                    if (path.matches("(python/)?[a-zA-Z0-9._-]+") && !path.contains("..")) {
                        try {
                            return new WebResourceResponse(mime(path), null, getAssets().open(path));
                        } catch (IOException ignored) { }
                    }
                }
                if (!request.isForMainFrame() && (address.startsWith("https://www.googleapis.com/")
                        || address.equals("https://oauth2.googleapis.com/token")
                        || address.startsWith("https://api.crossref.org/works/"))) return null;
                return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", null,
                        new ByteArrayInputStream(new byte[0]));
            }

            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (request.isForMainFrame() && request.hasGesture() && "https".equals(uri.getScheme())
                        && !uri.toString().startsWith(ORIGIN + "/")) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE));
                    } catch (ActivityNotFoundException e) { message("Install a browser to open links."); }
                }
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                                        FileChooserParams params) {
                if (pendingImport != null) pendingImport.onReceiveValue(null);
                pendingImport = callback;
                // Providers often use generic MIME types for RIS/BibTeX. The app checks extensions.
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*")
                        .addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try { startActivityForResult(intent, IMPORT); }
                catch (ActivityNotFoundException e) {
                    pendingImport = null;
                    callback.onReceiveValue(null);
                    message("No file picker installed.");
                }
                return true;
            }

            @Override public void onPermissionRequest(PermissionRequest request) {
                String[] resources = request.getResources();
                if (!ORIGIN.equals(request.getOrigin().toString().replaceAll("/$", ""))
                        || resources.length != 1 || !PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resources[0])
                        || pendingCamera != null) {
                    request.deny();
                } else if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(resources);
                } else {
                    pendingCamera = request;
                    requestPermissions(new String[]{Manifest.permission.CAMERA}, CAMERA);
                }
            }

            @Override public void onPermissionRequestCanceled(PermissionRequest request) {
                if (pendingCamera == request) pendingCamera = null;
            }
        });
        web.loadUrl(ORIGIN + "/index.html");
    }

    boolean systemDark() {
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
    }

    @SuppressWarnings("deprecation")
    void setDark(boolean dark) {
        getPreferences(MODE_PRIVATE).edit().putBoolean("dark", dark).apply();
        int background = dark ? 0xff0d191d : 0xfff7f7f2;
        root.setBackgroundColor(background);
        web.setBackgroundColor(background);
        getWindow().setStatusBarColor(background);
        getWindow().setNavigationBarColor(background);
        if (Build.VERSION.SDK_INT >= 30) {
            int flags = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) controller.setSystemBarsAppearance(dark ? 0 : flags, flags);
        } else {
            int flags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            getWindow().getDecorView().setSystemUiVisibility(dark ? 0 : flags);
        }
    }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        web.evaluateJavascript("window.reviewSystemTheme && window.reviewSystemTheme()", null);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        Uri uri = intent.getData();
        if (Intent.ACTION_VIEW.equals(intent.getAction()) && uri != null
                && "reviewhunter".equals(uri.getScheme()) && "web".equals(uri.getHost())) {
            String data = uri.getLastPathSegment();
            if (data != null && data.matches("[A-Za-z0-9._-]{100,8400}")) {
                web.evaluateJavascript("window.reviewSession && window.reviewSession("
                        + org.json.JSONObject.quote(data) + ")", null);
            }
            return;
        }
        device.receiveShare(intent);
        web.evaluateJavascript("window.reviewShare && window.reviewShare()", null);
    }

    private static String mime(String path) {
        switch (path.substring(path.lastIndexOf('.') + 1)) {
            case "html": return "text/html";
            case "mjs": case "js": return "text/javascript";
            case "css": return "text/css";
            case "wasm": return "application/wasm";
            case "woff2": return "font/woff2";
            case "svg": return "image/svg+xml";
            case "json": return "application/json";
            case "zip": return "application/zip";
            default: return "application/octet-stream";
        }
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        if (code == CAMERA && pendingCamera != null) {
            if (results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED)
                pendingCamera.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
            else pendingCamera.deny();
            pendingCamera = null;
        }
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (result != RESULT_OK) data = null;
        if (code == IMPORT && pendingImport != null) {
            ArrayList<Uri> files = new ArrayList<>();
            if (data != null && data.getClipData() != null) {
                for (int i = 0; i < data.getClipData().getItemCount(); i++)
                    files.add(data.getClipData().getItemAt(i).getUri());
            } else if (data != null) files.add(data.getData());
            files.removeIf(uri -> uri == null || !"content".equals(uri.getScheme()));
            pendingImport.onReceiveValue(files.isEmpty() ? null : files.toArray(new Uri[0]));
            pendingImport = null;
        } else {
            Uri uri = data == null ? null : data.getData();
            device.picked(code, uri != null && "content".equals(uri.getScheme()) ? uri : null);
        }
    }

    void folderPicked(boolean chosen) {
        web.evaluateJavascript("window.folderPicked && window.folderPicked(" + chosen + ")", null);
    }

    void message(String text) {
        runOnUiThread(() -> Toast.makeText(this, text, Toast.LENGTH_SHORT).show());
    }

    @Override public void onBackPressed() {
        web.evaluateJavascript("window.reviewBack && window.reviewBack()", handled -> {
            if (!"true".equals(handled)) moveTaskToBack(true);
        });
    }

    @Override protected void onPause() {
        web.evaluateJavascript("document.querySelector('video')?.srcObject?.getTracks().forEach(t=>t.stop())", null);
        web.onPause();
        super.onPause();
    }

    @Override protected void onResume() {
        super.onResume();
        web.onResume();
    }

    @Override protected void onDestroy() {
        web.removeJavascriptInterface("ReviewDevice");
        ((FrameLayout) web.getParent()).removeView(web);
        web.destroy();
        device.close();
        super.onDestroy();
    }
}
