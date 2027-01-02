#!/usr/bin/env bash
set -euo pipefail
logs="$RUNNER_TEMP/smoke-logs"
mkdir -p "$logs"
if [[ "$1" == test ]]; then
  touch "$RUNNER_TEMP/smoke-started"
  trap 'adb logcat -d > "$logs/logcat.txt" || true; adb exec-out screencap -p > "$logs/failure.png" || true' ERR
fi

# The runner can continue after a failed pre-launch hook. Assert twice.
latest="$ANDROID_HOME/cmdline-tools/latest"
grep -Fx 'Pkg.Revision=23.0' "$latest/source.properties"
echo "cmdline-tools 23 launcher: $("$latest/bin/sdkmanager" --version)"
# 23.0's launcher reports the Android CLI version (1.x). Independently check
# this SDK and system image using Google's last standalone sdkmanager.
manager="$RUNNER_TEMP/sdk-audit/cmdline-tools/bin/sdkmanager"
version=$("$manager" --sdk_root="$ANDROID_HOME" --version)
echo "sdkmanager $version"
[[ "$version" =~ ^([0-9]+) ]] && (( BASH_REMATCH[1] >= 22 )) || exit 1
"$manager" --sdk_root="$ANDROID_HOME" --list_installed > "$logs/installed.txt"
grep -F 'system-images;android-37.0;google_apis_ps16k;x86_64' "$logs/installed.txt"
cat "$ANDROID_AVD_HOME/clipvault17.ini"
grep -Fx 'target=android-37.0' "$ANDROID_AVD_HOME/clipvault17.ini"
if [[ "$1" == preflight ]]; then exit 0; fi

for _ in {1..90}; do
  if adb shell service check input | grep -q 'input: found'; then break; fi
  sleep 1
done
adb shell service check input | grep 'input: found'
test "$(adb shell getprop ro.build.version.sdk)" = 37
adb shell getprop ro.build.version.sdk
adb shell getconf PAGE_SIZE
test "$(adb shell getconf PAGE_SIZE)" = 16384
echo 'Android 17 google_apis_ps16k x86_64 PAGE_SIZE=16384'
adb shell settings put system screen_off_timeout 1800000
adb shell wm dismiss-keyguard
cd current
node scripts/smoke-android-emulator.mjs --connected --baseline "$RUNNER_TEMP/v0.2.0.apk" --apk "$RUNNER_TEMP/current.apk"
