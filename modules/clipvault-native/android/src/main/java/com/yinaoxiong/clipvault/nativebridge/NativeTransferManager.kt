package com.yinaoxiong.clipvault.nativebridge

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import okhttp3.Call
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

data class TransferItemMeta(
  val id: String,
  val version: Int = 1,
  val layout: String = "single",
  val name: String,
  val size: Long,
  val mime: String,
  val sha256: String,
  val chunkSize: Int = TransferCrypto.DEFAULT_CHUNK_SIZE,
  val createdAt: Long,
  val senderDeviceId: String,
  val senderLabel: String,
  val unsupportedLayout: Boolean = false,
) {
  fun toJsonObj(): JsonVal.Obj = CanonicalJson.obj(
    "version" to CanonicalJson.num(version),
    "layout" to CanonicalJson.str(layout),
    "id" to CanonicalJson.str(id),
    "name" to CanonicalJson.str(name),
    "size" to CanonicalJson.num(size),
    "mime" to CanonicalJson.str(mime),
    "sha256" to CanonicalJson.str(sha256),
    "chunkSize" to CanonicalJson.num(chunkSize),
    "createdAt" to CanonicalJson.num(createdAt),
    "senderDeviceId" to CanonicalJson.str(senderDeviceId),
    "senderLabel" to CanonicalJson.str(senderLabel),
  )

  fun toBridgeMap(): Map<String, Any> {
    val map = LinkedHashMap<String, Any>()
    map["id"] = id
    map["version"] = version
    map["layout"] = layout
    map["name"] = name
    map["size"] = size.toDouble()
    map["mime"] = mime
    map["sha256"] = sha256
    map["chunkSize"] = chunkSize
    map["createdAt"] = createdAt.toDouble()
    map["senderDeviceId"] = senderDeviceId
    map["senderLabel"] = senderLabel
    map["unsupportedLayout"] = unsupportedLayout
    return map
  }
}

class TransferSoftLimitException(
  val fileName: String,
  val fileSize: Long,
  val limitBytes: Long,
) : IOException("文件超过默认软上限 (${fileSize} > ${limitBytes})")

data class TransferDownloadResult(
  val savedUriOrPath: String,
  val fileName: String,
  val mime: String,
  val sha256: String,
  val requiresSafFallback: Boolean = false,
)

/**
 * Android native streaming file transfer manager matching desktop TransferManager:
 * - Independent <prefix>/transfers/{items,data} namespace
 * - Reuses vault.json + HKDF-SHA256 domain-isolated keys
 * - On salt rotation: updates cached vault key & calls storage.markSaltChanged() ONLY
 *   (NEVER consumes the flag so MobileSyncEngine resets its SQLite cursors safely)
 * - Atomic upload (data -> meta; rollback data on any error) & delete (meta -> data)
 * - Never auto-expires completed transfers; sweeps only >24h orphan .bin.enc with valid lastModified
 *   using SimpleDateFormat (minSdkVersion 24 compatible, zero java.time.* usage).
 */
class NativeTransferManager(
  private val storage: SyncStateStorage,
  private val clientFactory: (StoredSyncConfig) -> WebDavClient = { cfg ->
    WebDavClient(cfg.endpoint, cfg.username, cfg.password)
  },
  private val clock: () -> Long = { System.currentTimeMillis() },
  private val orphanGraceMs: Long = ORPHAN_GRACE_MS,
  private val orphanSweepIntervalMs: Long = ORPHAN_SWEEP_INTERVAL_MS,
) {
  companion object {
    const val ORPHAN_GRACE_MS = 24L * 60L * 60L * 1000L
    const val ORPHAN_SWEEP_INTERVAL_MS = 10L * 60L * 1000L
    private val SHA256_REGEX = Regex("^[0-9a-f]{64}$")

    private val activeOps = ConcurrentHashMap<String, ActiveTransferOp>()

    fun cancel(opId: String? = null) {
      if (!opId.isNullOrBlank()) {
        activeOps[opId]?.cancel()
      } else {
        for (op in activeOps.values) op.cancel()
      }
    }

    /**
     * Parses RFC 1123 HTTP-date (WebDAV getlastmodified) and ISO-8601 UTC fallback
     * without java.time.* so minSdkVersion 24 passes Android lintVital cleanly.
     */
    fun parseHttpDateMs(raw: String?): Long? {
      val s = raw?.trim() ?: return null
      if (s.isEmpty()) return null
      val patterns = arrayOf(
        "EEE, dd MMM yyyy HH:mm:ss zzz",
        "EEE, dd MMM yyyy HH:mm:ss Z",
        "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
        "yyyy-MM-dd'T'HH:mm:ss'Z'",
      )
      for (pattern in patterns) {
        try {
          val sdf = SimpleDateFormat(pattern, Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
            isLenient = false
          }
          val parsed = sdf.parse(s)
          if (parsed != null) return parsed.time
        } catch (_: Exception) {
          // try next format
        }
      }
      return null
    }
  }

  private class ActiveTransferOp {
    val cancelled = AtomicBoolean(false)
    @Volatile
    var call: Call? = null

    fun cancel() {
      cancelled.set(true)
      call?.cancel()
    }
  }

  private val lastSweepAt = AtomicLong(0L)

  private fun requireConfig(): StoredSyncConfig {
    return storage.getSyncConfig()
      ?: throw IllegalStateException("请先在「同步设置」中配置 WebDAV 服务器和同步口令")
  }

  private fun metaPath(prefix: String, id: String): String {
    TransferCrypto.assertTransferId(id)
    return ClipVaultCrypto.joinRemotePath(prefix, "transfers/items/$id.meta.enc")
  }

  private fun dataPath(prefix: String, id: String): String {
    TransferCrypto.assertTransferId(id)
    return ClipVaultCrypto.joinRemotePath(prefix, "transfers/data/$id.bin.enc")
  }

  private fun resolveVaultKey(
    cfg: StoredSyncConfig,
    webdav: WebDavClient,
    allowCreateIfEmpty: Boolean,
  ): ByteArray? {
    val scopeId = cfg.keyScopeId()
    val vaultPath = ClipVaultCrypto.joinRemotePath(cfg.prefix, "vault.json")
    val vaultBytes = webdav.get(vaultPath)
    if (vaultBytes != null) {
      val vaultJson = vaultBytes.toString(Charsets.UTF_8)
      val remoteMeta = ClipVaultCrypto.parseVaultHeaderMeta(vaultJson)
      val cached = storage.getCachedVaultKey()
      if (
        cached != null &&
        cached.scopeId == scopeId &&
        cached.saltBase64 == remoteMeta.saltBase64 &&
        cached.verifierBase64 == remoteMeta.verifierBase64
      ) {
        return cached.key
      }
      val opened = ClipVaultCrypto.openVault(cfg.passphrase, vaultJson)
      val saltChanged = cached != null &&
        cached.scopeId == scopeId &&
        cached.saltBase64 != opened.saltBase64
      storage.saveCachedVaultKey(
        CachedVaultKey(
          scopeId = scopeId,
          saltBase64 = opened.saltBase64,
          verifierBase64 = opened.verifierBase64,
          key = opened.key,
        ),
      )
      if (saltChanged) {
        // Mark for MobileSyncEngine without consuming the flag!
        storage.markSaltChanged()
      }
      return opened.key
    }

    if (!allowCreateIfEmpty) return null

    // Only initialize vault.json on a genuinely empty remote prefix.
    for (dir in listOf("manifests/", "snapshots/", "events/", "transfers/")) {
      if (webdav.list(ClipVaultCrypto.joinRemotePath(cfg.prefix, dir)).isNotEmpty()) {
        throw IOException("云端目录已有数据但缺少 vault.json，请先在电脑端检查同步目录")
      }
    }
    val prefixNorm = ClipVaultCrypto.normalizePrefix(cfg.prefix)
    if (prefixNorm.isNotEmpty()) webdav.ensureDir(prefixNorm)
    val salt = TransferCrypto.randomSalt16()
    val key = ClipVaultCrypto.deriveVaultKey(cfg.passphrase, salt)
    val verifier = ClipVaultCrypto.encrypt(
      key,
      ClipVaultCrypto.VERIFIER_TEXT.toByteArray(Charsets.UTF_8),
      ClipVaultCrypto.VERIFIER_AAD,
    )
    val saltB64 = ClipVaultCrypto.toBase64(salt)
    val verifierB64 = ClipVaultCrypto.toBase64(verifier)
    val headerJson = CanonicalJson.encode(
      CanonicalJson.obj(
        "version" to CanonicalJson.num(1),
        "salt" to CanonicalJson.str(saltB64),
        "verifier" to CanonicalJson.str(verifierB64),
      ),
    )
    val wrote = webdav.putIfAbsent(vaultPath, headerJson.toByteArray(Charsets.UTF_8))
    if (wrote) {
      storage.saveCachedVaultKey(CachedVaultKey(scopeId, saltB64, verifierB64, key))
      return key
    }
    val racedBytes = webdav.get(vaultPath)
      ?: throw IOException("无法初始化云端 vault.json")
    val opened = ClipVaultCrypto.openVault(cfg.passphrase, racedBytes.toString(Charsets.UTF_8))
    storage.saveCachedVaultKey(CachedVaultKey(scopeId, opened.saltBase64, opened.verifierBase64, opened.key))
    return opened.key
  }

  private fun parseMetaJson(jsonText: String, expectedId: String): TransferItemMeta {
    val obj = CanonicalJson.parseObject(jsonText)
    val version = obj.long("version")?.toInt() ?: throw IllegalArgumentException("Missing transfer version")
    require(version == 1) { "Unsupported transfer metadata version: $version" }
    val layout = obj.str("layout")?.trim()?.ifEmpty { null }
      ?: throw IllegalArgumentException("Missing transfer layout")
    val id = obj.str("id") ?: throw IllegalArgumentException("Missing transfer id")
    require(id == expectedId && TransferCrypto.isValidTransferId(id)) {
      "Transfer metadata id mismatch: $id != $expectedId"
    }
    val rawName = obj.str("name")?.trim()?.ifEmpty { null }
      ?: throw IllegalArgumentException("Missing transfer file name")
    require(rawName.toByteArray(Charsets.UTF_8).size <= 255) { "Transfer file name too long" }
    val size = obj.long("size") ?: throw IllegalArgumentException("Missing transfer size")
    require(size >= 0L) { "Negative transfer size" }
    val mime = obj.str("mime") ?: "application/octet-stream"
    val sha256 = obj.str("sha256") ?: throw IllegalArgumentException("Missing transfer sha256")
    require(SHA256_REGEX.matches(sha256)) { "Invalid transfer sha256" }
    val chunkSize = (obj.long("chunkSize") ?: TransferCrypto.DEFAULT_CHUNK_SIZE.toLong()).toInt()
    if (layout == "single") {
      TransferCrypto.assertChunkSize(chunkSize)
    } else {
      require(chunkSize > 0) { "Invalid transfer chunkSize" }
    }
    val createdAt = obj.long("createdAt") ?: throw IllegalArgumentException("Missing transfer createdAt")
    require(createdAt >= 0L) { "Negative createdAt" }
    val senderDeviceId = obj.str("senderDeviceId")?.trim()?.ifEmpty { null }
      ?: throw IllegalArgumentException("Missing senderDeviceId")
    val senderLabel = obj.str("senderLabel")?.ifEmpty { null } ?: senderDeviceId
    return TransferItemMeta(
      id = id,
      version = version,
      layout = layout,
      name = TransferCrypto.sanitizeFileName(rawName),
      size = size,
      mime = mime,
      sha256 = sha256,
      chunkSize = chunkSize,
      createdAt = createdAt,
      senderDeviceId = senderDeviceId,
      senderLabel = senderLabel,
      unsupportedLayout = layout != "single",
    )
  }

  fun listTransfers(forceSweep: Boolean = false): List<TransferItemMeta> {
    val cfg = requireConfig()
    val webdav = clientFactory(cfg)
    val vaultKey = resolveVaultKey(cfg, webdav, allowCreateIfEmpty = false) ?: return emptyList()
    val metaKey = TransferCrypto.deriveTransferMetaKey(vaultKey)
    val itemsPrefix = ClipVaultCrypto.joinRemotePath(cfg.prefix, "transfers/items/")
    val objects = webdav.list(itemsPrefix)

    val knownIds = HashSet<String>()
    val items = ArrayList<TransferItemMeta>()
    for (obj in objects) {
      if (!obj.key.startsWith(itemsPrefix) || !obj.key.endsWith(".meta.enc")) continue
      val leaf = obj.key.substring(itemsPrefix.length)
      if (leaf.contains('/')) continue
      val id = leaf.removeSuffix(".meta.enc")
      if (!TransferCrypto.isValidTransferId(id)) continue
      knownIds.add(id)
      if (obj.size != null && obj.size > TransferCrypto.META_MAX_BYTES) continue
      try {
        val raw = webdav.get(obj.key) ?: continue
        if (raw.size > TransferCrypto.META_MAX_BYTES) continue
        val plain = ClipVaultCrypto.decrypt(metaKey, raw, ClipVaultCrypto.REMOTE_AAD_PREFIX + obj.key)
        items.add(parseMetaJson(plain.toString(Charsets.UTF_8), id))
      } catch (_: Exception) {
        // Skip single unreadable metadata entry rather than failing entire list.
      }
    }

    items.sortWith(compareByDescending<TransferItemMeta> { it.createdAt }.thenBy { it.id })

    val nowMs = clock()
    val prevSweep = lastSweepAt.get()
    if (forceSweep || nowMs - prevSweep >= orphanSweepIntervalMs) {
      if (forceSweep || lastSweepAt.compareAndSet(prevSweep, nowMs)) {
        if (forceSweep) lastSweepAt.set(nowMs)
        try {
          sweepOrphanDataObjects(cfg.prefix, webdav, knownIds, nowMs)
        } catch (_: Exception) {
          // Best-effort sweep only.
        }
      }
    }
    return items
  }

  private fun sweepOrphanDataObjects(
    prefix: String,
    webdav: WebDavClient,
    knownIds: Set<String>,
    nowMs: Long,
  ): Int {
    val dataPrefix = ClipVaultCrypto.joinRemotePath(prefix, "transfers/data/")
    val objects = webdav.list(dataPrefix)
    var swept = 0
    for (obj in objects) {
      if (!obj.key.startsWith(dataPrefix) || !obj.key.endsWith(".bin.enc")) continue
      val leaf = obj.key.substring(dataPrefix.length)
      if (leaf.contains('/')) continue
      val id = leaf.removeSuffix(".bin.enc")
      if (!TransferCrypto.isValidTransferId(id) || knownIds.contains(id)) continue
      val modMs = parseHttpDateMs(obj.lastModified) ?: continue
      if (nowMs - modMs <= orphanGraceMs) continue
      try {
        webdav.delete(obj.key)
        swept++
      } catch (_: Exception) {
        // Best-effort delete.
      }
    }
    return swept
  }

  fun getTransferMeta(id: String): TransferItemMeta? {
    TransferCrypto.assertTransferId(id)
    val cfg = requireConfig()
    val webdav = clientFactory(cfg)
    val vaultKey = resolveVaultKey(cfg, webdav, allowCreateIfEmpty = false) ?: return null
    val metaKey = TransferCrypto.deriveTransferMetaKey(vaultKey)
    val path = metaPath(cfg.prefix, id)
    val raw = webdav.get(path) ?: return null
    if (raw.size > TransferCrypto.META_MAX_BYTES) {
      throw IOException("Transfer metadata exceeds maximum allowed size")
    }
    val plain = ClipVaultCrypto.decrypt(metaKey, raw, ClipVaultCrypto.REMOTE_AAD_PREFIX + path)
    return parseMetaJson(plain.toString(Charsets.UTF_8), id)
  }

  fun uploadStream(
    displayName: String,
    plaintextSize: Long,
    mime: String? = null,
    sourceOpener: () -> InputStream,
    allowOversize: Boolean = false,
    opId: String = "up-" + TransferCrypto.randomTransferId().take(8),
    senderLabel: String = "Android",
    transferId: String = TransferCrypto.randomTransferId(),
    fileSalt: ByteArray = TransferCrypto.randomSalt16(),
    chunkSize: Int = TransferCrypto.DEFAULT_CHUNK_SIZE,
    onProgress: ((transferred: Long, total: Long) -> Unit)? = null,
  ): TransferItemMeta {
    require(plaintextSize >= 0L) { "文件大小无效" }
    val safeName = TransferCrypto.sanitizeFileName(displayName)
    val softLimit = storage.getTransferSoftLimitBytes()
    if (softLimit > 0L && plaintextSize > softLimit && !allowOversize) {
      throw TransferSoftLimitException(safeName, plaintextSize, softLimit)
    }

    val cfg = requireConfig()
    val webdav = clientFactory(cfg)
    val vaultKey = resolveVaultKey(cfg, webdav, allowCreateIfEmpty = true)
      ?: throw IOException("无法解析云端加密密钥")
    val metaKey = TransferCrypto.deriveTransferMetaKey(vaultKey)

    TransferCrypto.assertTransferId(transferId)
    TransferCrypto.assertChunkSize(chunkSize)
    val dataKey = dataPath(cfg.prefix, transferId)
    val metaKeyPath = metaPath(cfg.prefix, transferId)
    val expectedEncrypted = TransferCrypto.encryptedStreamLength(plaintextSize, chunkSize)

    val op = ActiveTransferOp()
    activeOps[opId] = op
    try {
      val verifiedDirs = HashSet<String>()
      webdav.ensureDir(ClipVaultCrypto.joinRemotePath(cfg.prefix, "transfers/data"), verifiedDirs)
      webdav.ensureDir(ClipVaultCrypto.joinRemotePath(cfg.prefix, "transfers/items"), verifiedDirs)

      var encResult: Cvf1EncryptResult? = null
      webdav.putStream(
        key = dataKey,
        contentLength = expectedEncrypted,
        callHolder = { op.call = it },
      ) { outStream ->
        sourceOpener().use { inStream ->
          encResult = TransferCrypto.encryptStreamTo(
            vaultKey = vaultKey,
            transferId = transferId,
            remoteDataPath = dataKey,
            plaintextSize = plaintextSize,
            source = inStream,
            output = outStream,
            chunkSize = chunkSize,
            fileSalt = fileSalt,
            isCancelled = { op.cancelled.get() },
            onProgress = { done -> onProgress?.invoke(done, plaintextSize) },
          )
        }
      }
      val finalEnc = encResult ?: throw IOException("流式加密未完成")
      if (op.cancelled.get()) throw IOException("已取消上传")

      val meta = TransferItemMeta(
        id = transferId,
        version = 1,
        layout = "single",
        name = safeName,
        size = finalEnc.plaintextBytes,
        mime = mime?.takeIf { it.isNotBlank() && it != "application/octet-stream" }
          ?: TransferCrypto.guessMimeType(safeName),
        sha256 = finalEnc.sha256,
        chunkSize = finalEnc.chunkSize,
        createdAt = clock(),
        senderDeviceId = storage.getDeviceId(),
        senderLabel = senderLabel,
      )
      val metaPlain = CanonicalJson.encodeUtf8(meta.toJsonObj())
      if (metaPlain.size > TransferCrypto.META_MAX_BYTES) {
        throw IOException("文件元数据过大")
      }
      val metaEnc = ClipVaultCrypto.encrypt(metaKey, metaPlain, ClipVaultCrypto.REMOTE_AAD_PREFIX + metaKeyPath)
      webdav.put(metaKeyPath, metaEnc)
      return meta
    } catch (e: Exception) {
      try { webdav.delete(dataKey) } catch (_: Exception) {}
      throw e
    } finally {
      activeOps.remove(opId, op)
    }
  }

  /**
   * Uploads an Android content:// URI using constant <1 MiB RAM.
   * If the ContentProvider cannot report an exact byte length (virtual stream),
   * streams once into cacheDir/transfer-staging/ to determine exact Content-Length
   * and guarantees deletion in finally.
   */
  fun uploadContentUri(
    context: Context,
    uri: Uri,
    allowOversize: Boolean = false,
    opId: String = "up-" + TransferCrypto.randomTransferId().take(8),
    senderLabel: String = "Android",
    onProgress: ((transferred: Long, total: Long) -> Unit)? = null,
  ): TransferItemMeta {
    val resolver = context.applicationContext.contentResolver
    var displayName: String? = null
    var queriedSize: Long = -1L
    resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
      ?.use { cursor ->
        if (cursor.moveToFirst()) {
          val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          if (nameIdx >= 0 && !cursor.isNull(nameIdx)) displayName = cursor.getString(nameIdx)
          val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
          if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) queriedSize = cursor.getLong(sizeIdx)
        }
      }
    if (queriedSize < 0L) {
      try {
        resolver.openAssetFileDescriptor(uri, "r")?.use { afd ->
          if (afd.length >= 0L) queriedSize = afd.length
        }
      } catch (_: Exception) {
        // Virtual provider without known asset length; fall through to temp staging.
      }
    }
    val resolvedName = TransferCrypto.sanitizeFileName(
      displayName ?: uri.lastPathSegment ?: "shared_file",
    )
    val mime = resolver.getType(uri) ?: TransferCrypto.guessMimeType(resolvedName)

    if (queriedSize >= 0L) {
      return uploadStream(
        displayName = resolvedName,
        plaintextSize = queriedSize,
        mime = mime,
        sourceOpener = {
          resolver.openInputStream(uri) ?: throw IOException("无法读取所选文件内容")
        },
        allowOversize = allowOversize,
        opId = opId,
        senderLabel = senderLabel,
        onProgress = onProgress,
      )
    }

    // Virtual provider with unknown length (-1): stage once to cacheDir to determine exact Content-Length.
    val stagingDir = File(context.applicationContext.cacheDir, "transfer-staging").apply { mkdirs() }
    val tempFile = File(stagingDir, "stage-${TransferCrypto.randomTransferId()}.tmp")
    try {
      val softLimit = storage.getTransferSoftLimitBytes()
      var copied = 0L
      resolver.openInputStream(uri)?.use { input ->
        FileOutputStream(tempFile).use { output ->
          val buf = ByteArray(64 * 1024)
          while (true) {
            val n = input.read(buf)
            if (n < 0) break
            output.write(buf, 0, n)
            copied += n.toLong()
            if (softLimit > 0L && copied > softLimit && !allowOversize) {
              throw TransferSoftLimitException(resolvedName, copied, softLimit)
            }
          }
          output.flush()
        }
      } ?: throw IOException("无法读取所选文件内容")

      return uploadStream(
        displayName = resolvedName,
        plaintextSize = tempFile.length(),
        mime = mime,
        sourceOpener = { FileInputStream(tempFile) },
        allowOversize = allowOversize,
        opId = opId,
        senderLabel = senderLabel,
        onProgress = onProgress,
      )
    } finally {
      tempFile.delete()
    }
  }

  fun downloadToFile(
    itemOrId: Any,
    destFile: File,
    opId: String = "dl-" + TransferCrypto.randomTransferId().take(8),
    onProgress: ((transferred: Long, total: Long) -> Unit)? = null,
  ): TransferItemMeta {
    val item = when (itemOrId) {
      is TransferItemMeta -> itemOrId
      is String -> getTransferMeta(itemOrId) ?: throw IOException("云端找不到该文件记录，可能已被删除")
      else -> throw IllegalArgumentException("Expected TransferItemMeta or transferId")
    }
    if (item.unsupportedLayout || item.layout != "single") {
      throw IOException("当前客户端暂不支持文件格式 \"${item.layout}\"，请先升级 ClipVault")
    }

    val cfg = requireConfig()
    val webdav = clientFactory(cfg)
    val vaultKey = resolveVaultKey(cfg, webdav, allowCreateIfEmpty = false)
      ?: throw IOException("云端未找到 vault.json")
    val dataKey = dataPath(cfg.prefix, item.id)
    val expectedEncrypted = TransferCrypto.encryptedStreamLength(item.size, item.chunkSize)

    destFile.parentFile?.mkdirs()
    val tempFile = File(destFile.parentFile, ".clipvault-dl-${TransferCrypto.randomTransferId().take(12)}.tmp")
    val op = ActiveTransferOp()
    activeOps[opId] = op
    var committed = false
    try {
      val found = webdav.getStream(
        key = dataKey,
        callHolder = { op.call = it },
      ) { inStream, contentLength ->
        if (contentLength != null && contentLength != expectedEncrypted) {
          throw IOException("云端加密文件长度不匹配 (expected=$expectedEncrypted, actual=$contentLength)")
        }
        FileOutputStream(tempFile).use { outStream ->
          TransferCrypto.decryptStreamTo(
            vaultKey = vaultKey,
            transferId = item.id,
            remoteDataPath = dataKey,
            expectedSize = item.size,
            expectedSha256 = item.sha256,
            expectedChunkSize = item.chunkSize,
            encryptedStream = inStream,
            output = outStream,
            isCancelled = { op.cancelled.get() },
            onProgress = { done -> onProgress?.invoke(done, item.size) },
          )
        }
      }
      if (!found) throw IOException("云端加密文件数据已不存在，可能已被其他设备删除")
      if (destFile.exists()) destFile.delete()
      if (!tempFile.renameTo(destFile)) {
        tempFile.copyTo(destFile, overwrite = true)
        tempFile.delete()
      }
      committed = true
      return item
    } finally {
      activeOps.remove(opId, op)
      if (!committed && tempFile.exists()) tempFile.delete()
    }
  }

  /**
   * Streams decrypted file to MediaStore.Downloads on Android 10+ (API 29+, zero storage permissions).
   * On API 24-28, writes verified file to cacheDir/transfer-open and signals requiresSafFallback=true
   * so ClipVaultNativeModule can launch ACTION_CREATE_DOCUMENT safely without WRITE_EXTERNAL_STORAGE.
   */
  fun downloadToDownloads(
    context: Context,
    id: String,
    opId: String = "dl-" + TransferCrypto.randomTransferId().take(8),
    onProgress: ((transferred: Long, total: Long) -> Unit)? = null,
  ): TransferDownloadResult {
    val openDir = File(context.applicationContext.cacheDir, "transfer-open/$id").apply { mkdirs() }
    val item = getTransferMeta(id) ?: throw IOException("云端找不到该文件记录，可能已被删除")
    val safeName = TransferCrypto.sanitizeFileName(item.name)
    val verifiedCacheFile = File(openDir, safeName)
    downloadToFile(item, verifiedCacheFile, opId, onProgress)

    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      return TransferDownloadResult(
        savedUriOrPath = verifiedCacheFile.absolutePath,
        fileName = safeName,
        mime = item.mime,
        sha256 = item.sha256,
        requiresSafFallback = true,
      )
    }

    val resolver = context.applicationContext.contentResolver
    val values = ContentValues().apply {
      put(MediaStore.Downloads.DISPLAY_NAME, safeName)
      put(MediaStore.Downloads.MIME_TYPE, item.mime.ifBlank { "application/octet-stream" })
      put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/ClipVault")
      put(MediaStore.Downloads.IS_PENDING, 1)
    }
    val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
      ?: throw IOException("无法写入手机 Downloads 目录")
    try {
      resolver.openOutputStream(uri)?.use { out ->
        FileInputStream(verifiedCacheFile).use { input ->
          input.copyTo(out, bufferSize = 64 * 1024)
        }
        out.flush()
      } ?: throw IOException("无法打开 Downloads 写入流")
      val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
      resolver.update(uri, done, null, null)
      return TransferDownloadResult(
        savedUriOrPath = uri.toString(),
        fileName = safeName,
        mime = item.mime,
        sha256 = item.sha256,
        requiresSafFallback = false,
      )
    } catch (e: Exception) {
      resolver.delete(uri, null, null)
      throw e
    }
  }

  fun downloadForOpen(
    context: Context,
    id: String,
    opId: String = "open-" + TransferCrypto.randomTransferId().take(8),
    onProgress: ((transferred: Long, total: Long) -> Unit)? = null,
  ): Pair<File, TransferItemMeta> {
    val item = getTransferMeta(id) ?: throw IOException("云端找不到该文件记录，可能已被删除")
    val openDir = File(context.applicationContext.cacheDir, "transfer-open/$id").apply { mkdirs() }
    val target = File(openDir, TransferCrypto.sanitizeFileName(item.name))
    downloadToFile(item, target, opId, onProgress)
    pruneOpenCache(File(context.applicationContext.cacheDir, "transfer-open"), keepId = id)
    return target to item
  }

  private fun pruneOpenCache(rootDir: File, keepId: String, maxBytes: Long = 256L * 1024L * 1024L) {
    val dirs = rootDir.listFiles()?.filter { it.isDirectory && TransferCrypto.isValidTransferId(it.name) } ?: return
    val sized = dirs.map { dir ->
      val files = dir.listFiles()?.filter { it.isFile } ?: emptyList()
      val bytes = files.sumOf { it.length() }
      val mtime = files.maxOfOrNull { it.lastModified() } ?: dir.lastModified()
      Triple(dir, bytes, mtime)
    }
    var total = sized.sumOf { it.second }
    if (total <= maxBytes) return
    for ((dir, bytes, _) in sized.sortedBy { it.third }) {
      if (total <= maxBytes) break
      if (dir.name == keepId) continue
      dir.deleteRecursively()
      total -= bytes
    }
  }

  fun deleteTransfer(id: String, cacheRoot: File? = null) {
    TransferCrypto.assertTransferId(id)
    val cfg = requireConfig()
    val webdav = clientFactory(cfg)
    // Strictly delete metadata BEFORE data so peers never observe a broken item.
    webdav.delete(metaPath(cfg.prefix, id))
    webdav.delete(dataPath(cfg.prefix, id))
    if (cacheRoot != null) {
      File(cacheRoot, "transfer-open/$id").deleteRecursively()
    }
  }
}
