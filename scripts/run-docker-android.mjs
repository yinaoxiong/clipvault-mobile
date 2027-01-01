import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const image = process.env.CLIPVAULT_ANDROID_BUILDER_IMAGE || 'clipvault-android-builder:local'
const cmd = process.argv.slice(2).join(' ')
if (!cmd) {
  console.error('Usage: node scripts/run-docker-android.mjs "<shell command inside container>"')
  process.exit(2)
}

const uid = typeof process.getuid === 'function' ? process.getuid() : 1000
const gid = typeof process.getgid === 'function' ? process.getgid() : 1000

const extraMounts = []
const extraEnv = []
const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
const downloadsCfg = process.env.BUILD_DOWNLOADS_CONFIG || path.join(configHome, 'build-downloads.json')
if (existsSync(downloadsCfg)) {
  extraMounts.push('-v', `${downloadsCfg}:/etc/clipvault/build-downloads.json:ro`)
  extraEnv.push('-e', 'BUILD_DOWNLOADS_CONFIG=/etc/clipvault/build-downloads.json')
}
for (const envName of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY']) {
  if (process.env[envName]) extraEnv.push('-e', `${envName}=${process.env[envName]}`)
}

const wrappedCmd = `
set -euo pipefail
cleanup() {
  chown -R ${uid}:${gid} /workspace/android /workspace/.expo /workspace/modules/clipvault-native/android/build 2>/dev/null || true
}
trap cleanup EXIT
${cmd}
`

// Build container is 100% key-free and completely isolated from any other project volumes/containers.
const args = [
  'run',
  '--rm',
  '--label',
  'io.clipvault.mobile.role=android-task',
  '-v',
  `${repoRoot}:/workspace`,
  '-v',
  'clipvault-android-npm-cache:/root/.npm',
  '-v',
  'clipvault-android-gradle-cache:/root/.gradle',
  ...extraMounts,
  '-w',
  '/workspace',
  '-e',
  'CI=1',
  '-e',
  'NODE_OPTIONS=--max-old-space-size=4096',
  ...extraEnv,
  image,
  'bash',
  '-lc',
  wrappedCmd,
]

const res = spawnSync('docker', args, { stdio: 'inherit' })
if (res.error) throw res.error
process.exit(res.status ?? 1)
