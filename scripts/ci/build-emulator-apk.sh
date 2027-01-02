#!/usr/bin/env bash
set -euo pipefail
cd "$1"
npm ci
npx --no-install expo prebuild --platform android --clean --no-install
cd android
./gradlew :app:assembleRelease --no-daemon --max-workers=2 -Dorg.gradle.parallel=false -PreactNativeArchitectures=x86_64
apk=app/build/outputs/apk/release/app-release-unsigned.apk
test -s "$apk"
bt=$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)
if "$bt/apksigner" verify "$apk" 2>/dev/null; then
  echo 'Unexpected signed input' >&2
  exit 1
fi
cp "$apk" "$RUNNER_TEMP/$2-x86_64-unsigned.apk"
echo "Built $2-x86_64-unsigned.apk"
