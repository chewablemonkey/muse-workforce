package app.workforce;

import android.app.ActivityManager;
import android.app.Application;
import android.content.Context;
import android.os.Build;
import android.webkit.WebView;

import java.io.BufferedReader;
import java.io.FileReader;

/**
 * Application class for the multi-account Muse PoC.
 *
 * Android allows only ONE WebView data directory per process, and
 * WebView.setDataDirectorySuffix() must be called before any WebView is
 * created in that process. Each account (2..4) runs in its own process
 * (:acct2, :acct3, :acct4), and the Dashboard runs in :dash; on process
 * start we detect the process name and set the matching suffix here, in
 * Application.onCreate — the earliest code that runs in the process — so
 * cookies and web storage for that account (or the dashboard's SSO
 * session) live in a directory nothing else touches.
 *
 * Account 1 deliberately runs in the MAIN process and does NOT set a
 * suffix: it uses the default WebView data directory, which is exactly
 * where v0.1 of this app kept its data, so an existing v0.1 sign-in
 * carries over untouched. The default directory is used by Account 1
 * alone, so isolation between accounts is preserved.
 */
public class WorkforceApplication extends Application {

    @Override
    public void onCreate() {
        super.onCreate();
        String proc = currentProcessName();
        if (proc != null) {
            int idx = proc.lastIndexOf(':');
            if (idx >= 0) {
                String suffix = proc.substring(idx + 1); // e.g. "acct2", "dash"
                if (suffix.startsWith("acct") || suffix.equals("dash")) {
                    WebView.setDataDirectorySuffix(suffix);
                }
            }
        }
    }

    private String currentProcessName() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return Application.getProcessName();
        }
        // Fallback for API 26/27: /proc/self/cmdline, first NUL-terminated token.
        try {
            BufferedReader r = new BufferedReader(new FileReader("/proc/self/cmdline"));
            String s = r.readLine();
            r.close();
            if (s != null) {
                int z = s.indexOf('\0');
                if (z >= 0) {
                    s = s.substring(0, z);
                }
                return s.trim();
            }
        } catch (Exception ignored) {
            // fall through to ActivityManager
        }
        int pid = android.os.Process.myPid();
        ActivityManager am = (ActivityManager) getSystemService(Context.ACTIVITY_SERVICE);
        if (am != null && am.getRunningAppProcesses() != null) {
            for (ActivityManager.RunningAppProcessInfo info : am.getRunningAppProcesses()) {
                if (info.pid == pid) {
                    return info.processName;
                }
            }
        }
        return null;
    }
}
