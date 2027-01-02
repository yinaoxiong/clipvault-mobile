import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runSmoke } from './smoke/device.mjs'

function parseArgs(argv) {
  let apkPath = ''
  let sdkDir = process.env.CLIPVAULT_ANDROID_SDK || process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || ''
  let port = Number(process.env.CLIPVAULT_EMULATOR_PORT || '5574')
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--apk' && argv[i + 1]) apkPath = path.resolve(argv[++i])
    else if (a === '--sdk' && argv[i + 1]) sdkDir = path.resolve(argv[++i])
    else if (a === '--port' && argv[i + 1]) port = Number(argv[++i])
  }
  if (!apkPath || !existsSync(apkPath)) {
    throw new Error('Usage: node scripts/smoke-android-emulator.mjs --apk <signed-x86_64.apk> --sdk <android-sdk-dir> [--port 5574]')
  }
  if (!sdkDir || !existsSync(sdkDir)) {
    throw new Error('Missing Android SDK directory: pass --sdk <dir> or set CLIPVAULT_ANDROID_SDK / ANDROID_HOME')
  }
  return { apkPath, sdkDir, port }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function findAvdManager() {
  const miseRoot = path.join(os.homedir(), '.local/share/mise/installs/android-sdk')
  if (existsSync(miseRoot)) {
    const r = spawnSync('bash', ['-lc', `find "${miseRoot}" -maxdepth 6 -type f -name avdmanager | head -n 1`], {
      encoding: 'utf8',
    })
    const p = r.stdout.trim()
    if (p && existsSync(p)) return p
  }
  return 'avdmanager'
}

function findJavaHome() {
  if (process.env.JAVA_HOME && existsSync(path.join(process.env.JAVA_HOME, 'bin', 'java'))) {
    return process.env.JAVA_HOME
  }
  const miseJava = path.join(os.homedir(), '.local/share/mise/installs/java')
  if (existsSync(miseJava)) {
    const dirs = readdirSync(miseJava)
      .map((name) => path.join(miseJava, name))
      .filter((dir) => existsSync(path.join(dir, 'bin', 'java')))
      .sort()
    if (dirs.length > 0) return dirs[dirs.length - 1]
  }
  return ''
}

async function main() {
  const { apkPath, sdkDir, port } = parseArgs(process.argv.slice(2))
  const adb = path.join(sdkDir, 'platform-tools', 'adb')
  const emulatorBin = path.join(sdkDir, 'emulator', 'emulator')
  const avdManager = findAvdManager()
  if (!existsSync(adb) || !existsSync(emulatorBin)) {
    throw new Error(`Missing adb/emulator under read-only SDK dir: ${sdkDir}`)
  }

  const serial = `emulator-${port}`
  const avdName = `clipvault-smoke-${process.pid}`
  const tempRoot = mkdtempSync(path.join('/tmp', 'clipvault-avd-'))
  const avdHome = path.join(tempRoot, 'avd')
  const userHome = path.join(tempRoot, 'user')
  mkdirSync(avdHome, { recursive: true })
  mkdirSync(userHome, { recursive: true })

  // Completely isolated env vars; NEVER touches existing user AVDs and NEVER invokes adb kill-server!
  const javaHome = findJavaHome()
  const toolsDir = path.join(sdkDir, 'cmdline-tools', '21.0')
  const env = {
    ...process.env,
    ANDROID_HOME: sdkDir,
    ANDROID_SDK_ROOT: sdkDir,
    ANDROID_AVD_HOME: avdHome,
    ANDROID_USER_HOME: userHome,
    ANDROID_EMULATOR_HOME: userHome,
    ...(javaHome ? { JAVA_HOME: javaHome, PATH: `${javaHome}/bin:${process.env.PATH}` } : {}),
    AVDMANAGER_OPTS: `-Dcom.android.sdkmanager.toolsdir=${toolsDir}`,
  }

  let emuProc = null
  const runAdb = (args, opts = {}) =>
    spawnSync(adb, ['-s', serial, ...args], { env, encoding: 'utf8', ...opts })
  const runAdbAsync = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(adb, ['-s', serial, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d) => { stdout += d.toString() })
      child.stderr.on('data', (d) => { stderr += d.toString() })
      child.on('error', reject)
      child.on('close', (status) => resolve({ status: status ?? 1, stdout, stderr }))
    })

  try {
    console.log(`[smoke] Creating isolated temporary AVD ${avdName} under ${avdHome}...`)
    const createRes = spawnSync(
      avdManager,
      ['create', 'avd', '--force', '--name', avdName, '--package', 'system-images;android-35;default;x86_64', '--device', 'pixel_6'],
      { env, input: 'no\n', encoding: 'utf8' },
    )
    if (createRes.status !== 0) {
      throw new Error(`avdmanager failed: ${createRes.stdout}\n${createRes.stderr}`)
    }

    console.log(`[smoke] Launching headless Android 15 emulator on port ${port}...`)
    emuProc = spawn(
      emulatorBin,
      [
        '-avd',
        avdName,
        '-port',
        String(port),
        '-no-window',
        '-no-audio',
        '-no-boot-anim',
        '-no-snapshot-save',
        '-no-snapshot-load',
        '-gpu',
        'swiftshader_indirect',
        '-memory',
        '2048',
        '-cores',
        '2',
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let emuErr = ''
    emuProc.stderr.on('data', (d) => { emuErr += d.toString().slice(-1000) })

    const deadline = Date.now() + 180_000
    let booted = false
    while (Date.now() < deadline) {
      if (emuProc.exitCode !== null) {
        throw new Error(`Emulator exited prematurely with code ${emuProc.exitCode}: ${emuErr}`)
      }
      const boot = runAdb(['shell', 'getprop', 'sys.boot_completed'])
      if (boot.status === 0 && boot.stdout.trim() === '1') {
        booted = true
        break
      }
      await sleep(3000)
    }
    if (!booted) throw new Error(`Timed out waiting for ${serial} boot_completed`)
    console.log(`[smoke] Emulator ${serial} booted!`)

    // Dismiss lockscreen if present and keep screen awake for UI automation
    await runAdbAsync(['shell', 'wm dismiss-keyguard'])
    await runAdbAsync(['shell', 'settings put system screen_off_timeout 600000'])

    await runSmoke({ serial, apkPath, env, adb })
  } finally {
    if (emuProc && emuProc.exitCode === null) {
      runAdb(['emu', 'kill'])
      await sleep(3000)
      if (emuProc.exitCode === null) emuProc.kill('SIGKILL')
    }
    rmSync(tempRoot, { recursive: true, force: true })
    console.log(`[smoke] Cleaned up temporary AVD directory ${tempRoot}`)
  }
}

if (process.argv.includes('--connected')) {
  const { apkPath } = parseArgs(process.argv.slice(2))
  const baseline = process.argv.indexOf('--baseline')
  const serial = process.env.ANDROID_SERIAL
  if (!/^emulator-\d+$/.test(serial) || baseline < 0 || !existsSync(process.argv[baseline + 1])) {
    throw new Error('--connected requires an emulator ANDROID_SERIAL and --baseline <signed-old.apk>')
  }
  await runSmoke({ serial, apkPath, oldApk: process.argv[baseline + 1] })
} else {
  await main()
}
