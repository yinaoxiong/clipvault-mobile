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

data class TransferAsrHint(
  val title: String? = null,
  val participants: List<String>? = null,
  val speakers: Int? = null,
) {
  fun normalized(): TransferAsrHint? {
    val cleanTitle = title?.trim()?.takeIf { it.isNotEmpty() }
    if (cleanTitle != null && cleanTitle.length > 200) {
      throw IllegalArgumentException("ASR hint title exceeds 200 characters")
    }
    val cleanParticipants = participants
      ?.map { it.trim() }
      ?.filter { it.isNotEmpty() }
      ?.takeIf { it.isNotEmpty() }
    if (cleanParticipants != null) {
      if (cleanParticipants.size > 20 || cleanParticipants.any { it.length > 64 }) {
        throw IllegalArgumentException("Invalid ASR hint participants")
      }
    }
    val cleanSpeakers = speakers?.takeIf { it > 0 }
    if (cleanSpeakers != null && cleanSpeakers !in 1..16) {
      throw IllegalArgumentException("ASR hint speakers must be 1..16")
    }
    if (cleanTitle == null && cleanParticipants == null && cleanSpeakers == null) return null
    return TransferAsrHint(
      title = cleanTitle,
      participants = cleanParticipants,
      speakers = cleanSpeakers,
    )
  }

  fun toJsonObj(): JsonVal.Obj? {
    val clean = normalized() ?: return null
    val pairs = ArrayList<Pair<String, JsonVal>>()
    clean.title?.let { pairs.add("title" to CanonicalJson.str(it)) }
    clean.participants?.let { list ->
      pairs.add("participants" to CanonicalJson.arr(list.map { CanonicalJson.str(it) }))
    }
    clean.speakers?.let { pairs.add("speakers" to CanonicalJson.num(it)) }
    return CanonicalJson.obj(*pairs.toTypedArray())
  }

  fun toBridgeMap(): Map<String, Any> {
    val map = LinkedHashMap<String, Any>()
    title?.let { map["title"] = it }
    participants?.let { map["participants"] = it }
    speakers?.let { map["speakers"] = it }
    return map
  }
}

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
  val asrHint: TransferAsrHint? = null,
  val unsupportedLayout: Boolean = false,
) {
  fun toJsonObj(): JsonVal.Obj {
    val pairs = ArrayList<Pair<String, JsonVal>>(12)
    pairs.add("version" to CanonicalJson.num(version))
    pairs.add("layout" to CanonicalJson.str(layout))
    pairs.add("id" to CanonicalJson.str(id))
    pairs.add("name" to CanonicalJson.str(name))
    pairs.add("size" to CanonicalJson.num(size))
    pairs.add("mime" to CanonicalJson.str(mime))
    pairs.add("sha256" to CanonicalJson.str(sha256))
    pairs.add("chunkSize" to CanonicalJson.num(chunkSize))
    pairs.add("createdAt" to CanonicalJson.num(createdAt))
    pairs.add("senderDeviceId" to CanonicalJson.str(senderDeviceId))
    pairs.add("senderLabel" to CanonicalJson.str(senderLabel))
    asrHint?.toJsonObj()?.let { pairs.add("asrHint" to it) }
    return CanonicalJson.obj(*pairs.toTypedArray())
  }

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
    asrHint?.let { map["asrHint"] = it.toBridgeMap() }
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
 * - On salt rotation: updates cached vault key, invokes optional onVaultSaltRotated callback,
 *   and calls storage.markSaltChanged() ONLY (NEVER consumes flag so MobileSyncEngine resets SQLite)
 * - Atomic upload (data -> meta; rollback data on any error) & delete (meta -> data)
 * - Never auto-expires completed transfers; sweeps only >24h orphan .bin.enc AFTER direct
 *   meta GET confirms HTTP 404 (null) and with valid lastModified parsed via SimpleDateFormat
 *   (minSdkVersion 24 compatible, zero java.time.* usage).
 */
class NativeTransferManager(
  private val storage: SyncStateStorage,
  private val clientFactory: (StoredSyncConfig) -> WebDavClient = { cfg ->
    WebDavClient(cfg.endpoint, cfg.username, cfg.password)
  },
  private val clock: () -> Long = { System.currentTimeMillis() },
  private val orphanGraceMs: Long = ORPHAN_GRACE_MS,
  private val orphanSweepIntervalMs: Long = ORPHAN_SWEEP_INTERVAL_MS,
  private val onVaultSaltRotated: (() -> Unit)? = null,
) {
  companion object {
    const val DEFAULT_NAMESPACE = "transfers"
    const val ASR_INBOX_NAMESPACE = "inbox/asr"
    const val ORPHAN_GRACE_MS = 24L * 60L * 60L * 1000L
    const val ORPHAN_SWEEP_INTERVAL_MS = 10L * 60L * 1000L
    private val SHA256_REGEX = Regex("^[0-9a-f]{64}$")

    private val activeOps = ConcurrentHashMap<String, ActiveTransferOp>()
    private val lastSweepByScope = ConcurrentHashMap<String, Long>()

    fun normalizeNamespace(raw: String?): String {
      val trimmed = (raw ?: DEFAULT_NAMESPACE).trim().trim('/')
      return when (trimmed) {
        "", DEFAULT_NAMESPACE -> DEFAULT_NAMESPACE
        ASR_INBOX_NAMESPACE -> ASR_INBOX_NAMESPACE
        else -> throw IllegalArgumentException("Unsupported transfer namespace: $raw")
      }
    }

    fun parseAsrHintJson(rawJson: String?): TransferAsrHint? {
      val trimmed = rawJson?.trim() ?: return null
      if (trimmed.isEmpty()) return null
      val obj = CanonicalJson.parseObject(trimmed)
      val title = obj.str("title")
      val participants = obj.arr("participants")?.items?.map {
        (it as? JsonVal.Str)?.value ?: throw IllegalArgumentException("Invalid ASR hint participants item")
      }
      val speakers = obj.long("speakers")?.toInt()
      return TransferAsrHint(title = title, participants = participants, speakers = speakers).normalized()
    }

    fun cancel(opId: String? = null) {
      if (!opId.isNullOrBlank()) {
        activeOps[opId]?.cancel()
      } else {
        for (op in activeOps.values) op.cancel()
      }
    }

    fun isCancelled(opId: String): Boolean = activeOps[opId]?.cancelled?.get() == true

    fun clearSweepCacheForTest() {
      lastSweepByScope.clear()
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

    fun attachCall(c: Call) {
      call = c
      if (cancelled.get()) {
        c.cancel()
      }
    }

    fun cancel() {
      cancelled.set(true)
      call?.cancel()
    }
  }

  private data class ResolvedVaultKey(
    val key: ByteArray,
    val saltChanged: Boolean,
  )

  private inline fun <T> withRegisteredOp(opId: String, block: (ActiveTransferOp) -> T): T {
    val existing = activeOps[opId]
    if (existing != null) {
      return block(existing)
    }
    val created = ActiveTransferOp()
    val raced = activeOps.putIfAbsent(opId, created)
    val handle = raced ?: created
    val owned = raced == null
    try {
      return block(handle)
    } finally {
      if (owned) activeOps.remove(opId, created)
    }
  }

  private fun checkCancelled(op: ActiveTransferOp, label: String = "已取消传输") {
    if (op.cancelled.get()) throw IOException(label)
  }

  private fun requireConfig(): StoredSyncConfig {
    return storage.getSyncConfig()
      ?: throw IllegalStateException("请先在「同步设置」中配置 WebDAV 服务器和同步口令")
  }

  private fun metaPath(prefix: String, id: String, namespace: String = DEFAULT_NAMESPACE): String {
    TransferCrypto.assertTransferId(id)
    val ns = normalizeNamespace(namespace)
    return ClipVaultCrypto.joinRemotePath(prefix, "$ns/items/$id.meta.enc")
  }

  private fun dataPath(prefix: String, id: String, namespace: String = DEFAULT_NAMESPACE): String {
    TransferCrypto.assertTransferId(id)
    val ns = normalizeNamespace(namespace)
    return ClipVaultCrypto.joinRemotePath(prefix, "$ns/data/$id.bin.enc")
  }

  private fun resolveVaultKey(
    cfg: StoredSyncConfig,
    webdav: WebDavClient,
    allowCreateIfEmpty: Boolean,
  ): ResolvedVaultKey? {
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
        return ResolvedVaultKey(key = cached.key, saltChanged = false)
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
        // Mark for MobileSyncEngine without consuming the flag, and notify transfer UI to reload.
        storage.markSaltChanged()
        onVaultSaltRotated?.invoke()
      }
      return ResolvedVaultKey(key = opened.key, saltChanged = saltChanged)
    }

    if (!allowCreateIfEmpty) return null

    // Only initialize vault.json on a genuinely empty remote prefix (check all 6 directories).
    for (dir in listOf("manifests/", "snapshots/", "events/", "transfers/", "inbox/", "blobs/")) {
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
    val created = webdav.putIfAbsent(vaultPath, headerJson.toByteArray(Charsets.UTF_8))
    if (created) {
      storage.saveCachedVaultKey(
        CachedVaultKey(scopeId = scopeId, saltBase64 = saltB64, verifierBase64 = verifierB64, key = key),
      )
      return ResolvedVaultKey(key = key, saltChanged = false)
    }
    val racedBytes = webdav.get(vaultPath)
      ?: throw IOException("初始化云端 vault.json 失败，请稍后重试")
    val opened = ClipVaultCrypto.openVault(cfg.passphrase, racedBytes.toString(Charsets.UTF_8))
    storage.saveCachedVaultKey(
      CachedVaultKey(
        scopeId = scopeId,
        saltBase64 = opened.saltBase64,
        verifierBase64 = opened.verifierBase64,
        key = opened.key,
      ),
    )
    return ResolvedVaultKey(key = opened.key, saltChanged = false)
  }

  private fun parseMetaJson(jsonUtf8: String, expectedId: String): TransferItemMeta {
    val obj = CanonicalJson.parseObject(jsonUtf8)
    val version = obj.long("version")?.toInt() ?: -1
    val layout = obj.str("layout")?.trim() ?: ""
    val id = obj.str("id") ?: ""
    val rawName = obj.str("name") ?: ""
    val size = obj.long("size") ?: -1L
    val mime = obj.str("mime") ?: "application/octet-stream"
    val sha256 = obj.str("sha256") ?: ""
    val chunkSize = obj.long("chunkSize")?.toInt() ?: TransferCrypto.DEFAULT_CHUNK_SIZE
    val createdAt = obj.long("createdAt") ?: -1L
    val senderDeviceId = obj.str("senderDeviceId")?.trim() ?: ""
    val senderLabel = obj.str("senderLabel")?.ifBlank { senderDeviceId } ?: senderDeviceId

    if (
      version != 1 ||
      layout.isEmpty() ||
      id != expectedId ||
      !TransferCrypto.isValidTransferId(id) ||
      rawName.isBlank() ||
      rawName.toByteArray(Charsets.UTF_8).size > 255 ||
      size < 0L ||
      mime.length > 128 ||
      !SHA256_REGEX.matches(sha256) ||
      createdAt < 0L ||
      senderDeviceId.isEmpty() ||
      senderDeviceId.length > 128 ||
      senderLabel.length > 128
    ) {
      throw IllegalArgumentException("Invalid encrypted transfer metadata")
    }
    if (layout == "single") {
      TransferCrypto.assertChunkSize(chunkSize)
    } else if (chunkSize <= 0) {
      throw IllegalArgumentException("Invalid transfer chunkSize")
    }

    val hintRaw = obj.obj("asrHint")
    val asrHint = if (hintRaw != null) {
      val hintTitle = hintRaw.str("title")
      val hintParticipants = hintRaw.arr("participants")?.items?.map {
        (it as? JsonVal.Str)?.value ?: throw IllegalArgumentException("Invalid asrHint participant")
      }
      val hintSpeakers = hintRaw.long("speakers")?.toInt()
      TransferAsrHint(
        title = hintTitle,
        participants = hintParticipants,
        speakers = hintSpeakers,
      ).normalized()
    } else {
      null
    }

    return TransferItemMeta(
      id = id,
      version = 1,
      layout = layout,
      name = TransferCrypto.sanitizeFileName(rawName),
      size = size,
      mime = mime.ifBlank { "application/octet-stream" },
      sha256 = sha256,
      chunkSize = chunkSize,
      createdAt = createdAt,
      senderDeviceId = senderDeviceId,
      senderLabel = senderLabel,
      asrHint = asrHint,
      unsupportedLayout = layout != "single",
    )
  }

  fun listTransfers(forceSweep: Boolean = false, namespace: String = DEFAULT_NAMESPACE): List<TransferItemMeta> {
    val ns = normalizeNamespace(namespace)
    val cfg = requireConfig()
    val webdav = clientFactory(cfg)
    val resolvedVault = resolveVaultKey(cfg, webdav, allowCreateIfEmpty = false) ?: return emptyList()
    val metaKey = TransferCrypto.deriveTransferMetaKey(resolvedVault.key)
    val itemsPrefix = ClipVaultCrypto.joinRemotePath(cfg.prefix, "$ns/items/")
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
    val scopeId = "${cfg.keyScopeId()}|$ns"
    val prevSweep = lastSweepByScope[scopeId] ?: 0L
    if (forceSweep || nowMs - prevSweep >= orphanSweepIntervalMs) {
      lastSweepByScope[scopeId] = nowMs
      try {
        sweepOrphanDataObjects(cfg.prefix, webdav, knownIds, nowMs, ns)
      } catch (_: Exception) {
        // Best-effort sweep only.
      }
    }
    return items
  }

  private fun sweepOrphanDataObjects(
    prefix: String,
    webdav: WebDavClient,
    knownIds: Set<String>,
    nowMs: Long,
    namespace: String = DEFAULT_NAMESPACE,
  ): Int {
    val ns = normalizeNamespace(namespace)
    val dataPrefix = ClipVaultCrypto.joinRemotePath(prefix, "$ns/data/")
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
        // Direct meta confirmation before deleting data: only delete on explicit HTTP 404 (null).
        // If WebDAV PROPFIND skipped the entry due to a partial 207 propstat error (503/etc.),
        // direct GET either returns bytes (exists) or throws (transient error) -> NEVER delete.
        val existingMeta = webdav.get(metaPath(prefix, id, ns))
        if (existingMeta != null) continue
        webdav.delete(obj.key)
        swept++
      } catch (_: Exception) {
        // Any non-404 error (5xx, 401/403, timeout, network) skips deletion safely.
      }
    }
    return swept
  }

  fun getTransferMeta(id: String, namespace: String = DEFAULT_NAMESPACE): TransferItemMeta? {
    TransferCrypto.assertTransferId(id)
    val ns = normalizeNamespace(namespace)
    val cfg = requireConfig()
    val webdav = clientFactory(cfg)
    val resolvedVault = resolveVaultKey(cfg, webdav, allowCreateIfEmpty = false) ?: return null
    val metaKey = TransferCrypto.deriveTransferMetaKey(resolvedVault.key)
    val path = metaPath(cfg.prefix, id, ns)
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
    namespace: String = DEFAULT_NAMESPACE,
    asrHint: TransferAsrHint? = null,
    onProgress: ((fileName: String, transferred: Long, total: Long) -> Unit)? = null,
  ): TransferItemMeta {
    require(plaintextSize >= 0L) { "文件大小无效" }
    val ns = normalizeNamespace(namespace)
    val normalizedHint = asrHint?.normalized()
    val safeName = TransferCrypto.sanitizeFileName(displayName)
    val softLimit = storage.getTransferSoftLimitBytes()
    if (softLimit > 0L && plaintextSize > softLimit && !allowOversize) {
      throw TransferSoftLimitException(safeName, plaintextSize, softLimit)
    }

    TransferCrypto.assertTransferId(transferId)
    TransferCrypto.assertChunkSize(chunkSize)

    return withRegisteredOp(opId) { op ->
      checkCancelled(op, "已取消上传")
      val cfg = requireConfig()
      val webdav = clientFactory(cfg)
      val dataKey = dataPath(cfg.prefix, transferId, ns)
      val metaKeyPath = metaPath(cfg.prefix, transferId, ns)
      val expectedEncrypted = TransferCrypto.encryptedStreamLength(plaintextSize, chunkSize)

      var dataPutStarted = false
      var metaPublished = false
      try {
        val resolvedVault = resolveVaultKey(cfg, webdav, allowCreateIfEmpty = true)
          ?: throw IOException("无法解析云端加密密钥")
        checkCancelled(op, "已取消上传")
        val metaKey = TransferCrypto.deriveTransferMetaKey(resolvedVault.key)

        val verifiedDirs = HashSet<String>()
        webdav.ensureDir(ClipVaultCrypto.joinRemotePath(cfg.prefix, "$ns/data"), verifiedDirs)
        checkCancelled(op, "已取消上传")
        webdav.ensureDir(ClipVaultCrypto.joinRemotePath(cfg.prefix, "$ns/items"), verifiedDirs)
        checkCancelled(op, "已取消上传")

        onProgress?.invoke(safeName, 0L, plaintextSize)
        dataPutStarted = true
        var encResult: Cvf1EncryptResult? = null
        webdav.putStream(
          key = dataKey,
          contentLength = expectedEncrypted,
          callHolder = { op.attachCall(it) },
        ) { outStream ->
          sourceOpener().use { inStream ->
            encResult = TransferCrypto.encryptStreamTo(
              vaultKey = resolvedVault.key,
              transferId = transferId,
              remoteDataPath = dataKey,
              plaintextSize = plaintextSize,
              source = inStream,
              output = outStream,
              chunkSize = chunkSize,
              fileSalt = fileSalt,
              isCancelled = { op.cancelled.get() },
              onProgress = { done -> onProgress?.invoke(safeName, done, plaintextSize) },
            )
          }
        }
        val finalEnc = encResult ?: throw IOException("流式加密未完成")
        checkCancelled(op, "已取消上传")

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
          asrHint = normalizedHint,
        )
        val metaPlain = CanonicalJson.encodeUtf8(meta.toJsonObj())
        if (metaPlain.size > TransferCrypto.META_MAX_BYTES) {
          throw IOException("文件元数据过大")
        }
        val metaEnc = ClipVaultCrypto.encrypt(metaKey, metaPlain, ClipVaultCrypto.REMOTE_AAD_PREFIX + metaKeyPath)
        checkCancelled(op, "已取消上传")
        webdav.put(metaKeyPath, metaEnc)
        metaPublished = true
        meta
      } catch (e: Exception) {
        if (dataPutStarted && !metaPublished) {
          try { webdav.delete(dataKey) } catch (_: Exception) {}
        }
        throw e
      }
    }
  }

  /**
   * Uploads an Android content:// URI using constant <1 MiB RAM.
   * Registers opId from the start so unknown-size staging copies and metadata checks
   * are immediately cancellable.
   */
  fun uploadContentUri(
    context: Context,
    uri: Uri,
    allowOversize: Boolean = false,
    opId: String = "up-" + TransferCrypto.randomTransferId().take(8),
    senderLabel: String = "Android",
    namespace: String = DEFAULT_NAMESPACE,
    asrHint: TransferAsrHint? = null,
    onProgress: ((fileName: String, transferred: Long, total: Long) -> Unit)? = null,
  ): TransferItemMeta {
    val ns = normalizeNamespace(namespace)
    return withRegisteredOp(opId) { op ->
      checkCancelled(op, "已取消上传")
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
      checkCancelled(op, "已取消上传")

      if (queriedSize >= 0L) {
        return@withRegisteredOp uploadStream(
          displayName = resolvedName,
          plaintextSize = queriedSize,
          mime = mime,
          sourceOpener = {
            resolver.openInputStream(uri) ?: throw IOException("无法读取所选文件内容")
          },
          allowOversize = allowOversize,
          opId = opId,
          senderLabel = senderLabel,
          namespace = ns,
          asrHint = asrHint,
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
              checkCancelled(op, "已取消上传")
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

        checkCancelled(op, "已取消上传")
        uploadStream(
          displayName = resolvedName,
          plaintextSize = tempFile.length(),
          mime = mime,
          sourceOpener = { FileInputStream(tempFile) },
          allowOversize = allowOversize,
          opId = opId,
          senderLabel = senderLabel,
          namespace = ns,
          asrHint = asrHint,
          onProgress = onProgress,
        )
      } finally {
        tempFile.delete()
      }
    }
  }

  fun downloadToFile(
    itemOrId: Any,
    destFile: File,
    opId: String = "dl-" + TransferCrypto.randomTransferId().take(8),
    namespace: String = DEFAULT_NAMESPACE,
    onProgress: ((fileName: String, transferred: Long, total: Long) -> Unit)? = null,
  ): TransferItemMeta {
    val ns = normalizeNamespace(namespace)
    return withRegisteredOp(opId) { op ->
      checkCancelled(op, "已取消下载")
      val item = when (itemOrId) {
        is TransferItemMeta -> itemOrId
        is String -> getTransferMeta(itemOrId, ns) ?: throw IOException("云端找不到该文件记录，可能已被删除")
        else -> throw IllegalArgumentException("Expected TransferItemMeta or transferId")
      }
      checkCancelled(op, "已取消下载")
      if (item.unsupportedLayout || item.layout != "single") {
        throw IOException("当前客户端暂不支持文件格式 \"${item.layout}\"，请先升级 ClipVault")
      }

      val cfg = requireConfig()
      val webdav = clientFactory(cfg)
      val resolvedVault = resolveVaultKey(cfg, webdav, allowCreateIfEmpty = false)
        ?: throw IOException("云端未找到 vault.json")
      checkCancelled(op, "已取消下载")
      val dataKey = dataPath(cfg.prefix, item.id, ns)
      val expectedEncrypted = TransferCrypto.encryptedStreamLength(item.size, item.chunkSize)

      destFile.parentFile?.mkdirs()
      val tempFile = File(destFile.parentFile, ".clipvault-dl-${TransferCrypto.randomTransferId().take(12)}.tmp")
      var committed = false
      try {
        onProgress?.invoke(item.name, 0L, item.size)
        val found = webdav.getStream(
          key = dataKey,
          callHolder = { op.attachCall(it) },
        ) { inStream, contentLength ->
          if (contentLength != null && contentLength != expectedEncrypted) {
            throw IOException("云端加密文件长度不匹配 (expected=$expectedEncrypted, actual=$contentLength)")
          }
          FileOutputStream(tempFile).use { outStream ->
            TransferCrypto.decryptStreamTo(
              vaultKey = resolvedVault.key,
              transferId = item.id,
              remoteDataPath = dataKey,
              expectedSize = item.size,
              expectedSha256 = item.sha256,
              expectedChunkSize = item.chunkSize,
              encryptedStream = inStream,
              output = outStream,
              isCancelled = { op.cancelled.get() },
              onProgress = { done -> onProgress?.invoke(item.name, done, item.size) },
            )
          }
        }
        if (!found) throw IOException("云端加密文件数据已不存在，可能已被其他设备删除")
        checkCancelled(op, "已取消下载")
        if (destFile.exists()) destFile.delete()
        if (!tempFile.renameTo(destFile)) {
          tempFile.copyTo(destFile, overwrite = true)
          tempFile.delete()
        }
        committed = true
        item
      } finally {
        if (!committed && tempFile.exists()) tempFile.delete()
      }
    }
  }

  /**
   * Streams decrypted file to MediaStore.Downloads on Android 10+ (API 29+, zero storage permissions)
   * using a temporary staging file that is always cleaned up after copy.
   * On API 24-28, writes verified file to cacheDir/transfer-staging and signals requiresSafFallback=true
   * so ClipVaultNativeModule launches ACTION_CREATE_DOCUMENT and deletes the temp file in finally.
   */
  fun downloadToDownloads(
    context: Context,
    id: String,
    opId: String = "dl-" + TransferCrypto.randomTransferId().take(8),
    namespace: String = DEFAULT_NAMESPACE,
    onProgress: ((fileName: String, transferred: Long, total: Long) -> Unit)? = null,
  ): TransferDownloadResult {
    val ns = normalizeNamespace(namespace)
    return withRegisteredOp(opId) { op ->
      checkCancelled(op, "已取消下载")
      val stagingDir = File(context.applicationContext.cacheDir, "transfer-staging").apply { mkdirs() }
      val item = getTransferMeta(id, ns) ?: throw IOException("云端找不到该文件记录，可能已被删除")
      checkCancelled(op, "已取消下载")
      val safeName = TransferCrypto.sanitizeFileName(item.name)
      val stagedFile = File(stagingDir, "save-${TransferCrypto.randomTransferId().take(12)}.tmp")
      var handedOffToSaf = false
      try {
        downloadToFile(item, stagedFile, opId, ns, onProgress)
        checkCancelled(op, "已取消下载")

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
          handedOffToSaf = true
          return@withRegisteredOp TransferDownloadResult(
            savedUriOrPath = stagedFile.absolutePath,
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
            FileInputStream(stagedFile).use { input ->
              val buf = ByteArray(64 * 1024)
              while (true) {
                checkCancelled(op, "已取消下载")
                val n = input.read(buf)
                if (n < 0) break
                out.write(buf, 0, n)
              }
            }
            out.flush()
          } ?: throw IOException("无法打开 Downloads 写入流")
          val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
          resolver.update(uri, done, null, null)
          TransferDownloadResult(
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
      } finally {
        if (!handedOffToSaf && stagedFile.exists()) {
          stagedFile.delete()
        }
      }
    }
  }

  fun downloadForOpen(
    context: Context,
    id: String,
    opId: String = "open-" + TransferCrypto.randomTransferId().take(8),
    namespace: String = DEFAULT_NAMESPACE,
    onProgress: ((fileName: String, transferred: Long, total: Long) -> Unit)? = null,
  ): Pair<File, TransferItemMeta> {
    val ns = normalizeNamespace(namespace)
    return withRegisteredOp(opId) { op ->
      checkCancelled(op, "已取消下载")
      val item = getTransferMeta(id, ns) ?: throw IOException("云端找不到该文件记录，可能已被删除")
      checkCancelled(op, "已取消下载")
      val openDir = File(context.applicationContext.cacheDir, "transfer-open/$id").apply { mkdirs() }
      val target = File(openDir, TransferCrypto.sanitizeFileName(item.name))
      downloadToFile(item, target, opId, ns, onProgress)
      checkCancelled(op, "已取消下载")
      pruneOpenCache(File(context.applicationContext.cacheDir, "transfer-open"), keepId = id)
      target to item
    }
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

  fun deleteTransfer(id: String, cacheRoot: File? = null, namespace: String = DEFAULT_NAMESPACE) {
    TransferCrypto.assertTransferId(id)
    val ns = normalizeNamespace(namespace)
    val cfg = requireConfig()
    val webdav = clientFactory(cfg)
    // Strictly delete metadata BEFORE data so peers never observe a broken item.
    webdav.delete(metaPath(cfg.prefix, id, ns))
    webdav.delete(dataPath(cfg.prefix, id, ns))
    if (cacheRoot != null) {
      File(cacheRoot, "transfer-open/$id").deleteRecursively()
    }
  }
}
