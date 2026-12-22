package app.workforce;

/**
 * Account 4 — runs in process :acct4 with WebView data directory suffix
 * "acct4" (set in WorkforceApplication), fully isolated from the other accounts.
 */
public class Account4Activity extends WebAccountActivity {
    @Override
    protected int slot() {
        return 4;
    }
}
