package com.hadalpoint.neothais;

import android.content.Context;
import android.inputmethodservice.InputMethodService;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputMethodManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;

import androidx.annotation.NonNull;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewClientCompat;

/**
 * NEOTHAIS RTC as a system keyboard (spec §7.4, Android binding).
 *
 * The gesture engine is not reimplemented here. The whole input pipeline —
 * {@code geometry.js}, {@code layout.js}, {@code engine.js} — is the same code the web
 * prototype runs and the 93-test suite covers, loaded into a WebView from the app's own
 * assets. This class is the platform shim the README's §7.4 anticipated: it owns the view,
 * and it turns engine output into {@link InputConnection} calls.
 *
 * Two details matter for correctness:
 *
 *  - Assets are served over {@code https://appassets.androidplatform.net} via
 *    {@link WebViewAssetLoader}, not from {@code file://}. ES module imports are subject to
 *    CORS, and every {@code file://} document has a null origin, so the module graph simply
 *    will not load that way. The loader gives the page a real origin.
 *  - {@code @JavascriptInterface} methods are invoked on a WebView worker thread, while
 *    {@code InputConnection} must be touched on the main thread. Every bridge method
 *    therefore hops through {@link #main}.
 */
public class NeothaisInputMethodService extends InputMethodService {

    /** Synthetic origin the asset loader answers on. */
    private static final String ASSET_ORIGIN = "https://appassets.androidplatform.net";
    private static final String ENTRY_URL = ASSET_ORIGIN + "/assets/index.html";

    /**
     * Keyboard height. The arcs are sized from the surface *width* (§2.1: radii as a
     * fraction of screen width) and anchored at 0.92 of its height, so beyond roughly this
     * much the extra height is just empty space above the arcs rather than bigger targets.
     */
    private static final float KEYBOARD_HEIGHT_DP = 196f;

    private final Handler main = new Handler(Looper.getMainLooper());
    private WebView webView;

    @Override
    public View onCreateInputView() {
        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView = new WebView(this);

        // An IME whose own view takes focus would ask the system for a keyboard, which is
        // this keyboard. Nothing in the page is focusable, but make it explicit.
        webView.setFocusable(false);
        webView.setFocusableInTouchMode(false);
        webView.setBackgroundColor(0xFF05070C);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMediaPlaybackRequiresUserGesture(false);

        webView.setWebViewClient(new WebViewClientCompat() {
            @Override
            public WebResourceResponse shouldInterceptRequest(
                    @NonNull WebView view, @NonNull WebResourceRequest request) {
                return loader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(
                    @NonNull WebView view, @NonNull WebResourceRequest request) {
                // The bridge is exposed to whatever this WebView has loaded, so confine it
                // to our own bundled assets and let nothing else navigate here.
                String url = request.getUrl().toString();
                return !url.startsWith(ASSET_ORIGIN);
            }
        });

        webView.addJavascriptInterface(new Bridge(), "NeothaisBridge");
        webView.loadUrl(ENTRY_URL);

        int height = Math.round(KEYBOARD_HEIGHT_DP * getResources().getDisplayMetrics().density);
        webView.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, height));
        return webView;
    }

    @Override
    public void onStartInputView(EditorInfo info, boolean restarting) {
        super.onStartInputView(info, restarting);
        // A pending shift belongs to the field it was armed in, not to the next one.
        if (webView != null) {
            webView.evaluateJavascript("window.__rtc && window.__rtc.resetForNewField()", null);
        }
        // There is no supported way for the setup screen to read which IME is selected, so
        // leave it a note instead.
        getSharedPreferences(SetupActivity.PREFS, MODE_PRIVATE)
                .edit()
                .putLong(SetupActivity.KEY_LAST_USED, System.currentTimeMillis())
                .apply();
    }

    /** Never go fullscreen in landscape; the arcs are a strip, not a panel. */
    @Override
    public boolean onEvaluateFullscreenMode() {
        return false;
    }

    @Override
    public void onDestroy() {
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private void sendKey(int keyCode) {
        InputConnection ic = getCurrentInputConnection();
        if (ic == null) return;
        long now = SystemClock.uptimeMillis();
        ic.sendKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0));
        ic.sendKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_UP, keyCode, 0));
    }

    /**
     * The engine's output surface, as seen from JavaScript. Mirrors the event types
     * {@code engine.js} emits: committed text, and the SPACE / BACKSPACE / ENTER commands.
     */
    private final class Bridge {

        @JavascriptInterface
        public void commitText(final String text) {
            if (text == null || text.isEmpty()) return;
            main.post(() -> {
                InputConnection ic = getCurrentInputConnection();
                if (ic != null) ic.commitText(text, 1);
            });
        }

        @JavascriptInterface
        public void deleteBackward() {
            main.post(() -> {
                InputConnection ic = getCurrentInputConnection();
                if (ic == null) return;
                CharSequence selected = ic.getSelectedText(0);
                if (selected != null && selected.length() > 0) {
                    ic.commitText("", 1);
                } else {
                    ic.deleteSurroundingText(1, 0);
                }
            });
        }

        /**
         * Enter means "run the field's action" wherever the field defines one — send in a
         * chat app, search in a search box — and a newline otherwise.
         */
        @JavascriptInterface
        public void sendEnter() {
            main.post(() -> {
                InputConnection ic = getCurrentInputConnection();
                if (ic == null) return;
                EditorInfo info = getCurrentInputEditorInfo();
                int action = info == null
                        ? EditorInfo.IME_ACTION_NONE
                        : info.imeOptions & EditorInfo.IME_MASK_ACTION;
                boolean multiline = info != null
                        && (info.inputType & EditorInfo.TYPE_TEXT_FLAG_MULTI_LINE) != 0;
                if (!multiline
                        && action != EditorInfo.IME_ACTION_NONE
                        && action != EditorInfo.IME_ACTION_UNSPECIFIED) {
                    ic.performEditorAction(action);
                } else {
                    sendKey(KeyEvent.KEYCODE_ENTER);
                }
            });
        }

        /**
         * Swap the typed prefix for an accepted suggestion, as one edit so the field sees a
         * single change rather than a burst of deletes.
         *
         * Only ever called from an explicit tap on a suggestion chip. Nothing in the
         * keyboard rewrites text on its own.
         */
        @JavascriptInterface
        public void replaceWord(final int prefixLength, final String text) {
            if (text == null || prefixLength < 0) return;
            main.post(() -> {
                InputConnection ic = getCurrentInputConnection();
                if (ic == null) return;
                ic.beginBatchEdit();
                if (prefixLength > 0) ic.deleteSurroundingText(prefixLength, 0);
                ic.commitText(text, 1);
                ic.endBatchEdit();
            });
        }

        /** Escape hatch back to the user's usual keyboard. */
        @JavascriptInterface
        public void showKeyboardPicker() {
            main.post(() -> {
                InputMethodManager imm =
                        (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
                if (imm != null) imm.showInputMethodPicker();
            });
        }
    }
}
