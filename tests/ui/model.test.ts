import { describe, expect, it } from 'vitest'
import { DARK_THEME, getTheme, LIGHT_THEME } from '../../src/theme/tokens'
import {
  extractBase64FromDataUrl,
  formatBytes,
  formatDeviceLabel,
  formatRelativeTime,
  isMonospacePreview,
  validateWebDavForm,
} from '../../src/ui/model'

describe('UI model helpers and theme tokens', () => {
  it('returns distinct ClipVault light and dark theme palettes', () => {
    expect(getTheme('light')).toEqual(LIGHT_THEME)
    expect(getTheme('dark')).toEqual(DARK_THEME)
    expect(LIGHT_THEME.accent).toBe('#5870ff')
    expect(DARK_THEME.bg).toBe('#12141a')
  })

  it('formats relative time, device labels, monospace detection, and byte sizes', () => {
    const now = 1_767_200_000_000
    expect(formatRelativeTime(now - 10_000, now)).toBe('刚刚')
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe('5 分钟前')
    expect(formatRelativeTime(now - 3 * 3600_000, now)).toBe('3 小时前')

    expect(formatDeviceLabel({ revision: { at: 1, deviceId: 'android-abc', seq: 1 }, sourceApp: 'Android' })).toEqual({
      label: 'Android',
      isAndroid: true,
    })
    expect(formatDeviceLabel({ revision: { at: 1, deviceId: 'desktop-mac', seq: 1 } })).toEqual({
      label: 'Mac',
      isAndroid: false,
    })
    expect(formatDeviceLabel({ revision: { at: 1, deviceId: 'win-desktop', seq: 1 } })).toEqual({
      label: 'Windows',
      isAndroid: false,
    })

    expect(isMonospacePreview('git tag -a v1.5.0')).toBe(true)
    expect(isMonospacePreview('https://github.com/yinaoxiong')).toBe(true)
    expect(isMonospacePreview('明天上午 10 点开会')).toBe(false)

    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(2 * 1024 * 1024)).toBe('2.00 MB')
    expect(extractBase64FromDataUrl('data:image/png;base64,QUJD\n')).toBe('QUJD')
  })

  it('validates manual WebDAV form with HTTPS enforcement and colon check', () => {
    expect(
      validateWebDavForm({
        endpoint: 'http://dav.example.com/dav',
        prefix: 'clipvault',
        username: 'alice',
        password: 'pw',
        passphrase: 'secret',
      }),
    ).toMatch(/HTTPS/)

    expect(
      validateWebDavForm({
        endpoint: 'https://dav.example.com/dav',
        prefix: 'clipvault',
        username: 'bad:user',
        password: 'pw',
        passphrase: 'secret',
      }),
    ).toMatch(/冒号/)

    expect(
      validateWebDavForm({
        endpoint: 'http://127.0.0.1:8080/dav',
        prefix: 'clipvault',
        username: 'alice',
        password: 'pw',
        passphrase: 'secret',
      }),
    ).toBeNull()

    expect(
      validateWebDavForm({
        endpoint: 'https://webdav.example.com/dav',
        prefix: 'clipvault',
        username: 'alice',
        password: 'pw',
        passphrase: 'secret',
      }),
    ).toBeNull()
  })
})
