#!/usr/bin/env bash
set -euo pipefail
logs="$RUNNER_TEMP/smoke-logs"
mkdir -p "$logs"
if [[ "$1" == test ]]; then
  touch "$RUNNER_TEMP/smoke-started"
  trap 'adb logcat -d > "$logs/logcat.txt" || true; adb exec-out screencap -p > "$logs/failure.png" || true' ERR
fi

# The runner can continue after a failed pre-launch hook. Assert twice.
version=$("$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --version)
echo "sdkmanager $version"
[[ "$version" =~ ^([0-9]+) ]] && (( BASH_REMATCH[1] >= 22 )) || exit 1
grep -Fx 'target=android-37.0' "$ANDROID_AVD_HOME/clipvault17.ini"
if [[ "$1" == preflight ]]; then exit 0; fi

for _ in {1..90}; do
  if adb shell service check input | grep -q 'input: found'; then break; fi
  sleep 1
done
adb shell service check input | grep 'input: found'
test "$(adb shell getprop ro.build.version.sdk)" = 37
test "$(adb shell getconf PAGE_SIZE)" = 16384
echo 'Android 17 google_apis_ps16k x86_64 PAGE_SIZE=16384'
adb shell settings put system screen_off_timeout 1800000
adb shell wm dismiss-keyguard
cd current
node scripts/smoke-android-emulator.mjs --connected --baseline "$RUNNER_TEMP/v0.2.0.apk" --apk "$RUNNER_TEMP/current.apk"
