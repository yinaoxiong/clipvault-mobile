package com.yinaoxiong.clipvault.nativebridge

import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

data class SendOutcome(
  val id: String,
  val contentHash: String,
  val kind: String,
  val preview: String,
  val updatedAt: Long,
  val shardPath: String,
  val manifestPath: String,
  val blobPath: String?,
  val saltChanged: Boolean,
)

/**
 * Single serialized Manifest v2 outbound sender shared by:
 * 1) In-app "发剪贴板" button
 * 2) Android Share Sheet (ShareReceiverActivity)
 * 3) Android Quick Settings Tile (QuickSendClipboardActivity)
 *
 * Guarantees:
 * - Mutual exclusion via ReentrantLock (no seq collision, config switch race, or concurrent manifest overwrite)
 * - Fresh random 64-hex item ID + separate contentHash so re-sending content NEVER overwrites
 *   desktop favorite/pinned/tags/remark/createdAt while keeping blob dedup via contentHash
 * - Always fetches remote vault.json before any PUT and verifies salt+verifier match cached key
 *   (fast path skips scrypt when unchanged; salt rotation re-derives key & marks cursor reset)
 * - Scopes pendingShards by (endpoint|prefix|username|deviceId|saltBase64) and validates shard prefix
 * - Blob uploaded BEFORE event shard; event shard uploaded BEFORE own Manifest v2 update
 * - Own Manifest v2 read-merge-write creates a fresh manifest ONLY on explicit HTTP 404
 * - Never uploads sensitive items
 */
class NativeSender(
  private val storage: SyncStateStorage,
  private val clientFactory: (StoredSyncConfig) -> WebDavClient = { cfg ->
    WebDavClient(cfg.endpoint, cfg.username, cfg.password)
  },
  private val clock: () -> Long = { System.currentTimeMillis() },
  private val heicTranscoder: ((ByteArray) -> ImageValidator.ValidatedImage?)? = null,
) {
  companion object {
    internal val sendLock = ReentrantLock(true)
    const val INLINE_TEXT_MAX_BYTES = 4096
  }

  private data class ResolvedVaultKey(
    val key: ByteArray,
    val saltBase64: String,
    val saltChanged: Boolean,
  )

  private fun allocateFreshItemId(contentHash: String): String {
    var candidate = ClipVaultCrypto.randomHex32()
    while (candidate == contentHash) {
      candidate = ClipVaultCrypto.randomHex32()
    }
    return candidate
  }

  fun sendText(text: String, sourceApp: String = "Android"): SendOutcome {
    if (text.isEmpty()) throw IllegalArgumentException("剪贴板文本为空")
    val contentObj = CanonicalJson.obj(
      "kind" to CanonicalJson.str("text"),
      "text" to CanonicalJson.str(text),
    )
    val plainJsonUtf8 = CanonicalJson.encodeUtf8(contentObj)
    val contentHash = ClipVaultCrypto.sha256Hex(plainJsonUtf8)
    val id = allocateFreshItemId(contentHash)
    val textBytes = text.toByteArray(Charsets.UTF_8).size
    val isInline = textBytes <= INLINE_TEXT_MAX_BYTES && plainJsonUtf8.size <= INLINE_TEXT_MAX_BYTES
    val preview = if (text.length > 320) text.substring(0, 320) else text
    val payloadObj = if (isInline) {
      CanonicalJson.obj(
        "type" to CanonicalJson.str("inline"),
        "content" to contentObj,
      )
    } else {
      CanonicalJson.obj(
        "type" to CanonicalJson.str("blob"),
        "hash" to CanonicalJson.str(contentHash),
        "encrypted" to CanonicalJson.bool(false),
      )
    }
    return sendPrepared(
      id = id,
      contentHash = contentHash,
      kind = "text",
      preview = preview,
      byteSize = textBytes.toLong(),
      payloadObj = payloadObj,
      blobPlainJson = if (isInline) null else plainJsonUtf8,
      sourceApp = sourceApp,
    )
  }

  fun sendImageBytes(rawBytes: ByteArray, sourceApp: String = "Android"): SendOutcome {
    val validated = ImageValidator.validateOrTranscode(rawBytes, heicTranscoder)
    return sendValidatedImage(validated, sourceApp)
  }

  fun sendImageDataUrl(dataUrl: String, sourceApp: String = "Android"): SendOutcome {
    val validated = ImageValidator.parseAndValidateDataUrl(dataUrl, heicTranscoder)
    return sendValidatedImage(validated, sourceApp)
  }

  private fun sendValidatedImage(validated: ImageValidator.ValidatedImage, sourceApp: String): SendOutcome {
    val dataUrl = validated.toDataUrl()
    val contentObj = CanonicalJson.obj(
      "kind" to CanonicalJson.str("image"),
      "dataUrl" to CanonicalJson.str(dataUrl),
    )
    val plainJsonUtf8 = CanonicalJson.encodeUtf8(contentObj)
    val contentHash = ClipVaultCrypto.sha256Hex(plainJsonUtf8)
    val id = allocateFreshItemId(contentHash)
    val payloadObj = CanonicalJson.obj(
      "type" to CanonicalJson.str("blob"),
      "hash" to CanonicalJson.str(contentHash),
      "encrypted" to CanonicalJson.bool(false),
    )
    return sendPrepared(
      id = id,
      contentHash = contentHash,
      kind = "image",
      preview = "Image",
      byteSize = validated.bytes.size.toLong(),
      payloadObj = payloadObj,
      blobPlainJson = plainJsonUtf8,
      sourceApp = sourceApp,
    )
  }

  private fun resolveVaultKey(
    cfg: StoredSyncConfig,
    webdav: WebDavClient,
    forceRefresh: Boolean,
  ): ResolvedVaultKey {
    val scopeId = cfg.keyScopeId()
    val vaultPath = ClipVaultCrypto.joinRemotePath(cfg.prefix, "vault.json")
    val headerBytes = webdav.get(vaultPath)
      ?: throw IllegalStateException("云端未找到 vault.json，请先在桌面端启用同步或检查前缀目录")
    val vaultJsonText = headerBytes.toString(Charsets.UTF_8)
    val remoteMeta = ClipVaultCrypto.parseVaultHeaderMeta(vaultJsonText)

    val prevCached = storage.getCachedVaultKey()
    if (!forceRefresh &&
      prevCached != null &&
      prevCached.scopeId == scopeId &&
      prevCached.saltBase64 == remoteMeta.saltBase64 &&
      prevCached.verifierBase64 == remoteMeta.verifierBase64
    ) {
      return ResolvedVaultKey(key = prevCached.key, saltBase64 = prevCached.saltBase64, saltChanged = false)
    }

    val opened = ClipVaultCrypto.openVault(cfg.passphrase, vaultJsonText)
    val saltChanged = prevCached != null && (
      prevCached.saltBase64 != opened.saltBase64 ||
        (prevCached.verifierBase64.isNotEmpty() && prevCached.verifierBase64 != opened.verifierBase64)
      )
    if (saltChanged) {
      storage.markSaltChanged()
    }
    storage.saveCachedVaultKey(
      CachedVaultKey(
        scopeId = scopeId,
        saltBase64 = opened.saltBase64,
        verifierBase64 = opened.verifierBase64,
        key = opened.key,
      ),
    )
    return ResolvedVaultKey(key = opened.key, saltBase64 = opened.saltBase64, saltChanged = saltChanged)
  }

  private fun sendPrepared(
    id: String,
    contentHash: String,
    kind: String,
    preview: String,
    byteSize: Long,
    payloadObj: JsonVal.Obj,
    blobPlainJson: ByteArray?,
    sourceApp: String,
  ): SendOutcome = sendLock.withLock {
    val cfg = storage.getSyncConfig()
      ?: throw IllegalStateException("请先在 ClipVault「同步设置」中配置 WebDAV 与加密口令")
    val webdav = clientFactory(cfg)
    val prefix = ClipVaultCrypto.normalizePrefix(cfg.prefix)
    val deviceId = storage.getDeviceId()
    val verifiedDirs = HashSet<String>()

    var resolved = resolveVaultKey(cfg, webdav, forceRefresh = false)
    var key = resolved.key
    var saltBase64 = resolved.saltBase64
    var saltChanged = resolved.saltChanged

    // Pre-read own manifest before uploading shard so we fail fast on 5xx / corrupt manifest,
    // and self-heal once if remote vault.json rotated between GET vault.json and GET manifest.
    val ownManifestPath = ClipVaultCrypto.joinRemotePath(prefix, "manifests/$deviceId.enc")
    var existingManifestObj: JsonVal.Obj?
    try {
      existingManifestObj = fetchExistingOwnManifest(webdav, ownManifestPath, key, deviceId)
    } catch (_: ManifestAuthException) {
      val refreshed = resolveVaultKey(cfg, webdav, forceRefresh = true)
      key = refreshed.key
      saltBase64 = refreshed.saltBase64
      saltChanged = saltChanged || refreshed.saltChanged
      existingManifestObj = fetchExistingOwnManifest(webdav, ownManifestPath, key, deviceId)
    }

    val pendingScope = "${cfg.targetScopeId()}|$deviceId|$saltBase64"
    val seq = storage.nextSeq()
    val at = maxOf(clock(), storage.getLastUpload() + 1L)

    // 1. Upload blob first (if image or > 4 KiB text) keyed by contentHash + cache plain JSON locally
    var uploadedBlobPath: String? = null
    if (blobPlainJson != null) {
      val blobPath = ClipVaultCrypto.blobRemotePath(prefix, key, contentHash)
      val blobDir = blobPath.substringBeforeLast('/')
      webdav.ensureDir(blobDir, verifiedDirs)
      webdav.putIfAbsent(blobPath, ClipVaultCrypto.encodeRemoteBlob(blobPath, key, blobPlainJson))
      storage.writeLocalBlob(contentHash, blobPlainJson)
      uploadedBlobPath = blobPath
    }

    // 2. Build desktop-compatible StorageEvent (upsert) with fresh random ID + separate contentHash
    val revisionObj = CanonicalJson.obj(
      "at" to CanonicalJson.num(at),
      "deviceId" to CanonicalJson.str(deviceId),
      "seq" to CanonicalJson.num(seq),
    )
    val itemObj = CanonicalJson.obj(
      "id" to CanonicalJson.str(id),
      "kind" to CanonicalJson.str(kind),
      "revision" to revisionObj,
      "payload" to payloadObj,
      "createdAt" to CanonicalJson.num(at),
      "updatedAt" to CanonicalJson.num(at),
      "byteSize" to CanonicalJson.num(byteSize),
      "pinned" to CanonicalJson.bool(false),
      "favorite" to CanonicalJson.bool(false),
      "preview" to CanonicalJson.str(preview),
      "tags" to CanonicalJson.arr(emptyList()),
      "sensitive" to CanonicalJson.bool(false),
      "sourceApp" to CanonicalJson.str(sourceApp),
      "contentHash" to CanonicalJson.str(contentHash),
    )
    val upsertEvent = CanonicalJson.obj(
      "type" to CanonicalJson.str("upsert"),
      "item" to itemObj,
    )
    val shardJsonUtf8 = CanonicalJson.encodeUtf8(CanonicalJson.arr(listOf(upsertEvent)))
    if (shardJsonUtf8.size > ClipVaultCrypto.EVENT_LIMIT_BYTES) {
      throw IllegalArgumentException("事件分片超过 4 MiB 上限")
    }

    val eventsDir = ClipVaultCrypto.joinRemotePath(prefix, "events/$deviceId")
    val shardPrefix = "$eventsDir/"
    val shardPath = "$shardPrefix$at-$seq.enc"
    webdav.ensureDir(eventsDir, verifiedDirs)
    webdav.put(shardPath, ClipVaultCrypto.encodeRemoteJson(shardPath, key, shardJsonUtf8))
    storage.setLastUpload(at)
    storage.addPendingShard(pendingScope, shardPath)

    // 3. Merge into remote own Manifest v2 and publish (preserving any existing snapshot/coveredShards/activeShards)
    val mergedActive = LinkedHashSet<String>()
    existingManifestObj?.arr("activeShards")?.items?.forEach { entry ->
      val p = (entry as? JsonVal.Str)?.value
      if (!p.isNullOrEmpty() && p.startsWith(shardPrefix)) mergedActive.add(p)
    }
    for (pending in storage.getPendingShards(pendingScope)) {
      if (pending.startsWith(shardPrefix)) mergedActive.add(pending)
    }
    mergedActive.add(shardPath)

    val prevUpdatedAt = existingManifestObj?.long("updatedAt") ?: 0L
    val manifestUpdatedAt = maxOf(at, prevUpdatedAt + 1L)
    val nextManifestMap = LinkedHashMap<String, JsonVal>()
    nextManifestMap["version"] = CanonicalJson.num(2)
    nextManifestMap["deviceId"] = CanonicalJson.str(deviceId)
    existingManifestObj?.get("snapshot")?.let { nextManifestMap["snapshot"] = it }
    nextManifestMap["activeShards"] = CanonicalJson.arr(mergedActive.map { CanonicalJson.str(it) })
    existingManifestObj?.get("coveredShards")?.let { nextManifestMap["coveredShards"] = it }
    existingManifestObj?.get("retiredSnapshots")?.let { nextManifestMap["retiredSnapshots"] = it }
    existingManifestObj?.get("gcCoveredThroughSeq")?.let { nextManifestMap["gcCoveredThroughSeq"] = it }
    nextManifestMap["updatedAt"] = CanonicalJson.num(manifestUpdatedAt)

    val manifestsDir = ClipVaultCrypto.joinRemotePath(prefix, "manifests")
    webdav.ensureDir(manifestsDir, verifiedDirs)
    webdav.put(
      ownManifestPath,
      ClipVaultCrypto.encodeRemoteJson(ownManifestPath, key, CanonicalJson.encodeUtf8(JsonVal.Obj(nextManifestMap))),
    )
    storage.clearPendingShards(pendingScope, mergedActive)

    // 4. Record lightweight metadata in local outbox so RN SQLite history reflects it immediately
    storage.appendOutbox(CanonicalJson.encode(itemObj))

    SendOutcome(
      id = id,
      contentHash = contentHash,
      kind = kind,
      preview = preview,
      updatedAt = at,
      shardPath = shardPath,
      manifestPath = ownManifestPath,
      blobPath = uploadedBlobPath,
      saltChanged = saltChanged,
    )
  }

  private class ManifestAuthException(cause: Throwable) : RuntimeException(cause)

  private fun fetchExistingOwnManifest(
    webdav: WebDavClient,
    ownManifestPath: String,
    key: ByteArray,
    deviceId: String,
  ): JsonVal.Obj? {
    // webdav.get returns null ONLY on explicit HTTP 404; any 5xx / timeout / 401 throws WebDavHttpException / IOException.
    val raw = webdav.get(ownManifestPath) ?: return null
    val decoded = try {
      ClipVaultCrypto.decodeRemoteJson(ownManifestPath, key, raw, ClipVaultCrypto.MANIFEST_LIMIT_BYTES)
    } catch (e: javax.crypto.AEADBadTagException) {
      throw ManifestAuthException(e)
    }
    val obj = CanonicalJson.parseObject(decoded)
    val ver = obj.long("version")
    val dev = obj.str("deviceId")
    val shards = obj.arr("activeShards")
    if (ver != 2L || dev != deviceId || shards == null) {
      throw IllegalStateException("远端自有 Manifest v2 校验失败，已中止覆盖以保护历史分片")
    }
    return obj
  }
}
