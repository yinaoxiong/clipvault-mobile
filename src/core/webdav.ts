import { bytesToBase64, utf8ToBytes } from './encoding'
import type { RemoteObject, RemoteStore, WebDavConfig } from './types'

const PROPFIND_XML =
  '<?xml version="1.0" encoding="UTF-8"?><d:propfind xmlns:d="DAV:"><d:prop>' +
  '<d:resourcetype/><d:getcontentlength/><d:getetag/><d:getlastmodified/></d:prop></d:propfind>'

export class RemoteHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'RemoteHttpError'
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host)
}

export function keyParts(key: string, allowEmpty = false): string[] {
  const trimmed = key.replace(/^\/+|\/+$/g, '')
  if (!trimmed) {
    if (allowEmpty) return []
    throw new Error('Remote key cannot be empty')
  }
  const parts = trimmed.split('/')
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.includes('\\') || part.includes('\0')) {
      throw new Error(`Invalid remote key segment: ${part}`)
    }
  }
  return parts
}

function uriPart(part: string): string {
  return encodeURIComponent(part)
}

function xmlBlocks(xml: string, localName: string): string[] {
  const re = new RegExp(`<(?:[\\w.-]+:)?${localName}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${localName}>`, 'gi')
  const out: string[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) out.push(m[1])
  return out
}

function xmlText(xml: string, localName: string): string | undefined {
  const re = new RegExp(`<(?:[\\w.-]+:)?${localName}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${localName}>`, 'i')
  const m = re.exec(xml)
  if (!m) return undefined
  return m[1]
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
}

export type FetchLike = typeof fetch

export class WebDavRemoteStore implements RemoteStore {
  private readonly endpoint: URL
  private readonly base: string
  private readonly headers: Record<string, string>
  private readonly fetchImpl: FetchLike

  constructor(config: WebDavConfig, fetchImpl: FetchLike = fetch) {
    let parsed: URL
    try {
      parsed = new URL(config.endpoint.trim())
    } catch {
      throw new Error('无效的 WebDAV 服务器地址')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('WebDAV 地址必须以 https:// 或 http:// 开头')
    }
    if (config.username?.includes(':')) {
      throw new Error('WebDAV 用户名不能包含冒号')
    }
    const hasCredentials = Boolean(config.username || config.password)
    if (hasCredentials && parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
      throw new Error('带账号密码的非本机 WebDAV 地址必须使用 HTTPS')
    }
    this.endpoint = parsed
    this.base = parsed.pathname.replace(/\/$/, '')
    this.headers = config.username
      ? { authorization: 'Basic ' + bytesToBase64(utf8ToBytes(`${config.username}:${config.password ?? ''}`)) }
      : {}
    this.fetchImpl = fetchImpl
  }

  private buildUrl(key: string, directory = false): string {
    const parts = keyParts(key, true)
    const joined = parts.length ? `${this.base}/${parts.map(uriPart).join('/')}` : this.base
    const pathname = `${joined}${directory ? '/' : ''}` || '/'
    const url = new URL(this.endpoint.toString())
    url.pathname = pathname
    url.search = ''
    url.hash = ''
    return url.toString()
  }

  private async call(
    method: string,
    key: string,
    directory = false,
    extraHeaders?: Record<string, string>,
    body?: Uint8Array | string,
    followRedirects = false,
  ): Promise<{ status: number; bytes: Uint8Array }> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 30_000)
    try {
      const response = await this.fetchImpl(this.buildUrl(key, directory), {
        method,
        headers: { ...this.headers, ...extraHeaders },
        body: body as BodyInit | undefined,
        redirect: followRedirects ? 'follow' : 'manual',
        signal: controller.signal,
      })
      const buf = new Uint8Array(await response.arrayBuffer())
      return { status: response.status, bytes: buf }
    } finally {
      clearTimeout(timeout)
    }
  }

  private assertOk(status: number, op: string) {
    if (status < 200 || status >= 300) {
      throw new RemoteHttpError(status, `${op} 失败: HTTP ${status}`)
    }
  }

  private propfind(key: string, depth: '0' | '1') {
    return this.call('PROPFIND', key, true, {
      depth,
      'content-type': 'application/xml; charset=utf-8',
    }, PROPFIND_XML)
  }

  async testConnection(): Promise<void> {
    const res = await this.propfind('', '0')
    this.assertOk(res.status, 'WebDAV 目录访问')
  }

  async ensureDir(key: string, verified?: Set<string>): Promise<void> {
    const parts = keyParts(key, true)
    let current = ''
    for (const part of parts) {
      current = current ? `${current}/${part}` : part
      if (verified?.has(current)) continue
      const res = await this.call('MKCOL', current, true)
      if (res.status === 405 || res.status === 403 || res.status === 301 || res.status === 409) {
        const check = await this.propfind(current, '0')
        if (check.status >= 200 && check.status < 300) {
          verified?.add(current)
          continue
        }
        this.assertOk(res.status, 'WebDAV 创建目录')
      } else {
        this.assertOk(res.status, 'WebDAV 创建目录')
      }
      verified?.add(current)
    }
  }

  async list(prefix: string): Promise<RemoteObject[]> {
    const parts = keyParts(prefix, true)
    if (!prefix.endsWith('/')) parts.pop()
    const pending = [parts.join('/')]
    const visited = new Set<string>()
    const files = new Map<string, RemoteObject>()
    const baseDecoded = decodeURIComponent(this.base) + '/'

    while (pending.length) {
      const parent = pending.pop()!
      if (visited.has(parent)) continue
      visited.add(parent)
      const res = await this.propfind(parent, '1')
      if (res.status === 404) continue
      this.assertOk(res.status, 'WebDAV 列表查询')
      const xml = new TextDecoder('utf-8').decode(res.bytes)
      if (!/<(?:[\w.-]+:)?multistatus\b/i.test(xml)) {
        throw new Error('Invalid WebDAV list response')
      }
      const expected = parent ? `${parent}/` : ''
      const parentUrl = new URL(this.buildUrl(parent, true))
      for (const entry of xmlBlocks(xml, 'response')) {
        const href = xmlText(entry, 'href')?.trim()
        if (!href) continue
        const resolved = new URL(href, parentUrl)
        const sameOrigin = resolved.origin === this.endpoint.origin || (
          (resolved.protocol === 'http:' || resolved.protocol === 'https:') &&
          (this.endpoint.protocol === 'http:' || this.endpoint.protocol === 'https:') &&
          resolved.hostname.toLowerCase() === this.endpoint.hostname.toLowerCase()
        )
        const decodedPath = decodeURIComponent(resolved.pathname)
        if (!sameOrigin || !decodedPath.startsWith(baseDecoded)) continue
        const key = decodedPath.slice(baseDecoded.length).replace(/\/$/, '')
        if (!key.startsWith(expected) || !key || key.slice(expected.length).includes('/')) continue
        keyParts(key)
        const okPropstats = xmlBlocks(entry, 'propstat').filter((block) => /\b200\b/.test(xmlText(block, 'status') ?? ''))
        if (okPropstats.length === 0) continue
        if (okPropstats.some((block) => /<(?:[\w.-]+:)?collection(?:\s|\/|>)/i.test(block))) {
          if (key.startsWith(prefix) || prefix.startsWith(`${key}/`)) pending.push(key)
        } else if (key.startsWith(prefix)) {
          const sizeText = okPropstats
            .map((b) => xmlText(b, 'getcontentlength'))
            .find((v) => v !== undefined && v.trim() !== '')
          const size = sizeText !== undefined ? Number(sizeText) : Number.NaN
          const etag = okPropstats
            .map((b) => xmlText(b, 'getetag')?.trim())
            .find((v) => Boolean(v))
          const lastModified = okPropstats
            .map((b) => xmlText(b, 'getlastmodified')?.trim())
            .find((v) => Boolean(v))
          files.set(key, {
            key,
            ...(Number.isFinite(size) ? { size } : {}),
            ...(etag ? { etag } : {}),
            ...(lastModified ? { lastModified } : {}),
          })
        }
      }
    }
    return Array.from(files.values())
  }

  async get(key: string): Promise<Uint8Array | null> {
    const res = await this.call('GET', key, false, undefined, undefined, true)
    if (res.status === 404) return null
    this.assertOk(res.status, 'WebDAV 下载')
    return res.bytes
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const res = await this.call('PUT', key, false, { 'content-type': 'application/octet-stream' }, bytes)
    this.assertOk(res.status, 'WebDAV 上传')
  }

  async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    const res = await this.call('PUT', key, false, {
      'content-type': 'application/octet-stream',
      'if-none-match': '*',
    }, bytes)
    if (res.status === 412) return false
    this.assertOk(res.status, 'WebDAV 条件上传')
    return true
  }
}
