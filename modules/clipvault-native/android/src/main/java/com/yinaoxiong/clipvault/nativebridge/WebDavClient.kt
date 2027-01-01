package com.yinaoxiong.clipvault.nativebridge

import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.URLDecoder
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

class WebDavHttpException(val status: Int, message: String) : IOException(message)

data class RemoteObjectMeta(
  val key: String,
  val size: Long? = null,
  val etag: String? = null,
  val lastModified: String? = null,
)

/**
 * OkHttp WebDAV client aligned with desktop utools-clipvault WebDavStore:
 * - Enforces HTTPS for authenticated non-loopback endpoints
 * - Rejects ':' in username
 * - Supports PROPFIND (depth 0/1, multi-propstat XML), MKCOL, GET, PUT, and PUT If-None-Match: *
 */
class WebDavClient(
  endpointRaw: String,
  username: String = "",
  password: String = "",
  httpClient: OkHttpClient? = null,
) {
  private val baseUrl: HttpUrl
  private val basePath: String
  private val authHeader: String?
  private val client: OkHttpClient
  private val redirectClient: OkHttpClient
  private val streamClient: OkHttpClient

  init {
    val parsed = endpointRaw.trim().toHttpUrlOrNull()
      ?: throw IllegalArgumentException("无效的 WebDAV 地址")
    if (parsed.scheme != "http" && parsed.scheme != "https") {
      throw IllegalArgumentException("WebDAV 地址必须使用 HTTP 或 HTTPS")
    }
    require(!username.contains(':')) { "WebDAV 用户名不能包含冒号" }
    val hasCredentials = username.isNotEmpty() || password.isNotEmpty()
    if (hasCredentials && parsed.scheme == "http" && !isLoopbackHost(parsed.host)) {
      throw IllegalArgumentException("带账号密码的非本机 WebDAV 地址必须使用 HTTPS")
    }
    baseUrl = parsed
    basePath = parsed.encodedPath.trimEnd('/')
    authHeader = if (username.isNotEmpty()) {
      "Basic " + ClipVaultCrypto.toBase64("$username:$password".toByteArray(Charsets.UTF_8))
    } else {
      null
    }
    val baseClient = httpClient ?: OkHttpClient.Builder()
      .connectTimeout(15, TimeUnit.SECONDS)
      .readTimeout(30, TimeUnit.SECONDS)
      .writeTimeout(30, TimeUnit.SECONDS)
      .build()
    client = baseClient.newBuilder().followRedirects(false).followSslRedirects(false).build()
    redirectClient = baseClient.newBuilder().followRedirects(true).followSslRedirects(true).build()
    streamClient = baseClient.newBuilder()
      .callTimeout(0, TimeUnit.MILLISECONDS)
      .connectTimeout(20, TimeUnit.SECONDS)
      .readTimeout(60, TimeUnit.SECONDS)
      .writeTimeout(60, TimeUnit.SECONDS)
      .followRedirects(false)
      .followSslRedirects(false)
      .build()
  }

  private fun keyParts(key: String, allowEmpty: Boolean = false): List<String> {
    val trimmed = key.trim('/')
    if (trimmed.isEmpty()) {
      if (allowEmpty) return emptyList()
      throw IllegalArgumentException("Remote key cannot be empty")
    }
    val parts = trimmed.split('/')
    for (p in parts) {
      if (p.isEmpty() || p == "." || p == ".." || p.contains('\\') || p.contains('\u0000')) {
        throw IllegalArgumentException("Invalid remote key segment: $p")
      }
    }
    return parts
  }

  private fun encodeSegment(seg: String): String {
    return URLEncoder.encode(seg, "UTF-8").replace("+", "%20")
  }

  private fun urlFor(key: String, directory: Boolean = false): HttpUrl {
    val parts = keyParts(key, allowEmpty = true)
    val joined = if (parts.isEmpty()) {
      basePath
    } else {
      "$basePath/${parts.joinToString("/") { encodeSegment(it) }}"
    }
    val finalPath = (joined + if (directory) "/" else "").ifEmpty { "/" }
    return baseUrl.newBuilder().encodedPath(finalPath).query(null).fragment(null).build()
  }

  private fun newRequest(url: HttpUrl): Request.Builder {
    val b = Request.Builder().url(url)
    if (authHeader != null) b.header("Authorization", authHeader)
    return b
  }

  private fun assertOk(status: Int, op: String, bodySnippet: String = "") {
    if (status !in 200..299) {
      val suffix = if (bodySnippet.isNotBlank()) " (${bodySnippet.take(120)})" else ""
      throw WebDavHttpException(status, "$op 失败: HTTP $status$suffix")
    }
  }

  private fun propfind(key: String, depth: String): Pair<Int, String> {
    val req = newRequest(urlFor(key, directory = true))
      .header("Depth", depth)
      .method("PROPFIND", PROPFIND_BODY.toRequestBody(XML_MEDIA_TYPE))
      .build()
    client.newCall(req).execute().use { resp ->
      return resp.code to (resp.body?.string() ?: "")
    }
  }

  fun testConnection() {
    val (status, body) = propfind("", "0")
    assertOk(status, "WebDAV 目录访问", body)
  }

  fun ensureDir(key: String, verified: MutableSet<String>? = null) {
    val parts = keyParts(key, allowEmpty = true)
    var current = ""
    for (part in parts) {
      current = if (current.isEmpty()) part else "$current/$part"
      if (verified?.contains(current) == true) continue
      val req = newRequest(urlFor(current, directory = true))
        .method("MKCOL", ByteArray(0).toRequestBody(null))
        .build()
      val status = client.newCall(req).execute().use { it.code }
      if (status == 405 || status == 403 || status == 301 || status == 409) {
        val (checkStatus, _) = propfind(current, "0")
        if (checkStatus in 200..299) {
          verified?.add(current)
          continue
        }
        assertOk(status, "WebDAV 创建目录")
      } else {
        assertOk(status, "WebDAV 创建目录")
      }
      verified?.add(current)
    }
  }

  /**
   * Downloads a remote object. Returns null ONLY on explicit HTTP 404.
   * Any other non-2xx status throws WebDavHttpException so callers never treat 5xx/auth failure as missing.
   */
  fun get(key: String): ByteArray? {
    val req = newRequest(urlFor(key, directory = false)).get().build()
    redirectClient.newCall(req).execute().use { resp ->
      if (resp.code == 404) return null
      if (resp.code !in 200..299) {
        throw WebDavHttpException(resp.code, "WebDAV 下载失败: HTTP ${resp.code}")
      }
      return resp.body?.bytes() ?: ByteArray(0)
    }
  }

  fun put(key: String, bytes: ByteArray) {
    val req = newRequest(urlFor(key, directory = false))
      .put(bytes.toRequestBody(OCTET_MEDIA_TYPE))
      .build()
    client.newCall(req).execute().use { resp ->
      assertOk(resp.code, "WebDAV 上传")
    }
  }

  fun putIfAbsent(key: String, bytes: ByteArray): Boolean {
    val req = newRequest(urlFor(key, directory = false))
      .header("If-None-Match", "*")
      .put(bytes.toRequestBody(OCTET_MEDIA_TYPE))
      .build()
    client.newCall(req).execute().use { resp ->
      if (resp.code == 412) return false
      assertOk(resp.code, "WebDAV 条件上传")
      return true
    }
  }

  fun delete(key: String) {
    val req = newRequest(urlFor(key, directory = false))
      .delete()
      .build()
    client.newCall(req).execute().use { resp ->
      if (resp.code == 404) return
      assertOk(resp.code, "WebDAV 删除")
    }
  }

  /**
   * Streaming PUT with exact Content-Length, no total wall-clock cap (60s idle read/write timeout),
   * and isOneShot() = true so OkHttp never retries a partially consumed input stream.
   */
  fun putStream(
    key: String,
    contentLength: Long,
    callHolder: ((Call) -> Unit)? = null,
    writer: (OutputStream) -> Unit,
  ) {
    require(contentLength >= 0L) { "Invalid stream content length" }
    val body = object : RequestBody() {
      override fun contentType() = OCTET_MEDIA_TYPE
      override fun contentLength(): Long = contentLength
      override fun isOneShot(): Boolean = true
      override fun writeTo(sink: BufferedSink) {
        writer(sink.outputStream())
        sink.flush()
      }
    }
    val req = newRequest(urlFor(key, directory = false))
      .put(body)
      .build()
    val call = streamClient.newCall(req)
    callHolder?.invoke(call)
    call.execute().use { resp ->
      assertOk(resp.code, "WebDAV 流式上传")
    }
  }

  /**
   * Streaming GET with explicit manual redirects (max 5 hops):
   * - Strips Authorization on cross-origin redirects (scheme, host, or port change)
   * - Forbids HTTPS -> HTTP downgrade
   * - Returns false ONLY on explicit HTTP 404; throws on non-2xx.
   */
  fun getStream(
    key: String,
    callHolder: ((Call) -> Unit)? = null,
    consumer: (InputStream, Long?) -> Unit,
  ): Boolean {
    var currentUrl = urlFor(key, directory = false)
    var sendAuth = authHeader != null
    for (hop in 0..MAX_REDIRECTS) {
      val builder = Request.Builder().url(currentUrl).get()
      if (sendAuth && authHeader != null) builder.header("Authorization", authHeader)
      val call = streamClient.newCall(builder.build())
      callHolder?.invoke(call)
      call.execute().use { resp ->
        val code = resp.code
        if (code in REDIRECT_CODES) {
          val location = resp.header("Location")?.trim()
            ?: throw WebDavHttpException(code, "WebDAV 重定向缺少 Location")
          if (hop >= MAX_REDIRECTS) throw IOException("WebDAV 重定向次数过多")
          val nextUrl = currentUrl.resolve(location)
            ?: throw IOException("无效的 WebDAV 重定向地址")
          if (nextUrl.scheme != "http" && nextUrl.scheme != "https") {
            throw IOException("不支持的 WebDAV 重定向协议")
          }
          if (nextUrl.username.isNotEmpty() || nextUrl.password.isNotEmpty()) {
            throw IOException("禁止包含凭据的 WebDAV 重定向地址")
          }
          if (currentUrl.scheme == "https" && nextUrl.scheme != "https") {
            throw IOException("禁止从 HTTPS 降级重定向到 HTTP")
          }
          val sameOrigin = nextUrl.scheme == currentUrl.scheme &&
            nextUrl.host.equals(currentUrl.host, ignoreCase = true) &&
            nextUrl.port == currentUrl.port
          if (!sameOrigin) sendAuth = false
          currentUrl = nextUrl
          return@use
        }
        if (code == 404) return false
        if (code !in 200..299) {
          throw WebDavHttpException(code, "WebDAV 流式下载失败: HTTP $code")
        }
        val body = resp.body ?: throw IOException("WebDAV 响应体为空")
        val len = body.contentLength().let { if (it >= 0L) it else null }
        consumer(body.byteStream(), len)
        return true
      }
    }
    throw IOException("WebDAV 重定向次数过多")
  }

  fun list(prefix: String): List<RemoteObjectMeta> {
    val parts = keyParts(prefix, allowEmpty = true).toMutableList()
    if (!prefix.endsWith("/") && parts.isNotEmpty()) parts.removeAt(parts.lastIndex)
    val pending = ArrayDeque<String>()
    pending.add(parts.joinToString("/"))
    val visited = HashSet<String>()
    val files = LinkedHashMap<String, RemoteObjectMeta>()
    val decodedBase = URLDecoder.decode(basePath, "UTF-8").trimEnd('/') + "/"

    while (pending.isNotEmpty()) {
      val parent = pending.removeLast()
      if (!visited.add(parent)) continue
      val (status, xml) = propfind(parent, "1")
      if (status == 404) continue
      assertOk(status, "WebDAV 列表查询", xml)
      if (!MULTISTATUS_REGEX.containsMatchIn(xml)) {
        throw IOException("Invalid WebDAV list response")
      }
      val expected = if (parent.isEmpty()) "" else "$parent/"
      for (entry in xmlBlocks(xml, "response")) {
        val href = xmlText(entry, "href")?.trim() ?: continue
        val resolved = urlFor(parent, directory = true).resolve(href) ?: continue
        val sameHost = resolved.host.equals(baseUrl.host, ignoreCase = true) &&
          (resolved.scheme == "http" || resolved.scheme == "https")
        val decodedPath = URLDecoder.decode(resolved.encodedPath, "UTF-8")
        if (!sameHost || !decodedPath.startsWith(decodedBase)) continue
        val key = decodedPath.substring(decodedBase.length).trimEnd('/')
        if (!key.startsWith(expected) || key.isEmpty() || key.substring(expected.length).contains('/')) continue
        keyParts(key)
        val okPropstats = xmlBlocks(entry, "propstat").filter { block ->
          val st = xmlText(block, "status") ?: ""
          STATUS_200_REGEX.containsMatchIn(st)
        }
        if (okPropstats.isEmpty()) continue
        val isCollection = okPropstats.any { COLLECTION_REGEX.containsMatchIn(it) }
        if (isCollection) {
          if (key.startsWith(prefix) || prefix.startsWith("$key/")) pending.add(key)
        } else if (key.startsWith(prefix)) {
          val size = okPropstats.firstNotNullOfOrNull { xmlText(it, "getcontentlength")?.trim()?.toLongOrNull() }
          val etag = okPropstats.firstNotNullOfOrNull { xmlText(it, "getetag")?.trim()?.ifEmpty { null } }
          val lastMod = okPropstats.firstNotNullOfOrNull { xmlText(it, "getlastmodified")?.trim()?.ifEmpty { null } }
          files[key] = RemoteObjectMeta(key = key, size = size, etag = etag, lastModified = lastMod)
        }
      }
    }
    return files.values.toList()
  }

  companion object {
    private val XML_MEDIA_TYPE = "application/xml; charset=utf-8".toMediaType()
    private val OCTET_MEDIA_TYPE = "application/octet-stream".toMediaType()
    private const val MAX_REDIRECTS = 5
    private val REDIRECT_CODES = setOf(301, 302, 303, 307, 308)
    private const val PROPFIND_BODY =
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?><d:propfind xmlns:d=\"DAV:\"><d:prop>" +
        "<d:resourcetype/><d:getcontentlength/><d:getetag/><d:getlastmodified/></d:prop></d:propfind>"
    private val MULTISTATUS_REGEX = Regex("<(?:[\\w.-]+:)?multistatus\\b", RegexOption.IGNORE_CASE)
    private val COLLECTION_REGEX = Regex("<(?:[\\w.-]+:)?collection(?:\\s|/|>)", RegexOption.IGNORE_CASE)
    private val STATUS_200_REGEX = Regex("\\b200\\b")
    private val IPV4_LOOPBACK_REGEX = Regex("^127(?:\\.\\d{1,3}){3}$")

    fun isLoopbackHost(hostname: String): Boolean {
      val host = hostname.trim().removePrefix("[").removeSuffix("]").lowercase()
      return host == "localhost" || host == "::1" || IPV4_LOOPBACK_REGEX.matches(host)
    }

    private fun xmlBlocks(xml: String, localName: String): List<String> {
      val regex = Regex(
        "<(?:[\\w.-]+:)?$localName\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?$localName>",
        RegexOption.IGNORE_CASE,
      )
      return regex.findAll(xml).map { it.groupValues[1] }.toList()
    }

    private fun xmlText(xml: String, localName: String): String? {
      val regex = Regex(
        "<(?:[\\w.-]+:)?$localName\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?$localName>",
        RegexOption.IGNORE_CASE,
      )
      val raw = regex.find(xml)?.groupValues?.get(1) ?: return null
      return raw
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
    }
  }
}
