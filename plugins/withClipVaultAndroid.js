const fs = require('node:fs')
const path = require('node:path')
const {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
} = require('@expo/config-plugins')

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

const NETWORK_SECURITY_CONFIG_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="false" />
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
</network-security-config>
`

function ensureUsesPermissionRemoved(manifest, permissionName) {
  manifest['uses-permission'] = manifest['uses-permission'] || []
  const existing = manifest['uses-permission'].find(
    (entry) => entry.$ && entry.$['android:name'] === permissionName,
  )
  if (existing) {
    existing.$['tools:node'] = 'remove'
  } else {
    manifest['uses-permission'].push({
      $: {
        'android:name': permissionName,
        'tools:node': 'remove',
      },
    })
  }
}

function upsertComponent(list, attrName, component) {
  const idx = list.findIndex((entry) => entry.$ && entry.$['android:name'] === attrName)
  if (idx >= 0) list[idx] = component
  else list.push(component)
}

function withClipVaultManifest(config) {
  return withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest
    manifest.$ = manifest.$ || {}
    manifest.$['xmlns:tools'] = manifest.$['xmlns:tools'] || 'http://schemas.android.com/tools'

    for (const perm of FORBIDDEN_PERMISSIONS) {
      ensureUsesPermissionRemoved(manifest, perm)
    }

    const app = manifest.application?.[0]
    if (!app) throw new Error('AndroidManifest missing <application>')
    app.$ = app.$ || {}
    app.$['android:networkSecurityConfig'] = '@xml/network_security_config'
    app.$['android:usesCleartextTraffic'] = 'false'
    app.$['android:allowBackup'] = 'false'

    app.activity = app.activity || []
    upsertComponent(
      app.activity,
      'com.yinaoxiong.clipvault.nativebridge.ShareReceiverActivity',
      {
        $: {
          'android:name': 'com.yinaoxiong.clipvault.nativebridge.ShareReceiverActivity',
          'android:label': '发送到 ClipVault',
          'android:exported': 'true',
          'android:excludeFromRecents': 'true',
          'android:noHistory': 'true',
          'android:theme': '@android:style/Theme.Translucent.NoTitleBar',
        },
        'intent-filter': [
          {
            action: [{ $: { 'android:name': 'android.intent.action.SEND' } }],
            category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
            data: [{ $: { 'android:mimeType': 'text/plain' } }],
          },
          {
            action: [{ $: { 'android:name': 'android.intent.action.SEND' } }],
            category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
            data: [{ $: { 'android:mimeType': 'image/*' } }],
          },
        ],
      },
    )

    upsertComponent(
      app.activity,
      'com.yinaoxiong.clipvault.nativebridge.QuickSendClipboardActivity',
      {
        $: {
          'android:name': 'com.yinaoxiong.clipvault.nativebridge.QuickSendClipboardActivity',
          'android:exported': 'false',
          'android:excludeFromRecents': 'true',
          'android:noHistory': 'true',
          'android:theme': '@android:style/Theme.Translucent.NoTitleBar',
        },
      },
    )

    app.service = app.service || []
    upsertComponent(
      app.service,
      'com.yinaoxiong.clipvault.nativebridge.ClipVaultQuickTileService',
      {
        $: {
          'android:name': 'com.yinaoxiong.clipvault.nativebridge.ClipVaultQuickTileService',
          'android:label': '发到 ClipVault',
          'android:icon': '@mipmap/ic_launcher',
          'android:exported': 'true',
          'android:permission': 'android.permission.BIND_QUICK_SETTINGS_TILE',
        },
        'intent-filter': [
          {
            action: [{ $: { 'android:name': 'android.service.quicksettings.action.QS_TILE' } }],
          },
        ],
      },
    )

    return mod
  })
}

function withClipVaultNetworkSecurityFile(config) {
  return withDangerousMod(config, [
    'android',
    async (mod) => {
      const xmlDir = path.join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res', 'xml')
      fs.mkdirSync(xmlDir, { recursive: true })
      fs.writeFileSync(path.join(xmlDir, 'network_security_config.xml'), NETWORK_SECURITY_CONFIG_XML, 'utf8')
      return mod
    },
  ])
}

/**
 * Forces buildTypes.release to emit an unsigned APK (signingConfig null) so Gradle
 * NEVER touches signing keystores/passwords inside the build container and NEVER
 * silently falls back to debug signing. Signing happens in an isolated external step
 * using zipalign -P 16 4 + apksigner sign + apksigner verify.
 */
function withUnsignedReleaseBuild(config) {
  return withAppBuildGradle(config, (mod) => {
    let contents = mod.modResults.contents
    contents = contents.replace(
      /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig\s+signingConfigs\.debug/,
      '$1signingConfig null',
    )
    if (!contents.includes('signingConfig null')) {
      contents = contents.replace(
        /(buildTypes\s*\{[\s\S]*?release\s*\{)/,
        '$1\n            signingConfig null',
      )
    }
    mod.modResults.contents = contents
    return mod
  })
}

module.exports = function withClipVaultAndroid(config) {
  config = withClipVaultManifest(config)
  config = withClipVaultNetworkSecurityFile(config)
  config = withUnsignedReleaseBuild(config)
  return config
}
