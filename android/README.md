# NEOTHAIS RTC — Android system keyboard

An `InputMethodService` that hosts the web prototype in a WebView and turns its output
into `InputConnection` calls. The gesture engine is not reimplemented: `geometry.js`,
`layout.js` and `engine.js` are the same files the browser demo runs and the 127-test suite
covers, staged into the APK's assets at build time from the repo root. There is one source
of truth for the input logic.

```
android/app/src/main/java/com/hadalpoint/neothais/
  NeothaisInputMethodService.java   the IME: WebView host + JS→InputConnection bridge
  SetupActivity.java                walks the two steps Android requires to enable an IME
```

## Installing

The APK is debug-signed, so Android will treat it as an app from an unknown source.

```
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Or copy the APK to the phone and tap it. Then:

1. Open **NEOTHAIS RTC** from the launcher.
2. **Enable the keyboard** — Settings shows a warning about input methods being able to
   collect what you type. It is the standard warning for every third-party keyboard. This
   one has no `INTERNET` permission (check the manifest), stores nothing, and holds only
   `VIBRATE`.
3. **Switch to it.** The pill at the bottom centre of the keyboard reopens the picker if
   you need to get back to your usual one.

## How to type

Same gestures as the web prototype:

| gesture | result |
| :--- | :--- |
| tap a zone | its primary letter — A O I N left, H S T E right |
| flick out of a zone | the letter on that edge |
| sweep along the arc to the next zone | a bigram: T→H `th`, N→I `in`, S→T `st`, A→O `an` |
| hold 350 ms | radial numbers and symbols |
| flick left on A | shift; again for caps lock |
| flick down / up / right on H | space / backspace / enter |
| flick up on H and keep holding | delete repeatedly, accelerating |
| tap a suggestion chip | swap the typed prefix for that word |
| swipe on H and keep holding | delete repeatedly, accelerating — works on the inward swipe too |

The four buttons between the arcs open the emoji picker, the symbol picker (`=` and the rest
of what the radial layers have no room for), the settings panel, and the system keyboard
switcher. Settings covers letter size, hint density, suggestions, haptics, reduced
motion, keyboard height and layout; it is reachable from the keyboard itself because as a
system keyboard there is nowhere else to put it.

Suggestions appear in the strip above the arcs and are only ever applied by tapping one —
space and enter never substitute anything. The word list is bundled, and the app has no
`INTERNET` permission, so nothing you type can leave the device.

## Building

No root needed anywhere; everything lives under `~/android-toolchain`.

```sh
# JDK 17 (Android Gradle Plugin 8.5 requires it)
curl -sL "$(curl -s 'https://api.adoptium.net/v3/assets/feature_releases/17/ga?architecture=x64&image_type=jdk&os=linux&page_size=1&vendor=eclipse' \
  | python3 -c "import sys,json;print(json.load(sys.stdin)[0]['binaries'][0]['package']['link'])")" -o jdk17.tar.gz
tar xzf jdk17.tar.gz

# Android SDK
curl -sL -o cmdline-tools.zip https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
unzip -q cmdline-tools.zip && mkdir -p sdk/cmdline-tools && mv cmdline-tools sdk/cmdline-tools/latest
yes | sdk/cmdline-tools/latest/bin/sdkmanager --sdk_root="$PWD/sdk" --licenses
sdk/cmdline-tools/latest/bin/sdkmanager --sdk_root="$PWD/sdk" "platform-tools" "platforms;android-34" "build-tools;34.0.0"

# Gradle 8.7
curl -sL -o gradle.zip https://services.gradle.org/distributions/gradle-8.7-bin.zip && unzip -q gradle.zip
```

Then, from this directory:

```sh
export JAVA_HOME=~/android-toolchain/jdk-17.0.20.1+1
export ANDROID_HOME=~/android-toolchain/sdk
export PATH="$JAVA_HOME/bin:$PATH"
~/android-toolchain/gradle-8.7/bin/gradle --no-daemon assembleDebug
```

Output: `app/build/outputs/apk/debug/app-debug.apk` (~507 KB).

## Two implementation details worth knowing

**Assets are served over `https://appassets.androidplatform.net`, not `file://`.** ES module
imports are subject to CORS and every `file://` document has a null origin, so the module
graph will not load from `file://` at all. `WebViewAssetLoader` gives the page a real
origin. This is why `androidx.webkit` is the app's only dependency.

**Restricted settings will crash a launcher screen.** `Settings.Secure.ENABLED_INPUT_METHODS`
and `DEFAULT_INPUT_METHOD` became unreadable to apps targeting SDK 34+, and reading them
throws `SecurityException` rather than returning null. Whether the keyboard is enabled comes
from `InputMethodManager.getEnabledInputMethodList()`; there is no supported way to read
which IME is *selected*, so the service records its own last use in `SharedPreferences`.

**Bridge methods hop to the main thread.** `@JavascriptInterface` methods are called on a
WebView worker thread, but `InputConnection` must only be touched on the main thread.
Every bridge method posts to a main-looper `Handler`.

## Known limitations

- **Partly verified on hardware.** Installs and runs on a Samsung SM-S948U (Android 16,
  SDK 36, 384 dp wide): the IME registers with the system, the setup screen renders, and
  nothing crashes. The web layer was separately driven through a stubbed bridge at the real
  keyboard size — every tap, flick, chord, modifier and both symbol layers route correctly.
  Not yet measured: WebView touch latency and thumb ergonomics with the keyboard actually
  selected.
- **WebView, not native drawing.** This reuses the tested engine at the cost of some input
  latency versus a Kotlin/Canvas implementation. If it feels sluggish, the port target is
  `engine.js` → Kotlin; the geometry and layout modules are deliberately dependency-free to
  make that mechanical.
- **Keyboard height is a constant** (`KEYBOARD_HEIGHT_DP = 196`). Past roughly this height
  the extra space sits above the arcs rather than enlarging them, because the radii scale
  with surface *width* (§2.1) and are capped so the two arcs cannot overlap.

  The height has to be carried by the *children* of the returned view.
  `InputMethodService.setInputView()` discards the LayoutParams you give it and re-adds the
  view as `MATCH_PARENT x WRAP_CONTENT`, so setting the height on the container alone is
  silently ignored. The symptom is a keyboard about 125dp tall whose arcs have shrunk to
  meet their vertical-headroom clamp — small, cramped lettering, and nothing in the log.
