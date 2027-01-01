import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readHiddenPasswordFromTty } from './signing-password-prompt.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

const FORBIDDEN_PERMISSIONS = [
  'android.permission.CAMERA',
  'android.permission.READ_EXTERNAL_STORAGE',
  'android.permission.WRITE_EXTERNAL_STORAGE',
  'android.permission.READ_MEDIA_IMAGES',
  'android.permission.READ_MEDIA_VIDEO',
  'android.permission.READ_MEDIA_AUDIO',
  'android.permission.SYSTEM_ALERT_WINDOW',
  'android.permission.BIND_ACCESSIBILITY_SERVICE',
  'android.permission.RECORD_AUDIO',
]

function parseArgs(argv) {
  let arch = 'arm64-v8a'
  let outDir = path.join(repoRoot, 'release')
  let skipPrebuild = false
  let skipBuild = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--arch' && argv[i + 1]) arch = argv[++i]
    else if (arg === '--out' && argv[i + 1]) outDir = path.resolve(argv[++i])
    else if (arg === '--skip-prebuild') skipPrebuild = true
    else if (arg === '--skip-build') skipBuild = true
  }
  return { arch, outDir, skipPrebuild, skipBuild }
}

function resolveSigningPaths() {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  const signingDir = process.env.ANDROID_SIGNING_DIR || path.join(configHome, 'android-signing')
  const keystorePath = process.env.ANDROID_SIGNING_KEYSTORE || path.join(signingDir, 'clipvault-release.p12')
  const passwordFile = process.env.ANDROID_SIGNING_PASSWORD_FILE || path.join(signingDir, 'clipvault-release.pass')
  return { signingDir, keystorePath, passwordFile }
}

function assertStrictPerms(filePath, expectedOctal) {
  const st = statSync(filePath)
  const mode = (st.mode & 0o777).toString(8)
  if (mode !== expectedOctal) {
    throw new Error(`Expected mode ${expectedOctal} on ${filePath}, got ${mode}`)
  }
}

async function readSigningPassword(passwordFile) {
  if (process.env.ANDROID_SIGNING_PASSWORD) {
    return process.env.ANDROID_SIGNING_PASSWORD.replace(/[\r\n]+$/g, '')
  }
  if (existsSync(passwordFile)) {
    assertStrictPerms(passwordFile, '600')
    return readFileSync(passwordFile, 'utf8').replace(/[\r\n]+$/g, '')
  }
  if (!process.stdin.isTTY) {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    const pw = Buffer.concat(chunks).toString('utf8').replace(/[\r\n]+$/g, '')
    if (!pw) throw new Error('No signing password supplied via file, env, or stdin')
    return pw
  }
  // Hidden interactive prompt when user removed .pass after backing up to Bitwarden
  return await readHiddenPasswordFromTty(process.stdin, process.stdout)
}

async function main() {
  const { arch, outDir, skipPrebuild, skipBuild } = parseArgs(process.argv.slice(2))
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  const signingMeta = JSON.parse(readFileSync(path.join(repoRoot, 'scripts', 'android-signing.json'), 'utf8'))
  const expectedCert = String(signingMeta.certificateSha256 || '').toLowerCase()
  const keyAlias = String(signingMeta.alias || '')
  if (!/^[0-9a-f]{64}$/.test(expectedCert) || !keyAlias) {
    throw new Error('scripts/android-signing.json must declare non-empty alias and 64-hex certificateSha256')
  }

  const { keystorePath, passwordFile } = resolveSigningPaths()
  if (!existsSync(keystorePath)) {
    throw new Error(`Missing Android keystore at ${keystorePath}`)
  }
  const absKeystore = path.resolve(keystorePath)
  if (absKeystore.startsWith(repoRoot + path.sep)) {
    throw new Error('Signing keystore must live outside the repository')
  }
  assertStrictPerms(path.dirname(absKeystore), '700')
  assertStrictPerms(absKeystore, '600')

  const signingPassword = await readSigningPassword(passwordFile)
  const image = process.env.CLIPVAULT_ANDROID_BUILDER_IMAGE || 'clipvault-android-builder:local'
  const archTag = arch === 'arm64-v8a' ? 'arm64' : arch.replaceAll(',', '-')
  const finalName = `clipvault-mobile-v${pkg.version}-${archTag}.apk`
  mkdirSync(outDir, { recursive: true })

  // 1. Key-free Docker build producing unsigned release APK
  if (!skipBuild) {
    const prebuildStep = skipPrebuild
      ? ''
      : 'npx expo prebuild --platform android --clean --no-install && '
    const buildCmd =
      `${prebuildStep}rm -rf android/app/build/generated/assets android/app/build/outputs/apk/release && ` +
      `cd android && ./gradlew assembleRelease --no-daemon --max-workers=2 -Dorg.gradle.parallel=false -PreactNativeArchitectures=${arch}`

    const buildRes = spawnSync('node', [path.join(repoRoot, 'scripts', 'run-docker-android.mjs'), buildCmd], {
      stdio: 'inherit',
    })
    if (buildRes.status !== 0) process.exit(buildRes.status ?? 1)
  }

  const releaseOutDir = path.join(repoRoot, 'android', 'app', 'build', 'outputs', 'apk', 'release')
  const unsignedApk = existsSync(path.join(releaseOutDir, 'app-release-unsigned.apk'))
    ? path.join(releaseOutDir, 'app-release-unsigned.apk')
    : path.join(releaseOutDir, 'app-release.apk')
  if (!existsSync(unsignedApk)) {
    throw new Error(`Unsigned release APK not found in ${releaseOutDir}`)
  }

  // 2. Isolated offline (--network none) signing + zipalign -P 16 4 + apksigner verify + aapt2 permissions gate
  const staging = mkdtempSync(path.join(os.tmpdir(), 'clipvault-sign-'))
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000
  const gid = typeof process.getgid === 'function' ? process.getgid() : 1000
  try {
    const signScript = `
set -euo pipefail
BT_DIR=$(ls -1d "$ANDROID_HOME"/build-tools/* | sort -V | tail -n 1)
"$BT_DIR/zipalign" -f -P 16 4 /input/unsigned.apk /work/aligned.apk
"$BT_DIR/zipalign" -c -P 16 4 /work/aligned.apk
"$BT_DIR/apksigner" sign \\
  --v4-signing-enabled false \\
  --ks /signing/keystore.p12 \\
  --ks-type PKCS12 \\
  --ks-key-alias "${keyAlias}" \\
  --ks-pass env:CLIPVAULT_KS_PASS \\
  --key-pass env:CLIPVAULT_KS_PASS \\
  --out /output/${finalName} \\
  /work/aligned.apk
VERIFY_OUT=$("$BT_DIR/apksigner" verify --verbose --print-certs /output/${finalName})
echo "$VERIFY_OUT"
ACTUAL_SHA=$(echo "$VERIFY_OUT" | grep -i 'certificate SHA-256 digest:' | head -n 1 | awk '{print tolower($NF)}')
if [ "$ACTUAL_SHA" != "${expectedCert}" ]; then
  echo "Certificate SHA-256 mismatch: expected ${expectedCert}, got $ACTUAL_SHA" >&2
  exit 1
fi
PERMS=$("$BT_DIR/aapt2" dump permissions /output/${finalName})
echo "$PERMS"
for p in ${FORBIDDEN_PERMISSIONS.join(' ')}; do
  if echo "$PERMS" | grep -Fq "$p"; then
    echo "Forbidden Android permission found in APK: $p" >&2
    exit 1
  fi
done
chown ${uid}:${gid} /output/${finalName}
`
    const signRes = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'none',
        '--label',
        'io.clipvault.mobile.role=android-sign',
        '-v',
        `${unsignedApk}:/input/unsigned.apk:ro`,
        '-v',
        `${absKeystore}:/signing/keystore.p12:ro`,
        '-v',
        `${staging}:/work`,
        '-v',
        `${outDir}:/output`,
        '-e',
        'CLIPVAULT_KS_PASS',
        image,
        'bash',
        '-lc',
        signScript,
      ],
      {
        stdio: 'inherit',
        env: { ...process.env, CLIPVAULT_KS_PASS: signingPassword },
      },
    )
    if (signRes.status !== 0) process.exit(signRes.status ?? 1)

    const finalApkPath = path.join(outDir, finalName)
    const sha256 = createHash('sha256').update(readFileSync(finalApkPath)).digest('hex')
    writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), `${sha256}  ${finalName}\n`, 'utf8')
    console.log(`\nSigned & verified APK: ${finalApkPath}\nSHA-256: ${sha256}`)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
