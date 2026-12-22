package app.workforce;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.view.Gravity;
import android.widget.TextView;

/**
 * Shared design language for the app shell (v0.4 visual pass).
 *
 * Tokens are the ones source-verified from the Muse4AI reference and
 * already used by the Workforce web UI (SW v8): warm cream canvas
 * #f7f4ee, ink #1a1814, ink-2 #5f5a52, accent #2e63e6, glass surfaces of
 * white at ~64% over the canvas, card radius 24dp, pill buttons, inputs
 * radius 12dp. Typeface is Be Vietnam Pro (Regular + SemiBold) bundled
 * in assets/fonts, with JetBrains Mono for mono accents; if an asset
 * ever fails to load we fall back to the platform fonts rather than
 * crash. Native views cannot do the web UI's backdrop blur, so the
 * "glass" here is the same translucent white fill plus a soft elevation
 * shadow over the solid canvas — visually as close as stock views get.
 *
 * This class is styling only: no behaviour, no state.
 */
public final class Ui {

    public static final int CANVAS = 0xFFF7F4EE;
    public static final int INK = 0xFF1A1814;
    public static final int INK2 = 0xFF5F5A52;
    public static final int ACCENT = 0xFF2E63E6;
    public static final int OK = 0xFF3F8F6B;

    /** White at ~64% alpha — the glass surface fill. */
    private static final int SURFACE = 0xA3FFFFFF;
    /** Ink at ~18% alpha — hairline stroke for ghost pills. */
    private static final int STROKE = 0x2E1A1814;
    /** Ink at ~12% alpha — press ripple on cards. */
    private static final int RIPPLE = 0x1F1A1814;

    private static Typeface regular;
    private static Typeface semibold;
    private static Typeface mono;
    private static boolean triedLoad;

    private Ui() {
    }

    public static int dp(Context c, float v) {
        return Math.round(v * c.getResources().getDisplayMetrics().density);
    }

    // ---- Typefaces ----------------------------------------------------

    private static void load(Context c) {
        if (triedLoad) {
            return;
        }
        triedLoad = true;
        try {
            regular = Typeface.createFromAsset(c.getAssets(),
                    "fonts/BeVietnamPro-Regular.ttf");
        } catch (RuntimeException e) {
            regular = null;
        }
        try {
            semibold = Typeface.createFromAsset(c.getAssets(),
                    "fonts/BeVietnamPro-SemiBold.ttf");
        } catch (RuntimeException e) {
            semibold = null;
        }
        try {
            mono = Typeface.createFromAsset(c.getAssets(),
                    "fonts/JetBrainsMono.ttf");
        } catch (RuntimeException e) {
            mono = null;
        }
    }

    public static Typeface regular(Context c) {
        load(c);
        return regular != null ? regular : Typeface.SANS_SERIF;
    }

    public static Typeface semibold(Context c) {
        load(c);
        return semibold != null ? semibold
                : Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD);
    }

    public static Typeface mono(Context c) {
        load(c);
        return mono != null ? mono : Typeface.MONOSPACE;
    }

    // ---- Shapes -------------------------------------------------------

    /** Glass surface: translucent white fill, rounded corners. */
    public static GradientDrawable glass(Context c, float radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setColor(SURFACE);
        d.setCornerRadius(dp(c, radiusDp));
        return d;
    }

    /** Solid ink pill fill, rounded corners. */
    public static GradientDrawable inkFill(Context c, float radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setColor(INK);
        d.setCornerRadius(dp(c, radiusDp));
        return d;
    }

    /** Ghost pill: transparent fill with a hairline ink stroke. */
    public static GradientDrawable ghostFill(Context c, float radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setColor(0x00000000);
        d.setStroke(dp(c, 1), STROKE);
        d.setCornerRadius(dp(c, radiusDp));
        return d;
    }

    /** Ghost circle: transparent fill with a hairline ink stroke (v0.5,
     * for the compact reload icon-button in the tab pill). */
    public static GradientDrawable ghostCircle(Context c) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.OVAL);
        d.setColor(0x00000000);
        d.setStroke(dp(c, 1), STROKE);
        return d;
    }

    /** Glass card with a subtle ink ripple for press feedback. */
    public static Drawable pressableCard(Context c, float radiusDp) {
        GradientDrawable mask = new GradientDrawable();
        mask.setShape(GradientDrawable.RECTANGLE);
        mask.setColor(0xFFFFFFFF);
        mask.setCornerRadius(dp(c, radiusDp));
        return new RippleDrawable(ColorStateList.valueOf(RIPPLE),
                glass(c, radiusDp), mask);
    }

    // ---- Buttons (TextView-based, to escape stock Button styling) -----

    /** Primary pill: ink fill, white semibold text. Caller sets the click listener. */
    public static TextView inkPillButton(Context c, String text, float heightDp) {
        TextView b = baseButton(c, text, heightDp);
        b.setBackground(inkFill(c, heightDp / 2f));
        b.setTextColor(0xFFFFFFFF);
        b.setTypeface(semibold(c));
        return b;
    }

    /** Ghost pill: hairline stroke, ink semibold text. Caller sets the click listener. */
    public static TextView ghostPillButton(Context c, String text, float heightDp) {
        TextView b = baseButton(c, text, heightDp);
        b.setBackground(ghostFill(c, heightDp / 2f));
        b.setTextColor(INK);
        b.setTypeface(semibold(c));
        return b;
    }

    private static TextView baseButton(Context c, String text, float heightDp) {
        TextView b = new TextView(c);
        b.setText(text);
        b.setTextSize(14);
        b.setGravity(Gravity.CENTER);
        b.setMinHeight(dp(c, heightDp));
        b.setPadding(dp(c, 18), 0, dp(c, 18), 0);
        b.setClickable(true);
        b.setFocusable(true);
        return b;
    }
}
