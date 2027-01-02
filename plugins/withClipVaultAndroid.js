const fs = require('node:fs')
const path = require('node:path')
const {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withMainActivity,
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

const TRANSFER_FILE_PATHS_XML = `<?xml version="1.0" encoding="utf-8"?>
<paths>
  <cache-path name="transfer_open" path="transfer-open/" />
</paths>
`

const QS_TILE_ICON_XML = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24">
    <path
        android:fillColor="#FFFFFFFF"
        android:pathData="M9 2.5C7.9 2.5 7 3.4 7 4.5H6C4.34 4.5 3 5.84 3 7.5V18.5C3 20.16 4.34 21.5 6 21.5H13.2C12.75 20.9 12.45 20.22 12.3 19.5H6C5.45 19.5 5 19.05 5 18.5V7.5C5 6.95 5.45 6.5 6 6.5H7V7C7 7.83 7.67 8.5 8.5 8.5H15.5C16.33 8.5 17 7.83 17 7V6.5H18C18.55 6.5 19 6.95 19 7.5V12.2C19.72 12.35 20.4 12.66 21 13.1V7.5C21 5.84 19.66 4.5 18 4.5H17C17 3.4 16.1 2.5 15 2.5H9ZM9 4.5H15V6.5H9V4.5ZM8.25 11.25C7.56 11.25 7 11.81 7 12.5C7 13.19 7.56 13.75 8.25 13.75H13.75C14.44 13.75 15 13.19 15 12.5C15 11.81 14.44 11.25 13.75 11.25H8.25ZM8.25 15.25C7.56 15.25 7 15.81 7 16.5C7 17.19 7.56 17.75 8.25 17.75H11.5C12.19 17.75 12.75 17.19 12.75 16.5C12.75 15.81 12.19 15.25 11.5 15.25H8.25ZM18 14C16.62 14 15.5 15.12 15.5 16.5V17.2H15C14.45 17.2 14 17.65 14 18.2V21C14 21.55 14.45 22 15 22H21C21.55 22 22 21.55 22 21V18.2C22 17.65 21.55 17.2 21 17.2H20.5V16.5C20.5 15.12 19.38 14 18 14ZM18 15.6C18.5 15.6 18.9 16 18.9 16.5V17.2H17.1V16.5C17.1 16 17.5 15.6 18 15.6Z" />
</vector>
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
            data: [{ $: { 'android:mimeType': '*/*' } }],
          },
          {
            action: [{ $: { 'android:name': 'android.intent.action.SEND_MULTIPLE' } }],
            category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
            data: [{ $: { 'android:mimeType': '*/*' } }],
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

    app['activity-alias'] = app['activity-alias'] || []
    upsertComponent(
      app['activity-alias'],
      'com.yinaoxiong.clipvault.nativebridge.AsrInboxShareActivity',
      {
        $: {
          'android:name': 'com.yinaoxiong.clipvault.nativebridge.AsrInboxShareActivity',
          'android:targetActivity': 'com.yinaoxiong.clipvault.nativebridge.ShareReceiverActivity',
          'android:label': '发去转写 (ClipVault)',
          'android:exported': 'true',
        },
        'intent-filter': [
          {
            action: [{ $: { 'android:name': 'android.intent.action.SEND' } }],
            category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
            data: [{ $: { 'android:mimeType': 'audio/*' } }, { $: { 'android:mimeType': '*/*' } }],
          },
          {
            action: [{ $: { 'android:name': 'android.intent.action.SEND_MULTIPLE' } }],
            category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
            data: [{ $: { 'android:mimeType': 'audio/*' } }, { $: { 'android:mimeType': '*/*' } }],
          },
        ],
      },
    )

    app.provider = app.provider || []
    upsertComponent(
      app.provider,
      'com.yinaoxiong.clipvault.nativebridge.ClipVaultTransferFileProvider',
      {
        $: {
          'android:name': 'com.yinaoxiong.clipvault.nativebridge.ClipVaultTransferFileProvider',
          'android:authorities': '${applicationId}.transfer.fileprovider',
          'android:exported': 'false',
          'android:grantUriPermissions': 'true',
        },
        'meta-data': [
          {
            $: {
              'android:name': 'android.support.FILE_PROVIDER_PATHS',
              'android:resource': '@xml/clipvault_transfer_file_paths',
            },
          },
        ],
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
          'android:icon': '@drawable/ic_qs_clipvault',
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

function withClipVaultAndroidResources(config) {
  return withDangerousMod(config, [
    'android',
    async (mod) => {
      const resRoot = path.join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res')
      const xmlDir = path.join(resRoot, 'xml')
      const drawableDir = path.join(resRoot, 'drawable')
      fs.mkdirSync(xmlDir, { recursive: true })
      fs.mkdirSync(drawableDir, { recursive: true })
      fs.writeFileSync(path.join(xmlDir, 'network_security_config.xml'), NETWORK_SECURITY_CONFIG_XML, 'utf8')
      fs.writeFileSync(path.join(xmlDir, 'clipvault_transfer_file_paths.xml'), TRANSFER_FILE_PATHS_XML, 'utf8')
      fs.writeFileSync(path.join(drawableDir, 'ic_qs_clipvault.xml'), QS_TILE_ICON_XML, 'utf8')
      return mod
    },
  ])
}

/**
 * Persists MainActivity intent capture hooks across `expo prebuild --clean`:
 * - Captures ACTION_CLIPVAULT_TRANSFER_SHARE in both `onCreate` and `onNewIntent` (after `setIntent(intent)`)
 *   into `PendingTransferShareStore`, avoiding ReactActivityDelegateWrapper startup races while
 *   keeping transient ContentProvider URI read permissions bound to MainActivity.
 */
function withClipVaultMainActivity(config) {
  return withMainActivity(config, (mod) => {
    let src = mod.modResults.contents

    if (!src.includes('import android.content.Intent')) {
      src = src.replace(
        'import android.os.Bundle',
        'import android.content.Intent\nimport android.os.Bundle',
      )
    }
    if (!src.includes('import com.yinaoxiong.clipvault.nativebridge.PendingTransferShareStore')) {
      src = src.replace(
        'import expo.modules.ReactActivityDelegateWrapper',
        'import com.yinaoxiong.clipvault.nativebridge.PendingTransferShareStore\nimport expo.modules.ReactActivityDelegateWrapper',
      )
    }

    const onCreateHook = 'PendingTransferShareStore.captureFromMainActivityIntent(intent)'
    if (!src.includes(onCreateHook)) {
      const superOnCreateRe = /(super\.onCreate\([^\n]*\))/
      if (!superOnCreateRe.test(src)) {
        throw new Error('withClipVaultMainActivity: failed to find super.onCreate(...) anchor in MainActivity.kt')
      }
      src = src.replace(
        superOnCreateRe,
        `$1\n    ${onCreateHook}`,
      )
    }

    if (!src.includes('override fun onNewIntent(')) {
      const onNewIntentBlock = [
        '',
        '  override fun onNewIntent(intent: Intent) {',
        '    super.onNewIntent(intent)',
        '    setIntent(intent)',
        '    PendingTransferShareStore.captureFromMainActivityIntent(intent)',
        '  }',
        '',
      ].join('\n')
      const anchor = '  override fun getMainComponentName()'
      if (!src.includes(anchor)) {
        throw new Error('withClipVaultMainActivity: failed to find getMainComponentName anchor in MainActivity.kt')
      }
      src = src.replace(anchor, `${onNewIntentBlock}\n${anchor}`)
    }

    mod.modResults.contents = src
    return mod
  })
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
  config = withClipVaultAndroidResources(config)
  config = withClipVaultMainActivity(config)
  config = withUnsignedReleaseBuild(config)
  return config
}
