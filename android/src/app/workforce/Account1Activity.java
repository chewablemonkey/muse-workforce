package app.workforce;

/**
 * Account 1 — runs in the MAIN process and uses the default WebView data
 * directory, so an existing sign-in carries over untouched. No other
 * account uses that directory. (Accounts 2–4 each run in their own
 * process with their own data directory — see WorkforceApplication.)
 */
public class Account1Activity extends WebAccountActivity {
    @Override
    protected int slot() {
        return 1;
    }
}
