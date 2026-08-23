package com.hadalpoint.neothais;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.provider.Settings;
import android.view.inputmethod.InputMethodInfo;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.view.inputmethod.InputMethodManager;

/**
 * Launcher and settings screen for the keyboard.
 *
 * An IME is useless until the user enables it in system settings and then picks it, and
 * neither step can be performed by the app itself. This screen exists solely to walk the
 * two steps and to say which one is still outstanding. Built in code rather than XML to
 * keep the app free of any dependency it does not need.
 */
public class SetupActivity extends Activity {

    /** Shared with the keyboard service, which stamps it each time it is shown. */
    static final String PREFS = "neothais";
    static final String KEY_LAST_USED = "last_used";

    private TextView status;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(0xFF05070C);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(24);
        root.setPadding(pad, dp(48), pad, pad);
        scroll.addView(root, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        root.addView(heading("NEOTHAIS RTC"));
        root.addView(body("Radial Thumb Chord · zero-prediction input"));

        status = body("");
        status.setPadding(0, dp(24), 0, dp(8));
        root.addView(status);

        root.addView(button("1 · Enable the keyboard", v ->
                startActivity(new Intent(Settings.ACTION_INPUT_METHOD_SETTINGS))));
        root.addView(button("2 · Switch to it", v -> {
            InputMethodManager imm =
                    (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
            if (imm != null) imm.showInputMethodPicker();
        }));

        root.addView(section("How to type"));
        root.addView(body(
                "Tap a zone for its primary letter — A O I N on the left, H S T E on the right.\n\n"
                        + "Flick out from a zone for the letter on that edge.\n\n"
                        + "Sweep along the arc onto the next zone for a bigram: T→H gives \"th\", "
                        + "N→I gives \"in\", S→T gives \"st\".\n\n"
                        + "Hold a zone for 350ms to open numbers and symbols.\n\n"
                        + "Flick left on the A zone for shift; again for caps lock."));

        root.addView(section("Note"));
        root.addView(body(
                "This is a prototype. It is debug-signed, stores nothing, sends nothing, and has "
                        + "no network permission. The gesture thresholds were tuned against "
                        + "synthesised strokes, so expect to want them adjusted once you have "
                        + "typed on it for a while."));

        setContentView(scroll);
    }

    @Override
    protected void onResume() {
        super.onResume();
        // A status line is not worth crashing a launcher screen over, whatever the platform
        // decides to restrict next.
        String line;
        try {
            line = statusLine();
        } catch (Exception e) {
            line = "Open Settings to enable the keyboard.";
        }
        status.setText(line);
    }

    /** Which of the two setup steps still needs doing. */
    private String statusLine() {
        if (!isEnabled()) return "Not enabled yet — start with step 1.";
        long used = lastUsed();
        if (used == 0L) return "Enabled. Now switch to it with step 2.";
        return "Enabled, and last used " + describeAge(System.currentTimeMillis() - used) + ".";
    }

    /**
     * Is this keyboard enabled in system settings?
     *
     * Read through InputMethodManager, not `Settings.Secure.ENABLED_INPUT_METHODS`. That
     * setting became unreadable to apps targeting SDK 34+, and reading it throws
     * SecurityException rather than returning null — which crashed this screen on Android
     * 14 and up. There is no supported way to read which IME is *currently* selected, so
     * the keyboard records its own last use instead (see NeothaisInputMethodService).
     */
    private boolean isEnabled() {
        InputMethodManager imm =
                (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (imm == null) return false;
        for (InputMethodInfo info : imm.getEnabledInputMethodList()) {
            if (getPackageName().equals(info.getPackageName())) return true;
        }
        return false;
    }

    private long lastUsed() {
        return getSharedPreferences(PREFS, MODE_PRIVATE).getLong(KEY_LAST_USED, 0L);
    }

    private static String describeAge(long ms) {
        long seconds = Math.max(0L, ms) / 1000L;
        if (seconds < 60) return "just now";
        long minutes = seconds / 60;
        if (minutes < 60) return minutes + (minutes == 1 ? " minute ago" : " minutes ago");
        long hours = minutes / 60;
        if (hours < 24) return hours + (hours == 1 ? " hour ago" : " hours ago");
        long days = hours / 24;
        return days + (days == 1 ? " day ago" : " days ago");
    }

    // ---------------------------------------------------------------- tiny view helpers

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    private TextView heading(String text) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextColor(0xFFE8F2F7);
        t.setTextSize(24);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setLetterSpacing(0.12f);
        return t;
    }

    private TextView section(String text) {
        TextView t = new TextView(this);
        t.setText(text.toUpperCase());
        t.setTextColor(0xFF7DE9FF);
        t.setTextSize(11);
        t.setLetterSpacing(0.14f);
        t.setPadding(0, dp(28), 0, dp(8));
        return t;
    }

    private TextView body(String text) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextColor(0xFF9FB3C2);
        t.setTextSize(14);
        t.setLineSpacing(dp(4), 1f);
        return t;
    }

    private Button button(String label, View.OnClickListener onClick) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(Color.WHITE);
        b.setOnClickListener(onClick);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(10);
        b.setLayoutParams(lp);
        return b;
    }
}
