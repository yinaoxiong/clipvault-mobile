package com.yinaoxiong.clipvault.nativebridge

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.concurrent.withLock

data class StoredSyncConfig(
  val endpoint: String,
  val prefix: String,
  val username: String,
  val password: String,
  val passphrase: String,
) {
  fun targetScopeId(): String =
    "${endpoint.trim()}|${ClipVaultCrypto.normalizePrefix(prefix)}|${username.trim()}"

  fun keyScopeId(): String = "${targetScopeId()}|$passphrase"
}

data class CachedVaultKey(
  val scopeId: String,
  val saltBase64: String,
  val verifierBase64: String,
  val key: ByteArray,
)

/**
 * Storage contract separating Keystore-backed Android persistence from in-memory JVM tests.
 */
interface SyncStateStorage {
  fun getDeviceId(): String
  fun getSyncConfig(): StoredSyncConfig?
  fun saveSyncConfig(config: StoredSyncConfig): Boolean
  fun clearSyncConfig()
  fun getCachedVaultKey(): CachedVaultKey?
  fun saveCachedVaultKey(cached: CachedVaultKey)
  fun clearCachedVaultKey()
  fun nextSeq(): Long
  fun getLastUpload(): Long
  fun setLastUpload(timestampMs: Long)
  fun getPendingShards(scopeKey: String): List<String>
  fun addPendingShard(scopeKey: String, path: String)
  fun clearPendingShards(scopeKey: String, paths: Collection<String>)
  fun appendOutbox(lightweightClipJson: String)
  fun drainOutbox(): List<String>
  fun markSaltChanged()
  fun consumeSaltChangedFlag(): Boolean
  fun writeLocalBlob(hash: String, plainUtf8: ByteArray)
  fun readLocalBlob(hash: String): ByteArray?
  fun getTransferSoftLimitBytes(): Long = TransferCrypto.DEFAULT_SOFT_LIMIT_BYTES
  fun setTransferSoftLimitBytes(limitBytes: Long) {}
}

/**
 * AndroidKeyStore-backed secure credential and sync state storage.
 * - Sensitive fields (endpoint, username, password, passphrase, cached derived key) are encrypted
 *   with an AndroidKeyStore AES-256-GCM master key before writing to private SharedPreferences.
 * - Uses a process-wide companion lock so concurrent instances (Module / ShareReceiver / QuickTile)
 *   never interleave SharedPreferences read-modify-write operations.
 * - Pending shards are strictly scoped by (endpoint|prefix|username|deviceId|saltBase64) so
 *   switching prefix/server/vault never leaks pending shards into another manifest, while
 *   switching back still recovers previously unpublished shards.
 * - Outbox stores ONLY lightweight metadata (inline text <= 4 KiB or blob hash); large blobs are
 *   written as individual files under cacheDir/clipvault-blobs/ (never stuffed into SharedPreferences).
 */
class AndroidKeystoreSyncStorage(context: Context) : SyncStateStorage {
  private val appContext = context.applicationContext
  private val prefs: SharedPreferences =
    appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
  private val blobDir: File = File(appContext.cacheDir, "clipvault-blobs").apply { mkdirs() }

  private fun masterKey(): SecretKey {
    val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
    val existing = ks.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry
    if (existing != null) return existing.secretKey

    val keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
    val spec = KeyGenParameterSpec.Builder(
      KEY_ALIAS,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .build()
    keyGen.init(spec)
    return keyGen.generateKey()
  }

  private fun seal(plaintext: String): String {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, masterKey())
    val iv = cipher.iv
    val ct = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
    val combined = ByteArray(1 + iv.size + ct.size)
    combined[0] = iv.size.toByte()
    System.arraycopy(iv, 0, combined, 1, iv.size)
    System.arraycopy(ct, 0, combined, 1 + iv.size, ct.size)
    return ClipVaultCrypto.toBase64(combined)
  }

  private fun unseal(encoded: String?): String? {
    if (encoded.isNullOrEmpty()) return null
    return try {
      val combined = ClipVaultCrypto.fromBase64(encoded)
      if (combined.size < 2) return null
      val ivLen = combined[0].toInt() and 0xff
      if (combined.size <= 1 + ivLen + 16) return null
      val iv = combined.copyOfRange(1, 1 + ivLen)
      val ct = combined.copyOfRange(1 + ivLen, combined.size)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, masterKey(), GCMParameterSpec(128, iv))
      cipher.doFinal(ct).toString(Charsets.UTF_8)
    } catch (_: Exception) {
      null
    }
  }

  override fun getDeviceId(): String = synchronized(processLock) {
    val existing = prefs.getString(KEY_DEVICE_ID, null)
    if (!existing.isNullOrBlank()) return existing
    val created = "android-" + UUID.randomUUID().toString().replace("-", "").take(16)
    prefs.edit().putString(KEY_DEVICE_ID, created).commit()
    created
  }

  override fun getSyncConfig(): StoredSyncConfig? = synchronized(processLock) {
    readSyncConfigUnsafe()
  }

  private fun readSyncConfigUnsafe(): StoredSyncConfig? {
    val raw = unseal(prefs.getString(KEY_SEALED_CONFIG, null)) ?: return null
    return try {
      val obj = CanonicalJson.parseObject(raw)
      StoredSyncConfig(
        endpoint = obj.str("endpoint") ?: return null,
        prefix = obj.str("prefix") ?: "",
        username = obj.str("username") ?: "",
        password = obj.str("password") ?: "",
        passphrase = obj.str("passphrase") ?: return null,
      )
    } catch (_: Exception) {
      null
    }
  }

  override fun saveSyncConfig(config: StoredSyncConfig): Boolean = NativeSender.sendLock.withLock {
    synchronized(processLock) {
      val previous = readSyncConfigUnsafe()
      val changed = previous == null ||
        previous.endpoint.trim() != config.endpoint.trim() ||
        ClipVaultCrypto.normalizePrefix(previous.prefix) != ClipVaultCrypto.normalizePrefix(config.prefix) ||
        previous.username.trim() != config.username.trim() ||
        previous.passphrase != config.passphrase

      val json = CanonicalJson.encode(
        CanonicalJson.obj(
          "endpoint" to CanonicalJson.str(config.endpoint.trim()),
          "prefix" to CanonicalJson.str(ClipVaultCrypto.normalizePrefix(config.prefix)),
          "username" to CanonicalJson.str(config.username.trim()),
          "password" to CanonicalJson.str(config.password),
          "passphrase" to CanonicalJson.str(config.passphrase),
        ),
      )
      val editor = prefs.edit().putString(KEY_SEALED_CONFIG, seal(json))
      if (changed) {
        editor.remove(KEY_SEALED_VAULT_KEY)
        editor.remove(KEY_LEGACY_PENDING_SHARDS)
        editor.putBoolean(KEY_SALT_CHANGED, true)
      }
      editor.commit()
      changed
    }
  }

  override fun clearSyncConfig() = NativeSender.sendLock.withLock {
    synchronized(processLock) {
      prefs.edit()
        .remove(KEY_SEALED_CONFIG)
        .remove(KEY_SEALED_VAULT_KEY)
        .remove(KEY_LEGACY_PENDING_SHARDS)
        .remove(KEY_PENDING_SHARDS_MAP)
        .putBoolean(KEY_SALT_CHANGED, true)
        .commit()
      Unit
    }
  }

  override fun getCachedVaultKey(): CachedVaultKey? = synchronized(processLock) {
    val raw = unseal(prefs.getString(KEY_SEALED_VAULT_KEY, null)) ?: return null
    return try {
      val obj = CanonicalJson.parseObject(raw)
      val scopeId = obj.str("scopeId") ?: return null
      val salt = obj.str("saltBase64") ?: return null
      val verifier = obj.str("verifierBase64") ?: ""
      val keyB64 = obj.str("keyBase64") ?: return null
      val key = ClipVaultCrypto.fromBase64(keyB64)
      if (key.size != ClipVaultCrypto.KEY_BYTES) return null
      CachedVaultKey(scopeId = scopeId, saltBase64 = salt, verifierBase64 = verifier, key = key)
    } catch (_: Exception) {
      null
    }
  }

  override fun saveCachedVaultKey(cached: CachedVaultKey) = synchronized(processLock) {
    val json = CanonicalJson.encode(
      CanonicalJson.obj(
        "scopeId" to CanonicalJson.str(cached.scopeId),
        "saltBase64" to CanonicalJson.str(cached.saltBase64),
        "verifierBase64" to CanonicalJson.str(cached.verifierBase64),
        "keyBase64" to CanonicalJson.str(ClipVaultCrypto.toBase64(cached.key)),
      ),
    )
    prefs.edit().putString(KEY_SEALED_VAULT_KEY, seal(json)).commit()
    Unit
  }

  override fun clearCachedVaultKey() = synchronized(processLock) {
    prefs.edit().remove(KEY_SEALED_VAULT_KEY).commit()
    Unit
  }

  override fun nextSeq(): Long = synchronized(processLock) {
    val next = prefs.getLong(KEY_SEQ, 0L) + 1L
    prefs.edit().putLong(KEY_SEQ, next).commit()
    next
  }

  override fun getLastUpload(): Long = synchronized(processLock) {
    prefs.getLong(KEY_LAST_UPLOAD, 0L)
  }

  override fun setLastUpload(timestampMs: Long) = synchronized(processLock) {
    val prev = prefs.getLong(KEY_LAST_UPLOAD, 0L)
    if (timestampMs > prev) {
      prefs.edit().putLong(KEY_LAST_UPLOAD, timestampMs).commit()
    }
  }

  private fun readPendingMapUnsafe(): LinkedHashMap<String, MutableList<String>> {
    val out = LinkedHashMap<String, MutableList<String>>()
    val raw = prefs.getString(KEY_PENDING_SHARDS_MAP, null) ?: return out
    return try {
      val obj = CanonicalJson.parseObject(raw)
      for ((k, v) in obj.entries) {
        val arr = v as? JsonVal.Arr ?: continue
        val list = arr.items.mapNotNull { (it as? JsonVal.Str)?.value }.toMutableList()
        if (list.isNotEmpty()) out[k] = list
      }
      out
    } catch (_: Exception) {
      out
    }
  }

  private fun writePendingMapUnsafe(map: Map<String, List<String>>) {
    val entries = LinkedHashMap<String, JsonVal>()
    for ((k, list) in map) {
      if (list.isNotEmpty()) {
        entries[k] = CanonicalJson.arr(list.map { CanonicalJson.str(it) })
      }
    }
    prefs.edit().putString(KEY_PENDING_SHARDS_MAP, CanonicalJson.encode(JsonVal.Obj(entries))).commit()
  }

  override fun getPendingShards(scopeKey: String): List<String> = synchronized(processLock) {
    readPendingMapUnsafe()[scopeKey]?.toList() ?: emptyList()
  }

  override fun addPendingShard(scopeKey: String, path: String) {
    synchronized(processLock) {
      val map = readPendingMapUnsafe()
      val list = map.getOrPut(scopeKey) { mutableListOf() }
      if (!list.contains(path)) {
        list.add(path)
        writePendingMapUnsafe(map)
      }
    }
  }

  override fun clearPendingShards(scopeKey: String, paths: Collection<String>) {
    synchronized(processLock) {
      val map = readPendingMapUnsafe()
      val list = map[scopeKey] ?: return
      val removeSet = paths.toSet()
      list.removeAll { it in removeSet }
      if (list.isEmpty()) map.remove(scopeKey)
      writePendingMapUnsafe(map)
    }
  }

  override fun appendOutbox(lightweightClipJson: String) {
    synchronized(processLock) {
      val existing = readOutboxUnsafe().toMutableList()
      existing.add(lightweightClipJson)
      val trimmed = if (existing.size > MAX_OUTBOX_RECORDS) {
        existing.subList(existing.size - MAX_OUTBOX_RECORDS, existing.size)
      } else {
        existing
      }
      val json = CanonicalJson.encode(CanonicalJson.arr(trimmed.map { CanonicalJson.str(it) }))
      prefs.edit().putString(KEY_OUTBOX, json).commit()
    }
  }

  override fun drainOutbox(): List<String> = synchronized(processLock) {
    val items = readOutboxUnsafe()
    if (items.isNotEmpty()) {
      prefs.edit().remove(KEY_OUTBOX).commit()
    }
    items
  }

  private fun readOutboxUnsafe(): List<String> {
    val raw = prefs.getString(KEY_OUTBOX, null) ?: return emptyList()
    return try {
      val arr = CanonicalJson.parse(raw) as? JsonVal.Arr ?: return emptyList()
      arr.items.mapNotNull { (it as? JsonVal.Str)?.value }
    } catch (_: Exception) {
      emptyList()
    }
  }

  override fun markSaltChanged() = synchronized(processLock) {
    prefs.edit().putBoolean(KEY_SALT_CHANGED, true).commit()
    Unit
  }

  override fun consumeSaltChangedFlag(): Boolean = synchronized(processLock) {
    val changed = prefs.getBoolean(KEY_SALT_CHANGED, false)
    if (changed) prefs.edit().putBoolean(KEY_SALT_CHANGED, false).commit()
    changed
  }

  override fun writeLocalBlob(hash: String, plainUtf8: ByteArray) {
    require(SHA256_REGEX.matches(hash)) { "Invalid blob hash" }
    synchronized(processLock) {
      if (!blobDir.exists()) blobDir.mkdirs()
      val target = File(blobDir, "$hash.json")
      val tmp = File(blobDir, "$hash.tmp.${SecureRandom().nextInt(100000)}")
      tmp.writeBytes(plainUtf8)
      if (!tmp.renameTo(target)) {
        target.writeBytes(plainUtf8)
        tmp.delete()
      }
      trimBlobCacheUnsafe()
    }
  }

  override fun readLocalBlob(hash: String): ByteArray? {
    if (!SHA256_REGEX.matches(hash)) return null
    val file = File(blobDir, "$hash.json")
    return if (file.isFile) file.readBytes() else null
  }

  override fun getTransferSoftLimitBytes(): Long = synchronized(processLock) {
    val raw = prefs.getLong(KEY_TRANSFER_SOFT_LIMIT, TransferCrypto.DEFAULT_SOFT_LIMIT_BYTES)
    if (raw < 0L) TransferCrypto.DEFAULT_SOFT_LIMIT_BYTES else raw
  }

  override fun setTransferSoftLimitBytes(limitBytes: Long) = synchronized(processLock) {
    require(limitBytes >= 0L) { "文件快传软上限不能为负数" }
    prefs.edit().putLong(KEY_TRANSFER_SOFT_LIMIT, limitBytes).commit()
    Unit
  }

  private fun trimBlobCacheUnsafe() {
    val files = blobDir.listFiles { f -> f.isFile && f.name.endsWith(".json") } ?: return
    var total = files.sumOf { it.length() }
    if (total <= MAX_BLOB_CACHE_BYTES) return
    files.sortBy { it.lastModified() }
    for (file in files) {
      if (total <= MAX_BLOB_CACHE_BYTES) break
      val len = file.length()
      if (file.delete()) total -= len
    }
  }

  companion object {
    internal val processLock = Any()
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val KEY_ALIAS = "clipvault_mobile_master_v1"
    private const val PREFS_NAME = "clipvault_secure_prefs"
    private const val KEY_DEVICE_ID = "device_id"
    private const val KEY_SEALED_CONFIG = "sealed_sync_config"
    private const val KEY_SEALED_VAULT_KEY = "sealed_vault_key"
    private const val KEY_SEQ = "monotonic_seq"
    private const val KEY_LAST_UPLOAD = "last_upload_ms"
    private const val KEY_LEGACY_PENDING_SHARDS = "pending_shards"
    private const val KEY_PENDING_SHARDS_MAP = "pending_shards_by_scope"
    private const val KEY_OUTBOX = "lightweight_outbox"
    private const val KEY_SALT_CHANGED = "salt_changed"
    private const val KEY_TRANSFER_SOFT_LIMIT = "transfer_soft_limit_bytes"
    private const val MAX_OUTBOX_RECORDS = 200
    private const val MAX_BLOB_CACHE_BYTES = 128L * 1024L * 1024L
    private val SHA256_REGEX = Regex("^[0-9a-f]{64}$")
  }
}
