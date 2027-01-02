import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const plugin = require('../../plugins/withClipVaultAndroid.js')
const mods = plugin({ name: 'test', slug: 'test' }).mods.android
async function apply<T>(name: string, modResults: T, platformProjectRoot = ''): Promise<T> {
  const result = await mods[name]({ modResults, modRequest: { platformProjectRoot } })
  return result.modResults
}

it('removes forbidden permissions and registers the share activities and protected tile once', async () => {
  const manifest = {
    application: [{}],
    'uses-permission': [{ $: { 'android:name': 'android.permission.CAMERA' } }],
  }
  await apply('manifest', { manifest })
  await apply('manifest', { manifest })
  for (const permission of [
    'CAMERA', 'READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE', 'READ_MEDIA_IMAGES',
    'READ_MEDIA_VIDEO', 'READ_MEDIA_AUDIO', 'SYSTEM_ALERT_WINDOW', 'BIND_ACCESSIBILITY_SERVICE', 'RECORD_AUDIO',
  ]) {
    expect(manifest['uses-permission'].filter(p => p.$['android:name'] === 'android.permission.' + permission))
      .toEqual([{ $: { 'android:name': 'android.permission.' + permission, 'tools:node': 'remove' } }])
  }
  const app = manifest.application[0] as Record<string, { $: Record<string, string> }[]>
  expect(app.$).toMatchObject({
    'android:usesCleartextTraffic': 'false', 'android:allowBackup': 'false',
    'android:networkSecurityConfig': '@xml/network_security_config',
  })
  const prefix = 'com.yinaoxiong.clipvault.nativebridge.'
  function component(kind: string, name: string) {
    const entries = app[kind].filter(x => x.$['android:name'] === prefix + name)
    expect(entries).toHaveLength(1)
    return entries[0].$
  }
  expect(component('activity', 'ShareReceiverActivity')['android:exported']).toBe('true')
  expect(component('activity', 'QuickSendClipboardActivity')['android:exported']).toBe('false')
  expect(component('activity-alias', 'AsrInboxShareActivity')).toMatchObject({
    'android:exported': 'true', 'android:targetActivity': prefix + 'ShareReceiverActivity',
  })
  expect(component('service', 'ClipVaultQuickTileService')['android:permission']).toBe('android.permission.BIND_QUICK_SETTINGS_TILE')
})

it('allows plaintext only on the two exact loopback hosts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clipvault-plugin-'))
  try {
    await apply('dangerous', {}, root)
    const xml = readFileSync(join(root, 'app/src/main/res/xml/network_security_config.xml'), 'utf8')
    expect(xml.replace(/>\s+</g, '><').trim()).toBe([
      '<?xml version="1.0" encoding="utf-8"?>',
      '<network-security-config><base-config cleartextTrafficPermitted="false" />',
      '<domain-config cleartextTrafficPermitted="true">',
      '<domain includeSubdomains="false">localhost</domain>',
      '<domain includeSubdomains="false">127.0.0.1</domain>',
      '</domain-config></network-security-config>',
    ].join(''))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('captures each intent once after onCreate and setIntent', async () => {
  const contents = [
    'import android.os.Bundle', 'import expo.modules.ReactActivityDelegateWrapper',
    '  override fun onCreate(savedInstanceState: Bundle?) {', '    super.onCreate(null)', '  }',
    '  override fun getMainComponentName() = "main"',
  ].join('\n')
  const result = await apply('mainActivity', { contents })
  const once = result.contents
  expect(once).toMatch(/super\.onCreate\(null\)\s+PendingTransferShareStore\.captureFromMainActivityIntent\(intent\)/)
  expect(once).toMatch(/super\.onNewIntent\(intent\)\s+setIntent\(intent\)\s+PendingTransferShareStore\.captureFromMainActivityIntent\(intent\)/)
  expect((await apply('mainActivity', result)).contents).toBe(once)
})

it.each(['signingConfig signingConfigs.debug', ''])('forces unsigned release builds with %s', async line => {
  const contents = 'buildTypes { debug { signingConfig signingConfigs.debug } release { ' + line + ' } }'
  const result = await apply('appBuildGradle', { contents })
  expect(result.contents).toMatch(/debug \{ signingConfig signingConfigs.debug \} release \{\s*signingConfig null\s*\}/)
})
