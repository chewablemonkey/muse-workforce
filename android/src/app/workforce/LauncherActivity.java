package app.workforce;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Accounts tab — the account picker (main process).
 *
 * One of the app's two top-level screens; the bottom tab bar (see TabBar)
 * switches between here and the Dashboard (DashboardActivity). This is no
 * longer the launcher entry point — the Dashboard is. Since v0.6 it is
 * also where the web UI's "Manage app accounts" link (workforce://accounts,
 * intercepted by DashboardActivity) lands, and its header carries a
 * Dashboard button back — the same return intent the tab bar uses.
 *
 * Lists the account slots. Slots and labels live in SharedPreferences:
 *   "count"     -> number of slots (starts at 2, max 4)
 *   "label_<n>" -> display label for slot n (default "Account n")
 *
 * Tap a slot to open that account's WebView; long-press to rename it.
 * "Add account" reveals another slot, up to 4.
 *
 * This activity never creates a WebView, so the main process's default
 * WebView data directory belongs to Account 1 alone.
 *
 * v0.4 visual pass: warm cream canvas, "Accounts" title in Be Vietnam
 * Pro SemiBold 28sp, each slot a glass rounded-24 card with a soft
 * shadow (label prominent, "Tap to open" hint in ink-2), and Add account
 * as an ink pill button. Behaviour is unchanged from v0.3; the rename
 * dialog stays a system dialog.
 */
public class LauncherActivity extends Activity {

    public static final String PREFS = "accounts";
    public static final int MAX_ACCOUNTS = 4;

    private SharedPreferences prefs;
    private LinearLayout list;
    private TextView addButton;

    public static String labelFor(SharedPreferences prefs, int slot) {
        return prefs.getString("label_" + slot, "Account " + slot);
    }

    public static Class<?> activityForSlot(int slot) {
        switch (slot) {
            case 1: return Account1Activity.class;
            case 2: return Account2Activity.class;
            case 3: return Account3Activity.class;
            default: return Account4Activity.class;
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Ui.CANVAS);

        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(Ui.dp(this, 24), Ui.dp(this, 28),
                Ui.dp(this, 24), Ui.dp(this, 8));
        root.addView(content, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(android.view.Gravity.CENTER_VERTICAL);
        content.addView(header);

        TextView title = new TextView(this);
        title.setText("Accounts");
        title.setTextSize(28);
        title.setTypeface(Ui.semibold(this));
        title.setTextColor(Ui.INK);
        header.addView(title, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView dashButton = Ui.ghostPillButton(this, "Dashboard", 40);
        dashButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                Intent i = new Intent(LauncherActivity.this, DashboardActivity.class);
                i.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                startActivity(i);
            }
        });
        header.addView(dashButton);

        TextView help = new TextView(this);
        help.setText("Tap an account to open it. Long-press an account to rename it. "
                + "Each account has its own separate Muse sign-in, kept apart from the others.");
        help.setTextSize(14);
        help.setTypeface(Ui.regular(this));
        help.setTextColor(Ui.INK2);
        LinearLayout.LayoutParams helpParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        helpParams.setMargins(0, Ui.dp(this, 8), 0, Ui.dp(this, 20));
        content.addView(help, helpParams);

        list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        content.addView(list);

        addButton = Ui.inkPillButton(this, "Add account", 48);
        addButton.setTextSize(15);
        addButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                int count = prefs.getInt("count", 2);
                if (count < MAX_ACCOUNTS) {
                    prefs.edit().putInt("count", count + 1).apply();
                    rebuild();
                }
            }
        });
        LinearLayout.LayoutParams addParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        addParams.setMargins(0, Ui.dp(this, 4), 0, 0);
        content.addView(addButton, addParams);

        root.addView(TabBar.build(this, TabBar.ACCOUNTS));

        setContentView(root);
        rebuild();
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Labels may have been edited since the list was built.
        rebuild();
    }

    private void rebuild() {
        if (list == null) {
            return;
        }
        list.removeAllViews();
        int count = prefs.getInt("count", 2);
        for (int slot = 1; slot <= count; slot++) {
            final int s = slot;

            LinearLayout card = new LinearLayout(this);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setBackground(Ui.pressableCard(this, 24));
            card.setElevation(Ui.dp(this, 5));
            card.setPadding(Ui.dp(this, 20), Ui.dp(this, 16),
                    Ui.dp(this, 20), Ui.dp(this, 16));
            card.setClickable(true);
            card.setFocusable(true);
            card.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    startActivity(new Intent(LauncherActivity.this, activityForSlot(s)));
                }
            });
            card.setOnLongClickListener(new View.OnLongClickListener() {
                @Override
                public boolean onLongClick(View v) {
                    renameDialog(s);
                    return true;
                }
            });

            TextView name = new TextView(this);
            name.setText(labelFor(prefs, s));
            name.setTextSize(17);
            name.setTypeface(Ui.semibold(this));
            name.setTextColor(Ui.INK);
            card.addView(name);

            TextView hint = new TextView(this);
            hint.setText("Tap to open");
            hint.setTextSize(13);
            hint.setTypeface(Ui.regular(this));
            hint.setTextColor(Ui.INK2);
            LinearLayout.LayoutParams hintParams = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT);
            hintParams.setMargins(0, Ui.dp(this, 3), 0, 0);
            card.addView(hint, hintParams);

            LinearLayout.LayoutParams cardParams = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT);
            cardParams.setMargins(0, 0, 0, Ui.dp(this, 12));
            list.addView(card, cardParams);
        }
        addButton.setVisibility(count < MAX_ACCOUNTS ? View.VISIBLE : View.GONE);
    }

    private void renameDialog(final int slot) {
        final EditText input = new EditText(this);
        input.setText(labelFor(prefs, slot));
        input.setSingleLine(true);
        new AlertDialog.Builder(this)
                .setTitle("Rename account")
                .setView(input)
                .setPositiveButton("Save", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        String t = input.getText().toString().trim();
                        if (!t.isEmpty()) {
                            prefs.edit().putString("label_" + slot, t).apply();
                        }
                        rebuild();
                    }
                })
                .setNegativeButton("Cancel", null)
                .show();
    }
}
