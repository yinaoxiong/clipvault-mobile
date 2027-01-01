import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto'
import http from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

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

function createVaultForSmoke(passphrase) {
  const salt = randomBytes(16)
  const key = scryptSync(Buffer.from(passphrase, 'utf8'), salt, 32, { N: 16384, r: 8, p: 1 })
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from('clipvault:vault-verifier:v1', 'utf8'))
  const ct = Buffer.concat([cipher.update(Buffer.from('ClipVault encrypted vault v1', 'utf8')), cipher.final()])
  const tag = cipher.getAuthTag()
  const verifier = Buffer.concat([nonce, tag, ct]).toString('base64')
  const headerJson = JSON.stringify({ version: 1, salt: salt.toString('base64'), verifier })
  return { key, headerJson }
}

function decryptRemoteJson(remotePath, key, envelope) {
  const nonce = envelope.subarray(0, 12)
  const tag = envelope.subarray(12, 28)
  const ct = envelope.subarray(28)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(Buffer.from(`clipvault:remote:${remotePath}`, 'utf8'))
  decipher.setAuthTag(tag)
  const gz = Buffer.concat([decipher.update(ct), decipher.final()])
  return JSON.parse(gunzipSync(gz).toString('utf8'))
}

function startLoopbackManifestV2WebDav(listenPort, username, password, prefix, passphrase) {
  const { key: vaultKey, headerJson } = createVaultForSmoke(passphrase)
  const expectedAuth = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`
  const files = new Map()
  const dirs = new Set(['', prefix])
  files.set(`${prefix}/vault.json`, Buffer.from(headerJson, 'utf8'))

  const requestLog = []
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || ''
    if (auth !== expectedAuth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="ClipVaultSmoke"' })
      res.end('Unauthorized')
      return
    }
    const rawPath = (req.url || '/').split('?')[0]
    if (!rawPath.startsWith('/dav')) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    const rel = decodeURIComponent(rawPath.slice('/dav'.length)).replace(/^\/+|\/+$/g, '')
    requestLog.push({ method: req.method, key: rel })

    if (req.method === 'MKCOL') {
      const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
      if (!dirs.has(parent)) {
        res.writeHead(409)
        res.end('Conflict')
        return
      }
      const existed = dirs.has(rel)
      dirs.add(rel)
      res.writeHead(existed ? 405 : 201)
      res.end()
      return
    }

    if (req.method === 'PROPFIND') {
      if (!dirs.has(rel)) {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      const depth = req.headers.depth || '0'
      const parent = rel ? `${rel}/` : ''
      const entries = []
      const pushEntry = (name, isDir, data) => {
        const href = `/dav/${name ? `${name}${isDir ? '/' : ''}` : ''}`
        const etag = data ? `"${createHash('sha256').update(data).digest('hex').slice(0, 16)}"` : ''
        entries.push(
          `<D:response><D:href>${href}</D:href><D:propstat><D:prop>` +
            `<D:resourcetype>${isDir ? '<D:collection/>' : ''}</D:resourcetype>` +
            `<D:getcontentlength>${data ? data.length : 0}</D:getcontentlength>` +
            (etag ? `<D:getetag>${etag}</D:getetag><D:getlastmodified>Thu, 01 Jan 2026 00:00:00 GMT</D:getlastmodified>` : '') +
            `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
        )
      }
      pushEntry(rel, true, null)
      if (depth === '1') {
        for (const d of dirs) {
          if (d !== rel && d.startsWith(parent) && !d.slice(parent.length).includes('/')) {
            pushEntry(d, true, null)
          }
        }
        for (const [k, data] of files) {
          if (k.startsWith(parent) && !k.slice(parent.length).includes('/')) {
            pushEntry(k, false, data)
          }
        }
      }
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' })
      res.end(`<D:multistatus xmlns:D="DAV:">${entries.join('')}</D:multistatus>`)
      return
    }

    if (req.method === 'GET') {
      const data = files.get(rel)
      if (!data) {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(data)
      return
    }

    if (req.method === 'PUT') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        if (req.headers['if-none-match'] === '*' && files.has(rel)) {
          res.writeHead(412)
          res.end('Precondition Failed')
          return
        }
        const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
        if (parent && !dirs.has(parent)) {
          res.writeHead(409)
          res.end('Conflict')
          return
        }
        files.set(rel, Buffer.concat(chunks))
        res.writeHead(201)
        res.end()
      })
      return
    }

    res.writeHead(405)
    res.end()
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(listenPort, '127.0.0.1', () => {
      resolve({
        vaultKey,
        files,
        requestLog,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}

function findBoundsInUiXml(xml, matcher) {
  const nodeRegex = /<node\s+([^>]+?)\/?\s*>/g
  let m
  while ((m = nodeRegex.exec(xml)) !== null) {
    const attrs = m[1]
    if (!matcher(attrs)) continue
    const b = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(attrs)
    if (b) {
      const x1 = Number(b[1])
      const y1 = Number(b[2])
      const x2 = Number(b[3])
      const y2 = Number(b[4])
      return { x: Math.floor((x1 + x2) / 2), y: Math.floor((y1 + y2) / 2) }
    }
  }
  return null
}

async function dumpUiXml(runAdbAsync) {
  await runAdbAsync(['shell', 'uiautomator dump /sdcard/clipvault_ui.xml >/dev/null'])
  const cat = await runAdbAsync(['shell', 'cat /sdcard/clipvault_ui.xml'])
  return cat.stdout
}

async function findElementWithScroll(runAdbAsync, label, matcher) {
  let lastXml = ''
  for (let attempt = 0; attempt < 5; attempt++) {
    lastXml = await dumpUiXml(runAdbAsync)
    const pt = findBoundsInUiXml(lastXml, matcher)
    if (pt) return { pt, xml: lastXml }
    if (attempt >= 1) {
      await runAdbAsync(['shell', 'input swipe 540 1650 540 900 250'])
    }
    await sleep(1000)
  }
  throw new Error(`UI element not found via uiautomator: ${label}\nXML snippet: ${lastXml.slice(0, 1200)}`)
}

function attrMatchesLabel(attrs, label) {
  return (
    attrs.includes(`content-desc="${label}"`) ||
    attrs.includes(`resource-id="${label}"`) ||
    attrs.includes(`:id/${label}"`)
  )
}

async function typeField(runAdbAsync, label, text) {
  const { pt } = await findElementWithScroll(runAdbAsync, label, (attrs) => attrMatchesLabel(attrs, label))
  await runAdbAsync(['shell', `input tap ${pt.x} ${pt.y}`])
  await sleep(300)
  await runAdbAsync(['shell', `input text '${text}'`])
  await sleep(300)
  // Hide soft keyboard so subsequent inputs/buttons stay clickable
  await runAdbAsync(['shell', 'input keyevent 111'])
  await sleep(300)
}

async function tapElement(runAdbAsync, label) {
  const { pt } = await findElementWithScroll(runAdbAsync, label, (attrs) => attrMatchesLabel(attrs, label))
  await runAdbAsync(['shell', `input tap ${pt.x} ${pt.y}`])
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

  const mockPort = 18991
  const smokeUser = 'smokeuser'
  const smokePass = 'smokepass'
  const smokePrefix = 'clipvault'
  const smokePhrase = 'smoke-test-passphrase-2026'
  const mockDav = await startLoopbackManifestV2WebDav(mockPort, smokeUser, smokePass, smokePrefix, smokePhrase)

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

    // Install signed x86_64 APK
    const inst = await runAdbAsync(['install', '-r', apkPath])
    if (inst.status !== 0) {
      throw new Error(`adb install failed: ${inst.stdout}\n${inst.stderr}`)
    }
    console.log(`[smoke] Installed ${path.basename(apkPath)}`)

    // Configure adb reverse to our in-process Manifest v2 loopback WebDAV
    const rev = await runAdbAsync(['reverse', `tcp:${mockPort}`, `tcp:${mockPort}`])
    if (rev.status !== 0) throw new Error(`adb reverse failed: ${rev.stderr}`)

    // Verify exported native component registration
    const pkgDump = (await runAdbAsync(['shell', 'dumpsys', 'package', 'com.yinaoxiong.clipvault'])).stdout
    for (const component of [
      '.nativebridge.ShareReceiverActivity',
      '.nativebridge.ClipVaultQuickTileService',
    ]) {
      if (!pkgDump.includes(component)) {
        throw new Error(`Missing registered Android component in installed package: ${component}`)
      }
    }
    console.log('[smoke] Verified ShareReceiverActivity and ClipVaultQuickTileService registration')

    // 1. Cold start MainActivity and configure loopback WebDAV via REAL UI + AndroidKeyStore
    await runAdbAsync(['logcat', '-c'])
    const startMain = await runAdbAsync(['shell', 'am start -W -n com.yinaoxiong.clipvault/.MainActivity'])
    if (startMain.status !== 0 || startMain.stdout.includes('Error')) {
      throw new Error(`MainActivity launch failed: ${startMain.stdout}\n${startMain.stderr}`)
    }
    await sleep(5000)
    const pid1 = (await runAdbAsync(['shell', 'pidof com.yinaoxiong.clipvault'])).stdout.trim()
    if (!pid1) {
      const crashLog = (await runAdbAsync(['logcat', '-d', '-s', 'AndroidRuntime:E', 'ReactNativeJS:E'])).stdout
      throw new Error(`ClipVault process exited on cold start:\n${crashLog}`)
    }
    console.log(`[smoke] MainActivity cold start clean (PID ${pid1})`)

    await tapElement(runAdbAsync, 'tab-settings')
    await sleep(1000)
    await typeField(runAdbAsync, 'input-webdav-url', `http://127.0.0.1:${mockPort}/dav`)
    await typeField(runAdbAsync, 'input-webdav-username', smokeUser)
    await typeField(runAdbAsync, 'input-webdav-password', smokePass)
    await typeField(runAdbAsync, 'input-webdav-passphrase', smokePhrase)

    // Test real WebDAV connection + scrypt vault.json verification from inside the App!
    await tapElement(runAdbAsync, 'btn-test-webdav')
    let testVerified = false
    for (let i = 0; i < 15; i++) {
      await sleep(1000)
      const sawVaultGet = mockDav.requestLog.some((r) => r.method === 'GET' && r.key === `${smokePrefix}/vault.json`)
      const xml = await dumpUiXml(runAdbAsync)
      if (sawVaultGet && xml.includes('校验通过')) {
        testVerified = true
        break
      }
    }
    if (!testVerified) {
      throw new Error(`App testWebDavConnection did not complete against loopback WebDAV! Requests=${JSON.stringify(mockDav.requestLog)}`)
    }
    console.log('[smoke] Real App testWebDavConnection (PROPFIND + GET vault.json + scrypt verify) PASSED!')

    // Save config into real AndroidKeyStore
    await tapElement(runAdbAsync, 'btn-save-settings')
    let savedOk = false
    for (let i = 0; i < 12; i++) {
      await sleep(1000)
      const xml = await dumpUiXml(runAdbAsync)
      if (xml.includes('Android Keystore')) {
        savedOk = true
        break
      }
    }
    if (!savedOk) {
      throw new Error('Settings save banner ("Android Keystore") did not appear')
    }
    console.log('[smoke] Real App saved WebDAV config into AndroidKeyStore!')

    // 2. Force-stop process and cold-relaunch MainActivity -> proves AndroidKeyStore decrypt survives restart
    const reqsBeforeRestart = mockDav.requestLog.length
    await runAdbAsync(['shell', 'am force-stop com.yinaoxiong.clipvault'])
    await sleep(1500)
    await runAdbAsync(['shell', 'am start -W -n com.yinaoxiong.clipvault/.MainActivity'])
    let restartedAndPulled = false
    for (let i = 0; i < 15; i++) {
      await sleep(1000)
      const postRestartReqs = mockDav.requestLog.slice(reqsBeforeRestart)
      if (postRestartReqs.some((r) => r.method === 'GET' && r.key === `${smokePrefix}/vault.json`)) {
        restartedAndPulled = true
        break
      }
    }
    if (!restartedAndPulled) {
      throw new Error(
        `After force-stop restart, App did not decrypt AndroidKeyStore config and pull from loopback WebDAV! NewReqs=${JSON.stringify(mockDav.requestLog.slice(reqsBeforeRestart))}`,
      )
    }
    console.log('[smoke] Verified AndroidKeyStore persistence across force-stop restart + real loopback Pull!')

    // 3. Trigger REAL ShareReceiverActivity ACTION_SEND and verify encrypted shard + manifest uploaded to mock WebDAV
    const sharePayload = 'Android 15 emulator E2EE share payload /path/check'
    const startShare = await runAdbAsync([
      'shell',
      `am start -W -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT '${sharePayload}' -n com.yinaoxiong.clipvault/com.yinaoxiong.clipvault.nativebridge.ShareReceiverActivity`,
    ])
    if (startShare.status !== 0 || startShare.stdout.includes('Error')) {
      throw new Error(`ShareReceiverActivity launch failed: ${startShare.stdout}\n${startShare.stderr}`)
    }

    let manifestKey = null
    for (let i = 0; i < 20; i++) {
      await sleep(1000)
      for (const k of mockDav.files.keys()) {
        if (k.startsWith(`${smokePrefix}/manifests/`) && k.endsWith('.enc')) {
          manifestKey = k
          break
        }
      }
      if (manifestKey) break
    }
    if (!manifestKey) {
      throw new Error(
        `ShareReceiverActivity did not upload encrypted manifest to loopback WebDAV! Files=${JSON.stringify([...mockDav.files.keys()])}`,
      )
    }

    // Decrypt BOTH uploaded manifest and event shard in Node and assert exact plaintext & B01 distinct ID!
    const manifestObj = decryptRemoteJson(manifestKey, mockDav.vaultKey, mockDav.files.get(manifestKey))
    if (manifestObj.version !== 2 || !Array.isArray(manifestObj.activeShards) || manifestObj.activeShards.length < 1) {
      throw new Error(`Invalid uploaded Manifest v2: ${JSON.stringify(manifestObj)}`)
    }
    const shardKey = manifestObj.activeShards[0]
    const shardBytes = mockDav.files.get(shardKey)
    if (!shardBytes) throw new Error(`Uploaded manifest referenced missing shard ${shardKey}`)
    const events = decryptRemoteJson(shardKey, mockDav.vaultKey, shardBytes)
    const sentItem = events?.[0]?.item
    if (!sentItem || sentItem.payload?.type !== 'inline' || sentItem.payload?.content?.text !== sharePayload) {
      throw new Error(`Decrypted ShareReceiverActivity payload mismatch: ${JSON.stringify(events)}`)
    }
    if (!sentItem.contentHash || sentItem.id === sentItem.contentHash) {
      throw new Error(`Expected fresh random ID distinct from contentHash (B01), got id=${sentItem.id}`)
    }
    console.log(`[smoke] Real ShareReceiverActivity E2EE upload verified & decrypted from loopback WebDAV (manifest=${manifestKey}, shard=${shardKey})!`)

    // 4. Verify QuickSendClipboardActivity remains strictly non-exported
    const quickBlocked = await runAdbAsync([
      'shell',
      'am start -n com.yinaoxiong.clipvault/com.yinaoxiong.clipvault.nativebridge.QuickSendClipboardActivity',
    ])
    const combinedQuick = `${quickBlocked.stdout}\n${quickBlocked.stderr}`
    if (!combinedQuick.includes('SecurityException') && !combinedQuick.includes('Permission Denial')) {
      throw new Error(`Expected QuickSendClipboardActivity to remain non-exported, got: ${combinedQuick}`)
    }
    console.log('[smoke] QuickSendClipboardActivity non-exported boundary verified')

    // 5. Verify zero fatal AndroidRuntime or ReactNativeJS errors
    const fatalLog = (await runAdbAsync(['logcat', '-d', '-s', 'AndroidRuntime:E', 'ReactNativeJS:E'])).stdout
    if (
      (fatalLog.includes('FATAL EXCEPTION') && fatalLog.includes('com.yinaoxiong.clipvault')) ||
      fatalLog.includes('ReactNativeJS')
    ) {
      throw new Error(`Detected runtime/JS error in logcat:\n${fatalLog}`)
    }

    await runAdbAsync(['reverse', '--remove-all'])
    console.log('[smoke] PASSED: Full end-to-end Android 15 UI config -> AndroidKeyStore persist/restart -> ShareReceiverActivity E2EE loopback WebDAV upload & Node decrypt verified with 0 crashes!')
  } finally {
    await mockDav.close()
    if (emuProc && emuProc.exitCode === null) {
      runAdb(['emu', 'kill'])
      await sleep(3000)
      if (emuProc.exitCode === null) emuProc.kill('SIGKILL')
    }
    rmSync(tempRoot, { recursive: true, force: true })
    console.log(`[smoke] Cleaned up temporary AVD directory ${tempRoot}`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
