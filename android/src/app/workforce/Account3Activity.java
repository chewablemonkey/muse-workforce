package app.workforce;

/**
 * Account 3 — runs in process :acct3 with WebView data directory suffix
 * "acct3" (set in WorkforceApplication), fully isolated from the other accounts.
 */
public class Account3Activity extends WebAccountActivity {
    @Override
    protected int slot() {
        return 3;
    }
}
