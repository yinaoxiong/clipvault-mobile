import type { ExpoConfig } from 'expo/config'

const config: ExpoConfig = {
  name: 'ClipVault',
  slug: 'clipvault-mobile',
  version: '0.1.1',
  scheme: 'clipvault',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  icon: './assets/icon.png',
  android: {
    package: 'com.yinaoxiong.clipvault',
    versionCode: 2,
    adaptiveIcon: {
      foregroundImage: './assets/adaptive-icon.png',
      backgroundImage: './assets/adaptive-background.png',
      backgroundColor: '#556BFF',
      monochromeImage: './assets/monochrome-icon.png',
    },
    blockedPermissions: [
      'android.permission.CAMERA',
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.WRITE_EXTERNAL_STORAGE',
      'android.permission.READ_MEDIA_IMAGES',
      'android.permission.READ_MEDIA_VIDEO',
      'android.permission.READ_MEDIA_AUDIO',
      'android.permission.SYSTEM_ALERT_WINDOW',
      'android.permission.RECORD_AUDIO',
    ],
  },
  ios: {
    bundleIdentifier: 'com.yinaoxiong.clipvault',
    supportsTablet: true,
  },
  plugins: [
    './plugins/withClipVaultAndroid',
  ],
}

export default config
