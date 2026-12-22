package app.workforce;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Base class for the per-account WebView screens.
 *
 * Each concrete subclass runs in its own process (see AndroidManifest.xml)
 * and therefore gets its own WebView data directory (see WorkforceApplication),
 * so cookies and web storage are fully isolated per account.
 *
 * Layout: a small top bar (account label + "Dashboard" button back to
 * the dashboard) above a full-width WebView loading https://muse.ai.
 *
 * Deliberately contains NO automation, NO request interception, NO cookie
 * extraction and NO JavaScript bridges. Sign-in is done by the user, by
 * hand, inside the WebView. CookieManager.flush() is called on pause so
 * the session is written to disk and survives the app being killed.
 *
 * v0.4 visual pass: the top bar is a floating glass pill on the warm
 * canvas (account label in Be Vietnam Pro SemiBold, "Accounts" as a
 * ghost pill). Behaviour is unchanged from v0.3.
 *
 * v0.6: the back button is now "Dashboard" and returns to
 * DashboardActivity — these screens are reached FROM the web UI (its
 * workforce://account/N links), so the way back is to the dashboard,
 * not the picker. The picker is still reachable via the web UI's
 * "Manage app accounts" link and the picker's own tab bar.
 */
public abstract class WebAccountActivity extends Activity {

    /** The account slot (1..4) this activity serves. */
    protected abstract int slot();

    /**
     * Optional extra top-bar action for one account (default: none).
     * Account 1 uses it for the live link test entry button.
     */
    protected View extraBarAction() {
        return null;
    }

    private WebView webView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        SharedPreferences prefs = getSharedPreferences(LauncherActivity.PREFS, MODE_PRIVATE);
        String label = LauncherActivity.labelFor(prefs, slot());

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);

        webView = new WebView(this);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);

        // Sign-in flows may pass through related Meta domains; allow
        // third-party cookies inside this WebView so those redirects work.
        cookieManager.setAcceptThirdPartyCookies(webView, true);

        // Keep navigation inside the app instead of handing off to a browser.
        webView.setWebViewClient(new WebViewClient());

        // ---- Top bar: floating glass pill, account label + Dashboard ----
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Ui.CANVAS);

        LinearLayout barWrap = new LinearLayout(this);
        barWrap.setOrientation(LinearLayout.VERTICAL);
        barWrap.setPadding(Ui.dp(this, 12), Ui.dp(this, 12),
                Ui.dp(this, 12), 0);
        root.addView(barWrap);

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setBackground(Ui.glass(this, 24));
        bar.setElevation(Ui.dp(this, 5));
        bar.setPadding(Ui.dp(this, 18), Ui.dp(this, 5),
                Ui.dp(this, 5), Ui.dp(this, 5));
        bar.setGravity(android.view.Gravity.CENTER_VERTICAL);
        barWrap.addView(bar);

        TextView title = new TextView(this);
        title.setText(label);
        title.setTextSize(16);
        title.setTypeface(Ui.semibold(this));
        title.setTextColor(Ui.INK);
        bar.addView(title, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        View extra = extraBarAction();
        if (extra != null) {
            LinearLayout.LayoutParams extraParams = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            extraParams.setMargins(0, 0, Ui.dp(this, 8), 0);
            bar.addView(extra, extraParams);
        }

        TextView dashboardButton = Ui.ghostPillButton(this, "Dashboard", 40);
        dashboardButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                Intent i = new Intent(WebAccountActivity.this, DashboardActivity.class);
                i.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                startActivity(i);
            }
        });
        bar.addView(dashboardButton);

        LinearLayout.LayoutParams webParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f);
        webParams.setMargins(0, Ui.dp(this, 12), 0, 0);
        root.addView(webView, webParams);

        setContentView(root);

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl("https://muse.ai");
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) {
            webView.saveState(outState);
        }
    }

    @Override
    protected void onPause() {
        // Persist cookies to disk so the session survives the app being killed.
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }
}
