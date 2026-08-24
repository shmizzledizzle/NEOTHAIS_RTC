package com.hadalpoint.neothais;

import android.content.Context;
import android.graphics.Color;
import android.inputmethodservice.InputMethodService;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputMethodManager;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.webkit.WebResourceErrorCompat;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewClientCompat;

/**
 * NEOTHAIS RTC as a system keyboard (spec §7.4, Android binding).
 *
 * The gesture engine is not reimplemented here. The whole input pipeline —
 * {@code geometry.js}, {@code layout.js}, {@code engine.js} — is the same code the web
 * prototype runs and the 127-test suite covers, loaded into a WebView from the app's own
 * assets. This class is the platform shim the README's §7.4 anticipated: it owns the view,
 * and it turns engine output into {@link InputConnection} calls.
 *
 * Four details matter for correctness:
 *
 *  - Assets are served over {@code https://appassets.androidplatform.net} via
 *    {@link WebViewAssetLoader}, not from {@code file://}. ES module imports are subject to
 *    CORS, and every {@code file://} document has a null origin, so the module graph simply
 *    will not load that way. The loader gives the page a real origin.
 *  - {@code @JavascriptInterface} methods are invoked on a WebView worker thread, while
 *    {@code InputConnection} must be touched on the main thread. Every bridge method
 *    therefore hops through {@link #main}.
 *  - {@link #onEvaluateInputViewShown} is forced true. The default suppresses the input view
 *    whenever the system believes a hard keyboard is attached, which it may while the phone
 *    is plugged into a development machine — the keyboard then simply never appears.
 *  - A keyboard that fails silently is undebuggable, and some devices withhold the main
 *    logcat buffer, so the view reports its own faults. A status overlay sits above the
 *    WebView until the page calls {@link Bridge#ready}, and any load error, HTTP error or
 *    JavaScript console error replaces its text. A blank keyboard is a bug report nobody
 *    can read; this one says what broke.
 */
public class NeothaisInputMethodService extends InputMethodService {

    private static final String TAG = "NeothaisIME";

    /** Synthetic origin the asset loader answers on. */
    private static final String ASSET_ORIGIN = "https://appassets.androidplatform.net";
    private static final String ENTRY_URL = ASSET_ORIGIN + "/assets/index.html";

    /**
     * Keyboard height.
     *
     * The arcs are sized from the surface *width* (§2.1: radii as a fraction of screen
     * width) and capped so the two cannot overlap, so past a point extra height stops
     * enlarging them. It is not wasted though: the thumb anchors sit at 0.86 of the height,
     * so a taller surface lifts the whole arc off the bottom edge — which is where a thumb
     * actually wants it — and leaves room for the suggestion strip above. At 220dp on a
     * 384dp-wide screen the arcs keep their full 134px radius, clear the bottom by 31dp, and
     * leave 49dp for suggestions.
     */
    private static final float KEYBOARD_HEIGHT_DP = 220f;

    private final Handler main = new Handler(Looper.getMainLooper());
    private WebView webView;
    private TextView status;
    private FrameLayout container;
    private boolean pageReady;
    private float heightDp = KEYBOARD_HEIGHT_DP;

    @Override
    public View onCreateInputView() {
        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        int height = Math.round(KEYBOARD_HEIGHT_DP * getResources().getDisplayMetrics().density);

        container = new FrameLayout(this);
        container.setBackgroundColor(0xFF05070C);
        // InputMethodService.setInputView() discards whatever LayoutParams it is handed and
        // re-adds the view as MATCH_PARENT x WRAP_CONTENT. So the height has to come from the
        // children measuring that tall, not from asking the container to be that tall — plus
        // a minimum as a backstop. Getting this wrong silently shrinks the keyboard, and the
        // arcs then hit their vertical-headroom clamp and shrink with it.
        container.setMinimumHeight(height);

        webView = new WebView(this);

        // An IME whose own view takes focus would ask the system for a keyboard, which is
        // this keyboard. Nothing in the page is focusable, but make it explicit.
        webView.setFocusable(false);
        webView.setFocusableInTouchMode(false);
        webView.setBackgroundColor(Color.TRANSPARENT);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        // The page keeps its preferences (letter size, hint mode, learned words) here.
        settings.setDomStorageEnabled(true);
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
                return !request.getUrl().toString().startsWith(ASSET_ORIGIN);
            }

            @Override
            public void onReceivedError(
                    @NonNull WebView view,
                    @NonNull WebResourceRequest request,
                    @NonNull WebResourceErrorCompat error) {
                // Only the document itself is fatal. WebView asks for /favicon.ico on its own
                // and there is not one, so treating every sub-resource failure as fatal put a
                // red error over a perfectly working keyboard.
                String path = request.getUrl().getLastPathSegment();
                if (!request.isForMainFrame() || isIncidental(path)) {
                    Log.d(TAG, "ignored sub-resource failure: " + path + " " + error.getDescription());
                    return;
                }
                fail("load failed\n" + path + "\n" + error.getDescription());
            }

            @Override
            public void onReceivedHttpError(
                    @NonNull WebView view,
                    @NonNull WebResourceRequest request,
                    @NonNull WebResourceResponse response) {
                String path = request.getUrl().getLastPathSegment();
                if (isIncidental(path)) {
                    Log.d(TAG, "ignored sub-resource HTTP " + response.getStatusCode() + ": " + path);
                    return;
                }
                fail("HTTP " + response.getStatusCode() + "\n" + path);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage message) {
                String line = message.message() + "  (" + message.sourceId() + ":"
                        + message.lineNumber() + ")";
                // Logged, never fatal. Chromium reports its own policy notices at ERROR
                // level — the user-activation gate on navigator.vibrate among them — and
                // treating those as faults put a red overlay across a working keyboard.
                // Real boot failures arrive through reportError() instead.
                if (message.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    Log.e(TAG, line);
                } else {
                    Log.d(TAG, line);
                }
                return true;
            }
        });

        webView.addJavascriptInterface(new Bridge(), "NeothaisBridge");
        webView.loadUrl(ENTRY_URL);
        container.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, height));

        // Added last so it paints over the WebView, and hidden once the page reports in.
        status = new TextView(this);
        status.setText("NEOTHAIS RTC\nstarting…");
        status.setTextColor(0xFF7DE9FF);
        status.setTextSize(13f);
        status.setGravity(Gravity.CENTER);
        status.setLineSpacing(0f, 1.3f);
        int pad = Math.round(16 * getResources().getDisplayMetrics().density);
        status.setPadding(pad, pad, pad, pad);
        container.addView(status, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, height));

        return container;
    }

    /** Requests the browser makes on its own initiative, which we never shipped. */
    private static boolean isIncidental(String lastPathSegment) {
        return lastPathSegment != null
                && (lastPathSegment.equals("favicon.ico") || lastPathSegment.endsWith(".map"));
    }

    /** Surface a fault on the keyboard itself, since the log may not be readable. */
    private void fail(final String message) {
        Log.e(TAG, message.replace('\n', ' '));
        main.post(() -> {
            if (status == null) return;
            status.setVisibility(View.VISIBLE);
            status.setTextColor(0xFFFF8F8F);
            status.setText("NEOTHAIS RTC\n" + message);
        });
    }

    @Override
    public void onStartInputView(EditorInfo info, boolean restarting) {
        super.onStartInputView(info, restarting);
        // A pending shift belongs to the field it was armed in, not to the next one.
        if (webView != null && pageReady) {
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

    /**
     * Always show the arcs when a field is focused. The default returns false whenever the
     * system thinks a hard keyboard is present, which can be the case with the phone tethered
     * to a computer, and the symptom is a keyboard that never renders at all.
     */
    @Override
    public boolean onEvaluateInputViewShown() {
        return true;
    }

    @Override
    public void onDestroy() {
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        status = null;
        super.onDestroy();
    }

    private Vibrator vibrator() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            VibratorManager manager =
                    (VibratorManager) getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            return manager == null ? null : manager.getDefaultVibrator();
        }
        return (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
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

        /** The page has booted and drawn; take the status overlay away. */
        @JavascriptInterface
        public void ready() {
            main.post(() -> {
                pageReady = true;
                if (status != null) status.setVisibility(View.GONE);
            });
        }

        /** The page failed to boot; say so on the keyboard rather than showing nothing. */
        @JavascriptInterface
        public void reportError(String message) {
            fail(message == null ? "unknown script failure" : message);
        }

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

        /**
         * Haptics through the platform rather than {@code navigator.vibrate}.
         *
         * The web API is gated on user activation, which a WebView hosted inside an IME does
         * not reliably acquire — the call is refused and Chromium logs a policy notice for
         * every keystroke. The app holds VIBRATE, so buzz directly.
         */
        @JavascriptInterface
        public void vibrate(final int ms) {
            if (ms <= 0 || ms > 200) return;
            main.post(() -> {
                Vibrator v = vibrator();
                if (v == null || !v.hasVibrator()) return;
                try {
                    v.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE));
                } catch (Exception e) {
                    Log.d(TAG, "vibrate failed: " + e.getMessage());
                }
            });
        }

        /**
         * Resize the keyboard from its own settings panel.
         *
         * Height is an accessibility control as much as a cosmetic one: the arcs are anchored
         * near the bottom, so a taller surface lifts them further off the bottom edge. Only
         * the host can do this, which is why the setting is hidden in the browser.
         */
        @JavascriptInterface
        public void setKeyboardHeight(final float dp) {
            if (dp < 150f || dp > 340f) return;
            main.post(() -> {
                if (container == null || webView == null || Math.abs(dp - heightDp) < 0.5f) return;
                heightDp = dp;
                int px = Math.round(dp * getResources().getDisplayMetrics().density);
                container.setMinimumHeight(px);
                for (View child : new View[] { webView, status }) {
                    if (child == null) continue;
                    ViewGroup.LayoutParams lp = child.getLayoutParams();
                    lp.height = px;
                    child.setLayoutParams(lp);
                }
                container.requestLayout();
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
