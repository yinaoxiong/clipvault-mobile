#!/usr/bin/env bash
set -euo pipefail
cd "$RUNNER_TEMP"
bt=$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)
trap 'rm -f smoke.p12' EXIT
keytool -genkeypair -keystore smoke.p12 -storetype PKCS12 -alias smoke -storepass smoke-only \
  -keyalg RSA -keysize 2048 -validity 2 -dname 'CN=Disposable ClipVault Emulator Test'
for version in v0.2.0 current; do
  input="$version-x86_64-unsigned.apk"
  if "$bt/apksigner" verify "$input" 2>/dev/null; then
    echo "Refusing signed input: $input" >&2
    exit 1
  fi
  "$bt/zipalign" -P 16 -f 4 "$input" "$version-aligned.apk"
  "$bt/apksigner" sign --ks smoke.p12 --ks-pass pass:smoke-only --out "$version.apk" "$version-aligned.apk"
  "$bt/zipalign" -c -P 16 4 "$version.apk"
  "$bt/apksigner" verify --print-certs "$version.apk" | tee "$version.certs"
  grep 'certificate SHA-256 digest:' "$version.certs" > "$version.pin"
done
cmp v0.2.0.pin current.pin
echo "Verified both APKs with the same ephemeral certificate and 16 KiB alignment"
