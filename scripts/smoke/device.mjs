import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { startLoopbackManifestV2WebDav, verifyClipboard, verifyTransfer } from './webdav.mjs'

const exec = promisify(execFile)
const app = 'com.yinaoxiong.clipvault'
const text = 'ClipVaultUpgrade17'
const prefix = 'clipvault'

async function until(label, condition) {
  const end = Date.now() + 60000
  do {
    const result = await condition()
    if (result) return result
    await sleep(500)
  } while (Date.now() < end)
  throw new Error('Timed out waiting for ' + label)
}

// Valid PCM, large enough to require more than one authenticated CVF1 chunk.
function audioFixture() {
  const wav = Buffer.alloc(44 + 80000)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16000, 24)
  wav.writeUInt32LE(32000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  return wav
}

async function scanAudio(adb, shell, folder, wav) {
  const name = 'ClipVaultSmoke' + Date.now() + '.wav'
  const path = '/storage/emulated/0/Music/' + name
  writeFileSync(join(folder, name), wav)
  await adb('push', join(folder, name), path)
  await shell('content call --uri content://media --method scan_file --arg ' + path)
  const collection = 'content://media/external/audio/media'
  const id = await until('MediaStore audio scan', async () => {
    const rows = await shell('content query --uri ' + collection + ' --projection _id:_display_name')
    return rows.split('\n').find(line => line.includes(name))?.match(/_id=(\d+)/)?.[1]
  })
  return collection + '/' + id
}

// An isolated userdebug AVD can read a stopped release app's files without changing its
// manifest, making the app debuggable or granting storage permissions to it.
async function verifyDatabase(read, dir, expectedVersion, id) {
  const db = '/data/user/0/' + app + '/files/SQLite/clipvault-mobile.db'
  const dest = join(dir, 'history-' + expectedVersion + '.db')
  const bytes = await read(db)
  assert.equal(bytes.toString('ascii', 0, 15), 'SQLite format 3', 'SQLite file unavailable: ' + bytes.subarray(0, 80))
  writeFileSync(dest, bytes)
  const wal = await read(db + '-wal')
  if (wal.length) writeFileSync(dest + '-wal', wal)
  const local = new DatabaseSync(dest)
  try {
    const version = local.prepare('PRAGMA user_version').get().user_version
    assert.equal(version, expectedVersion)
    const row = local.prepare('SELECT inline_json FROM items WHERE id = ?').get(id)
    assert.equal(JSON.parse(row.inline_json).text, text)
    console.log('[smoke] SQLite user_version=' + version + ', retained history id=' + id)
  } finally {
    local.close()
  }
}

export async function runSmoke({ serial, apkPath, oldApk, adb = 'adb', env = process.env }) {
  const dir = mkdtempSync(join(tmpdir(), 'clipvault-smoke-'))
  const options = { env, maxBuffer: 32 * 1024 * 1024, timeout: 120000 }
  const command = async (...args) => (await exec(adb, ['-s', serial, ...args], options)).stdout.trim()
  const shell = cmd => command('shell', cmd)
  const stop = () => shell('am force-stop ' + app)
  const start = async args => {
    const result = await shell('am start -W ' + args)
    assert.match(result, /Status: ok/, result)
  }
  const startMain = () => start('-n ' + app + '/.MainActivity')
  const share = (activity, args) => start('-a android.intent.action.SEND ' + args + ' -n ' + app + '/.nativebridge.' + activity)
  const dav = await startLoopbackManifestV2WebDav(0, 'smokeuser', 'smokepass', prefix, 'smokephrase')
  const tcp = 'tcp:' + dav.port
  const url = 'http://127.0.0.1:' + dav.port + '/dav'
  const vaultGet = index => dav.requestLog.slice(index).some(r => r.method === 'GET' && r.key === prefix + '/vault.json')
  const flow = async name => {
    const args = ['--device', serial, 'test', '-e', 'DAV_URL=' + url, 'e2e/maestro/' + name + '.yaml']
    console.log('[smoke] Maestro', name)
    try {
      const { stdout } = await exec('maestro', args, { ...options, timeout: 240000 })
      console.log(stdout)
    } catch (error) {
      console.error(error.stdout, error.stderr)
      throw error
    }
  }
  const verifyClean = async () => {
    assert.ok(await shell('pidof ' + app))
    const errors = await command('logcat', '-d', '-s', 'AndroidRuntime:E', 'ReactNativeJS:E')
    assert.doesNotMatch(errors, /ReactNativeJS|FATAL EXCEPTION|AndroidRuntime.*com\.yinaoxiong\.clipvault/)
    console.log('[smoke] cold launch clean, no AndroidRuntime:E crash or ReactNativeJS:E')
  }
  const readDb = async path => {
    if (path.endsWith('-wal') && await shell('su 0 test -f ' + path + ' && echo yes || echo no') === 'no') {
      return Buffer.alloc(0)
    }
    const { stdout } = await exec(adb, ['-s', serial, 'exec-out', 'su', '0', 'cat', path], { ...options, encoding: 'buffer' })
    return stdout
  }

  try {
    await command('reverse', tcp, tcp)
    console.log('[smoke] adb reverse', tcp, tcp, url)
    console.log(await command('install', '-r', oldApk || apkPath))
    await command('logcat', '-c')
    if (oldApk) assert.doesNotMatch(await shell('dumpsys package ' + app), /AsrInboxShareActivity/)
    await startMain()
    await flow('configure')
    assert.ok(vaultGet(0))
    await verifyClean()

    await stop()
    const before = dav.requestLog.length
    await startMain()
    await until('authenticated vault pull after force-stop', () => vaultGet(before))
    console.log('[smoke] AndroidKeyStore config survived force-stop')
    await share('ShareReceiverActivity', '-t text/plain --es android.intent.extra.TEXT ' + text)
    await until('manifest upload', () => [...dav.files.keys()].some(k => k.startsWith('clipvault/manifests/')))
    const id = verifyClipboard(dav, text)
    console.log('[smoke] ShareReceiverActivity manifest and encrypted text verified', id)
    // Let the sender persist its outbox, then restart and drain it before inspecting SQLite.
    await sleep(1500)
    await stop()
    await startMain()
    await flow('history')
    await verifyClean()
    if (oldApk) {
      await stop()
      await verifyDatabase(readDb, dir, 0, id)
      console.log('[smoke] v0.2.0 -> current adb install -r', await command('install', '-r', apkPath))
      const boundary = dav.requestLog.length
      await startMain()
      await until('upgraded AndroidKeyStore credentials', () => vaultGet(boundary))
      await flow('detail')
      await verifyClean()
      await stop()
      await verifyDatabase(readDb, dir, 1, id)
      console.log('[smoke] upgrade retained AndroidKeyStore and SQLite user_version 0 -> 1')
      await startMain()
    }
    const pkg = await shell('dumpsys package ' + app)
    for (const component of ['ShareReceiverActivity', 'AsrInboxShareActivity', 'ClipVaultQuickTileService']) {
      assert.ok(pkg.includes('.nativebridge.' + component), component)
    }
    assert.doesNotMatch(pkg, /android\.permission\.(READ_MEDIA_AUDIO|READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE): granted=true/)
    console.log('[smoke] AsrInboxShareActivity registered without broad storage permissions')
    await flow('detail')
    await flow('transfers')
    const wav = audioFixture()
    const uri = await scanAudio(command, shell, dir, wav)
    const send = '-t audio/wav --grant-read-uri-permission -d ' + uri + ' --eu android.intent.extra.STREAM ' + uri
    console.log('[smoke] MediaStore grant', uri)
    await share('ShareReceiverActivity', send)
    const metadata = ns => [...dav.files.keys()].some(k => k.startsWith(prefix + '/' + ns + '/items/'))
    await until('regular transfer', () => metadata('transfers'))
    verifyTransfer(dav, 'transfers', wav)
    assert.ok(!metadata('inbox/asr'))
    await share('AsrInboxShareActivity', send)
    await flow('asr')
    await until('confirmed ASR transfer', () => metadata('inbox/asr'))
    verifyTransfer(dav, 'inbox/asr', wav, 'SmokeASR17')
    const denied = await shell('am start -n ' + app + '/.nativebridge.QuickSendClipboardActivity 2>&1 || true')
    assert.match(denied, /SecurityException|Permission Denial/)
    await verifyClean()
    console.log('[smoke] PASSED')
  } finally {
    await command('reverse', '--remove', tcp).catch(() => {})
    await dav.close()
    rmSync(dir, { force: true, recursive: true })
  }
}
