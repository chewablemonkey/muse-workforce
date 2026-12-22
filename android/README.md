# Workforce Android shell

A thin native shell around your Workforce server: a full-screen dashboard
WebView, plus four isolated "account slots" that hold Muse sign-ins.

- **Dashboard** — the Workforce web app itself. On first run it asks for
  **your Workforce server address** (saved on the phone, in
  SharedPreferences); nothing is built in. The error screen offers
  *Change server address* if the server moves.
- **Accounts (slots 1–4)** — each slot is a WebView with its own process
  and its own cookie/data directory, signed in to a Muse account by
  hand, in the app. The web app links a Muse connection to a slot, and
  its *Open in app* links (`workforce://account/N`) jump straight to the
  matching slot here. Sign-ins never leave the phone — the server only
  ever knows the slot number.

## Layout

- `src/app/workforce/` — the Java sources (package `app.workforce`, no
  Gradle, no dependencies beyond the Android SDK).
- `assets/fonts/` — the two typefaces the native screens use.
- `AndroidManifest.xml` — dashboard in its own `:dash` process; accounts
  2–4 in `:acct2`–`:acct4`; account 1 in the main process.
- `build.sh` — builds `workforce.apk` with the SDK build-tools directly.

## Build

Needs JDK 17+ and the Android SDK (platform android-34, build-tools
34.0.0):

```sh
ANDROID_SDK_ROOT=~/Android/Sdk ./build.sh
```

The APK is signed with a locally generated debug key
(`debug.keystore`, created on first build — never commit it). Sign with
your own release key before distributing.

## Not included: live link

An earlier experimental build could inject a helper script into a
signed-in Muse session to deep-link conversations ("live link"). That
component is **not part of this public shell** and is marked **in
development**: the dashboard and account slots work without it, and the
web app's slot links open the right account screen either way.
