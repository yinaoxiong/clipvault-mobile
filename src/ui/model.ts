import type { MobileSyncConfig, StoredClip } from '../core/types'
import { isLoopbackHost } from '../core/webdav'

export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000))
  if (diffSec < 45) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr} 小时前`
  const d = new Date(timestampMs)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const min = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min}`
}

export function formatDeviceLabel(clip: Pick<StoredClip, 'revision' | 'sourceApp'>): {
  label: string
  isAndroid: boolean
} {
  const dev = clip.revision.deviceId.toLowerCase()
  const app = (clip.sourceApp ?? '').toLowerCase()
  if (dev.startsWith('android') || app.includes('android')) {
    return { label: 'Android', isAndroid: true }
  }
  if (dev.includes('mac') || dev.includes('darwin') || app.includes('finder') || app.includes('iterm')) {
    return { label: 'Mac', isAndroid: false }
  }
  if (dev.includes('win') || app.endsWith('.exe')) {
    return { label: 'Windows', isAndroid: false }
  }
  const short = clip.revision.deviceId.length > 10
    ? clip.revision.deviceId.slice(0, 8)
    : clip.revision.deviceId
  return { label: short || '电脑', isAndroid: false }
}

export function isMonospacePreview(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  return /^(?:git |npm |uv |curl |docker |adb |ssh |https?:\/\/|[A-Za-z]:\\|\/[\w.-]+\/)/.test(trimmed)
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function extractBase64FromDataUrl(dataUrl: string): string {
  const idx = dataUrl.indexOf(',')
  if (idx < 0) throw new Error('无效的图片数据格式')
  return dataUrl.slice(idx + 1).replace(/\s+/g, '')
}

export function validateWebDavForm(form: MobileSyncConfig): string | null {
  const endpoint = form.endpoint.trim()
  if (!endpoint) return '请填写 WebDAV 服务器地址'
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch {
    return 'WebDAV 服务器地址格式不正确（需以 https:// 开头）'
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return 'WebDAV 服务器地址必须使用 https:// 或 http://'
  }
  if (form.username.includes(':')) {
    return 'WebDAV 用户名不能包含冒号'
  }
  const hasCredentials = Boolean(form.username || form.password)
  if (hasCredentials && parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    return '带账号密码的非本机 WebDAV 地址必须使用 HTTPS'
  }
  const prefix = form.prefix.trim()
  if (prefix.includes('..') || prefix.includes('\\')) {
    return '远端目录前缀包含非法路径字符'
  }
  if (!form.passphrase) {
    return '请填写端到端加密主口令'
  }
  return null
}
