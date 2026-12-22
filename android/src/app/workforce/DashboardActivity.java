package app.workforce;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * The app's launcher screen: the Workforce web app, full screen.
 *
 * This activity runs in its own process (:dash). On process start,
 * WorkforceApplication calls WebView.setDataDirectorySuffix("dash"), so
 * the dashboard's cookies — the Workforce app's sign-in session — live
 * in a data directory that none of the Muse account profiles
 * (Account 1's default directory, or the :acct2–:acct4 suffixed
 * directories) ever touch.
 *
 * The server address is NOT built into the app. On first run a setup
 * panel asks for the address of your own Workforce server; it is saved
 * in SharedPreferences ("workforce" / "server_url") and used for every
 * load after that. The error panel offers "Change server address" to
 * fix a wrong or moved address. If the server cannot be reached (wrong
 * address, server down, phone offline), a plain error view explains
 * that and offers Retry instead of a blank white screen.
 *
 * Like the account screens, this contains NO automation and NO
 * JavaScript bridges. Sign-in to the Workforce app is done by the user,
 * by hand, inside the WebView. CookieManager.flush() is called on pause
 * so the session survives the app being killed.
 *
 * The WebView is the whole screen; the web UI's own navigation does
 * everything. Reload is pull-to-refresh (see PullRefreshLayout). The
 * one native hook is URL-scheme interception in the WebViewClient: the
 * web UI's Accounts view links to workforce://account/N ("Open in app"
 * on a Muse connection whose ref is slot-N) and workforce://accounts
 * ("Manage app accounts"); those open the matching native account
 * screen / the account picker, and the account screens' Dashboard
 * button comes back here. Every other URL loads exactly as before.
 */
public class DashboardActivity extends Activity {

    private static final String PREFS_NAME = "workforce";
    private static final String PREF_SERVER_URL = "server_url";

    private WebView webView;
    private PullRefreshLayout pullLayout;
    private LinearLayout errorPanel;
    private TextView errorDetail;
    private LinearLayout setupPanel;
    private EditText serverUrlInput;
    private boolean loadFailed;

    /** The saved Workforce server address, or null when not set yet. */
    static String savedServerUrl(Context ctx) {
        SharedPreferences prefs = ctx.getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        String url = prefs.getString(PREF_SERVER_URL, null);
        return (url == null || url.trim().isEmpty()) ? null : url.trim();
    }

    private void saveServerUrl(String url) {
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                .edit().putString(PREF_SERVER_URL, url).apply();
    }

    private void clearServerUrl() {
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                .edit().remove(PREF_SERVER_URL).apply();
    }

    /** Tidy a typed address: trim, drop a trailing slash, add a scheme. */
    private static String normaliseUrl(String raw) {
        String url = raw == null ? "" : raw.trim();
        while (url.endsWith("/")) {
            url = url.substring(0, url.length() - 1);
        }
        if (!url.isEmpty() && !url.startsWith("http://") && !url.startsWith("https://")) {
            url = "http://" + url;
        }
        return url;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);

        webView = new WebView(this);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);

        // The Workforce sign-in may pass through redirects; allow
        // third-party cookies inside this WebView so those work.
        cookieManager.setAcceptThirdPartyCookies(webView, true);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (request.isForMainFrame() && handleWorkforceUri(request.getUrl())) {
                    return true;
                }
                return false;
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleWorkforceUri(Uri.parse(url));
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                loadFailed = false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pullLayout.setRefreshing(false);
                if (!loadFailed) {
                    errorPanel.setVisibility(View.GONE);
                    webView.setVisibility(View.VISIBLE);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request,
                                        WebResourceError error) {
                if (request.isForMainFrame()) {
                    pullLayout.setRefreshing(false);
                    loadFailed = true;
                    errorDetail.setText(String.valueOf(error.getDescription()));
                    webView.setVisibility(View.GONE);
                    errorPanel.setVisibility(View.VISIBLE);
                }
            }
        });

        // ---- Error panel: a glass card on the canvas (hidden unless a
        // main-frame load fails) ----
        errorPanel = new LinearLayout(this);
        errorPanel.setOrientation(LinearLayout.VERTICAL);
        errorPanel.setPadding(Ui.dp(this, 24), Ui.dp(this, 24),
                Ui.dp(this, 24), Ui.dp(this, 24));
        errorPanel.setVisibility(View.GONE);

        LinearLayout errorCard = new LinearLayout(this);
        errorCard.setOrientation(LinearLayout.VERTICAL);
        errorCard.setBackground(Ui.glass(this, 24));
        errorCard.setElevation(Ui.dp(this, 6));
        errorCard.setPadding(Ui.dp(this, 24), Ui.dp(this, 24),
                Ui.dp(this, 24), Ui.dp(this, 24));
        errorPanel.addView(errorCard);

        TextView errorTitle = new TextView(this);
        errorTitle.setText("Couldn't load the Workforce dashboard");
        errorTitle.setTextSize(20);
        errorTitle.setTypeface(Ui.semibold(this));
        errorTitle.setTextColor(Ui.INK);
        errorCard.addView(errorTitle);

        TextView errorHelp = new TextView(this);
        errorHelp.setText("Check that this phone can reach your Workforce server "
                + "at the address you entered — the server running, the phone on "
                + "the same network or VPN — then tap Retry. If the server has "
                + "moved, change the address instead.");
        errorHelp.setTextSize(14);
        errorHelp.setTypeface(Ui.regular(this));
        errorHelp.setTextColor(Ui.INK2);
        LinearLayout.LayoutParams helpParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        helpParams.setMargins(0, Ui.dp(this, 8), 0, 0);
        errorCard.addView(errorHelp, helpParams);

        errorDetail = new TextView(this);
        errorDetail.setTextSize(13);
        errorDetail.setTypeface(Ui.mono(this));
        errorDetail.setTextColor(Ui.INK2);
        LinearLayout.LayoutParams detailParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        detailParams.setMargins(0, Ui.dp(this, 8), 0, 0);
        errorCard.addView(errorDetail, detailParams);

        TextView retryButton = Ui.inkPillButton(this, "Retry", 48);
        retryButton.setTextSize(15);
        retryButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                reloadDashboard();
            }
        });
        LinearLayout.LayoutParams retryParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        retryParams.setMargins(0, Ui.dp(this, 20), 0, 0);
        errorCard.addView(retryButton, retryParams);

        TextView changeButton = Ui.ghostPillButton(this, "Change server address", 48);
        changeButton.setTextSize(15);
        changeButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String current = savedServerUrl(DashboardActivity.this);
                clearServerUrl();
                showSetup(current);
            }
        });
        LinearLayout.LayoutParams changeParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        changeParams.setMargins(0, Ui.dp(this, 10), 0, 0);
        errorCard.addView(changeButton, changeParams);

        // ---- First-run setup panel: shown until a server address is
        // saved. Same glass-card shape as the error panel. ----
        setupPanel = new LinearLayout(this);
        setupPanel.setOrientation(LinearLayout.VERTICAL);
        setupPanel.setPadding(Ui.dp(this, 24), Ui.dp(this, 24),
                Ui.dp(this, 24), Ui.dp(this, 24));
        setupPanel.setVisibility(View.GONE);

        LinearLayout setupCard = new LinearLayout(this);
        setupCard.setOrientation(LinearLayout.VERTICAL);
        setupCard.setBackground(Ui.glass(this, 24));
        setupCard.setElevation(Ui.dp(this, 6));
        setupCard.setPadding(Ui.dp(this, 24), Ui.dp(this, 24),
                Ui.dp(this, 24), Ui.dp(this, 24));
        setupPanel.addView(setupCard);

        TextView setupTitle = new TextView(this);
        setupTitle.setText("Connect to your Workforce server");
        setupTitle.setTextSize(20);
        setupTitle.setTypeface(Ui.semibold(this));
        setupTitle.setTextColor(Ui.INK);
        setupCard.addView(setupTitle);

        TextView setupHelp = new TextView(this);
        setupHelp.setText("Enter the address of the Workforce server you run — "
                + "the same address you open in a browser, including the port "
                + "if it has one (for example http://192.168.1.20:8791). "
                + "It is saved on this phone only.");
        setupHelp.setTextSize(14);
        setupHelp.setTypeface(Ui.regular(this));
        setupHelp.setTextColor(Ui.INK2);
        LinearLayout.LayoutParams setupHelpParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        setupHelpParams.setMargins(0, Ui.dp(this, 8), 0, 0);
        setupCard.addView(setupHelp, setupHelpParams);

        serverUrlInput = new EditText(this);
        serverUrlInput.setHint("http://192.168.1.20:8791");
        serverUrlInput.setTextSize(15);
        serverUrlInput.setSingleLine(true);
        LinearLayout.LayoutParams inputParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        inputParams.setMargins(0, Ui.dp(this, 16), 0, 0);
        setupCard.addView(serverUrlInput, inputParams);

        TextView saveButton = Ui.inkPillButton(this, "Save and open", 48);
        saveButton.setTextSize(15);
        saveButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String url = normaliseUrl(serverUrlInput.getText().toString());
                if (url.isEmpty()) {
                    serverUrlInput.setError("Enter your server address");
                    return;
                }
                saveServerUrl(url);
                setupPanel.setVisibility(View.GONE);
                webView.setVisibility(View.VISIBLE);
                webView.loadUrl(url);
            }
        });
        LinearLayout.LayoutParams saveParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        saveParams.setMargins(0, Ui.dp(this, 20), 0, 0);
        setupCard.addView(saveButton, saveParams);

        // ---- The WebView is the whole screen. Pull-to-refresh wraps
        // it; the error and setup panels overlay the same frame. No
        // native bars anywhere on this screen. ----
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Ui.CANVAS);

        pullLayout = new PullRefreshLayout(this);
        pullLayout.wrap(webView);
        pullLayout.setOnRefreshListener(new PullRefreshLayout.OnRefreshListener() {
            @Override
            public void onRefresh() {
                reloadDashboard();
            }
        });
        root.addView(pullLayout, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(errorPanel, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(setupPanel, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(root);

        String url = savedServerUrl(this);
        if (url == null) {
            showSetup(null);
        } else if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(url);
        }
    }

    /** Show the setup panel (WebView and error panel hidden). */
    private void showSetup(String prefill) {
        loadFailed = false;
        errorPanel.setVisibility(View.GONE);
        webView.setVisibility(View.GONE);
        if (prefill != null) {
            serverUrlInput.setText(prefill);
        }
        setupPanel.setVisibility(View.VISIBLE);
    }

    /**
     * The workforce:// scheme — the web UI's only way to ask the shell
     * for a native screen:
     *   workforce://account/N  (N = 1..4) -> that slot's account screen
     *   workforce://accounts              -> the account picker
     * Returns true when the URL was handled (or is a workforce:// URL we
     * don't recognise — swallow those rather than showing a WebView
     * error page); false for everything else, which loads normally.
     */
    private boolean handleWorkforceUri(Uri uri) {
        if (uri == null || !"workforce".equals(uri.getScheme())) {
            return false;
        }
        String host = uri.getHost();
        if ("accounts".equals(host)) {
            Intent i = new Intent(this, LauncherActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            startActivity(i);
        } else if ("account".equals(host)) {
            int slot = -1;
            if (!uri.getPathSegments().isEmpty()) {
                try {
                    slot = Integer.parseInt(uri.getPathSegments().get(0));
                } catch (NumberFormatException ignored) {
                    slot = -1;
                }
            }
            if (slot >= 1 && slot <= LauncherActivity.MAX_ACCOUNTS) {
                startActivity(new Intent(this, LauncherActivity.activityForSlot(slot)));
            }
        }
        return true;
    }

    /**
     * Reload entry point, shared by the error panel's Retry button and
     * pull-to-refresh. If the error panel is showing, a plain reload()
     * would just fail again in place, so re-run the full load instead;
     * otherwise reload the current page.
     */
    private void reloadDashboard() {
        if (errorPanel.getVisibility() == View.VISIBLE) {
            String url = savedServerUrl(this);
            if (url == null) {
                showSetup(null);
                return;
            }
            loadFailed = false;
            errorPanel.setVisibility(View.GONE);
            webView.setVisibility(View.VISIBLE);
            webView.loadUrl(url);
        } else {
            webView.reload();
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
        // Persist cookies to disk so the sign-in session survives the
        // app being killed.
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.getVisibility() == View.VISIBLE
                && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }
}
