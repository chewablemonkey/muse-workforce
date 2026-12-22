package app.workforce;

/**
 * Account 2 — runs in process :acct2 with WebView data directory suffix
 * "acct2" (set in WorkforceApplication), fully isolated from the other accounts.
 */
public class Account2Activity extends WebAccountActivity {
    @Override
    protected int slot() {
        return 2;
    }
}
