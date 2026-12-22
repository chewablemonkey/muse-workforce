package app.workforce;

import android.app.Activity;
import android.content.Intent;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * The shared bottom tab bar shown on the app's two top-level screens:
 * Dashboard (DashboardActivity) and Accounts (LauncherActivity).
 *
 * The two screens are separate activities — the Dashboard's WebView must
 * live in its own process (:dash) so its cookies stay out of every Muse
 * account profile — so the bar is rebuilt by each activity and tapping a
 * tab simply brings the other activity forward.
 *
 * v0.4 visual pass: the bar is a floating glass pill (translucent white,
 * fully rounded, soft shadow, inset from the screen edges) instead of
 * the old full-width divider and stock buttons. The selected tab is an
 * ink pill with white text; the other is plain ink-2 text. Behaviour is
 * unchanged from v0.3.
 *
 * v0.5: the Dashboard no longer has a native top bar, so this pill is
 * the only native chrome on that screen. To keep a reload control, the
 * Dashboard passes a click listener to the three-arg build() and the
 * pill gains a small circular ghost "⟳" button at its right edge. The
 * listener is invoked in the Dashboard's own process (the bar is built
 * by DashboardActivity itself), so it can reach the activity's WebView
 * directly — no statics, no intents. The Accounts screens use the
 * two-arg build() and get no reload button.
 *
 * v0.6: the Dashboard screen dropped this bar entirely (the WebView is
 * the whole screen; reload is pull-to-refresh), so the bar now serves
 * the Accounts picker only. The three-arg reload variant remains for
 * API compatibility but has no caller.
 */
public final class TabBar {

    public static final int DASHBOARD = 0;
    public static final int ACCOUNTS = 1;

    private TabBar() {
    }

    public static LinearLayout build(final Activity activity, final int selected) {
        return build(activity, selected, null);
    }

    /**
     * @param reloadListener if non-null (and the Dashboard tab is the
     *        selected one), a compact circular reload button is added at
     *        the pill's right edge, wired to this listener.
     */
    public static LinearLayout build(final Activity activity, final int selected,
                                     final View.OnClickListener reloadListener) {
        LinearLayout wrap = new LinearLayout(activity);
        wrap.setOrientation(LinearLayout.VERTICAL);
        wrap.setPadding(Ui.dp(activity, 16), Ui.dp(activity, 8),
                Ui.dp(activity, 16), Ui.dp(activity, 12));

        LinearLayout bar = new LinearLayout(activity);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setBackground(Ui.glass(activity, 26));
        bar.setElevation(Ui.dp(activity, 6));
        int inner = Ui.dp(activity, 5);
        bar.setPadding(inner, inner, inner, inner);
        bar.addView(tabButton(activity, selected, DASHBOARD, "Dashboard"));
        bar.addView(tabButton(activity, selected, ACCOUNTS, "Accounts"));
        if (reloadListener != null && selected == DASHBOARD) {
            bar.addView(reloadButton(activity, reloadListener));
        }
        wrap.addView(bar);

        return wrap;
    }

    /** Small circular ghost "⟳" button, sized to sit inside the pill. */
    private static TextView reloadButton(final Activity activity,
                                         final View.OnClickListener listener) {
        TextView b = new TextView(activity);
        b.setText("⟳");
        b.setTextSize(17);
        b.setGravity(Gravity.CENTER);
        b.setTypeface(Ui.regular(activity));
        b.setTextColor(Ui.INK2);
        b.setBackground(Ui.ghostCircle(activity));
        b.setClickable(true);
        b.setFocusable(true);
        b.setContentDescription("Reload dashboard");
        int size = Ui.dp(activity, 40);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(size, size);
        params.setMargins(Ui.dp(activity, 4), 0, 0, 0);
        b.setLayoutParams(params);
        b.setOnClickListener(listener);
        return b;
    }

    private static TextView tabButton(final Activity activity, final int selected,
                                      final int tab, String text) {
        TextView b = new TextView(activity);
        b.setText(text);
        b.setTextSize(14);
        b.setGravity(Gravity.CENTER);
        b.setTypeface(Ui.semibold(activity));
        b.setLayoutParams(new LinearLayout.LayoutParams(
                0, Ui.dp(activity, 40), 1f));
        if (tab == selected) {
            b.setBackground(Ui.inkFill(activity, 20));
            b.setTextColor(0xFFFFFFFF);
        } else {
            b.setTextColor(Ui.INK2);
            b.setClickable(true);
            b.setFocusable(true);
            b.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    Class<?> target = (tab == DASHBOARD)
                            ? DashboardActivity.class
                            : LauncherActivity.class;
                    Intent i = new Intent(activity, target);
                    i.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP
                            | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                    activity.startActivity(i);
                }
            });
        }
        return b;
    }
}
