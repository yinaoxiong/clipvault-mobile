package com.yinaoxiong.clipvault.nativebridge

import org.bouncycastle.crypto.generators.SCrypt
import org.bouncycastle.util.encoders.Base64
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Wire-compatible ClipVault Manifest v2 crypto engine matching utools-clipvault HEAD 9085b01.
 * Calls BouncyCastle SCrypt.generate directly WITHOUT registering BouncyCastle as a JCA provider
 * so AES/GCM/NoPadding continues using Android Conscrypt hardware acceleration.
 */
object ClipVaultCrypto {
  const val KEY_BYTES = 32
  const val NONCE_BYTES = 12
  const val TAG_BYTES = 16
  const val SCRYPT_N = 16384
  const val SCRYPT_R = 8
  const val SCRYPT_P = 1
  const val VERIFIER_TEXT = "ClipVault encrypted vault v1"
  const val VERIFIER_AAD = "clipvault:vault-verifier:v1"
  const val REMOTE_AAD_PREFIX = "clipvault:remote:"
  const val BLOB_NAME_PREFIX = "clipvault:blob-name:"

  const val MANIFEST_LIMIT_BYTES = 32 * 1024 * 1024
  const val EVENT_LIMIT_BYTES = 4 * 1024 * 1024
  const val SNAPSHOT_LIMIT_BYTES = 64 * 1024 * 1024

  private val SALT_REGEX = Regex("^[A-Za-z0-9+/]{22}==$")
  private val SHA256_REGEX = Regex("^[0-9a-f]{64}$")
  private val HEX_CHARS = "0123456789abcdef".toCharArray()
  private val secureRandom = SecureRandom()

  data class VaultHeaderMeta(val saltBase64: String, val verifierBase64: String)

  data class VaultOpenResult(
    val key: ByteArray,
    val saltBase64: String,
    val verifierBase64: String = "",
  )

  fun randomHex32(): String {
    val bytes = ByteArray(32)
    secureRandom.nextBytes(bytes)
    return toHex(bytes)
  }

  fun toBase64(bytes: ByteArray): String = Base64.toBase64String(bytes)

  fun fromBase64(encoded: String): ByteArray = Base64.decode(encoded)

  fun sha256Hex(bytes: ByteArray): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
    return toHex(digest)
  }

  fun hmacSha256Hex(key: ByteArray, message: String): String {
    require(key.size == KEY_BYTES) { "Invalid vault key length" }
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(key, "HmacSHA256"))
    return toHex(mac.doFinal(message.toByteArray(Charsets.UTF_8)))
  }

  fun toHex(bytes: ByteArray): String {
    val chars = CharArray(bytes.size * 2)
    for (i in bytes.indices) {
      val v = bytes[i].toInt() and 0xff
      chars[i * 2] = HEX_CHARS[v ushr 4]
      chars[i * 2 + 1] = HEX_CHARS[v and 0x0f]
    }
    return String(chars)
  }

  fun deriveVaultKey(passphrase: String, salt: ByteArray): ByteArray {
    require(passphrase.isNotEmpty() && salt.size == 16) {
      "Invalid vault passphrase or salt"
    }
    return SCrypt.generate(
      passphrase.toByteArray(Charsets.UTF_8),
      salt,
      SCRYPT_N,
      SCRYPT_R,
      SCRYPT_P,
      KEY_BYTES,
    )
  }

  /**
   * AES-256-GCM wire envelope: nonce(12B) || authTag(16B) || ciphertext.
   * JVM/Android Cipher.doFinal returns ciphertext || authTag(16B), so we reorder explicitly.
   */
  fun encrypt(key: ByteArray, plaintext: ByteArray, aad: String, fixedNonce: ByteArray? = null): ByteArray {
    require(key.size == KEY_BYTES) { "Invalid key length" }
    val nonce = fixedNonce ?: ByteArray(NONCE_BYTES).also { secureRandom.nextBytes(it) }
    require(nonce.size == NONCE_BYTES) { "Invalid nonce length" }

    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BYTES * 8, nonce))
    cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
    val ctAndTag = cipher.doFinal(plaintext)
    val ctLen = ctAndTag.size - TAG_BYTES
    require(ctLen >= 0) { "AES-GCM output shorter than auth tag" }

    val envelope = ByteArray(NONCE_BYTES + TAG_BYTES + ctLen)
    System.arraycopy(nonce, 0, envelope, 0, NONCE_BYTES)
    System.arraycopy(ctAndTag, ctLen, envelope, NONCE_BYTES, TAG_BYTES)
    System.arraycopy(ctAndTag, 0, envelope, NONCE_BYTES + TAG_BYTES, ctLen)
    return envelope
  }

  /**
   * Reorders wire envelope nonce(12B) || authTag(16B) || ciphertext back to
   * ciphertext || authTag(16B) before invoking AES/GCM/NoPadding decrypt.
   */
  fun decrypt(key: ByteArray, envelope: ByteArray, aad: String): ByteArray {
    require(key.size == KEY_BYTES) { "Invalid key length" }
    if (envelope.size < NONCE_BYTES + TAG_BYTES) {
      throw IllegalArgumentException("Truncated encrypted data")
    }
    val nonce = envelope.copyOfRange(0, NONCE_BYTES)
    val ctLen = envelope.size - NONCE_BYTES - TAG_BYTES
    val ctAndTag = ByteArray(ctLen + TAG_BYTES)
    System.arraycopy(envelope, NONCE_BYTES + TAG_BYTES, ctAndTag, 0, ctLen)
    System.arraycopy(envelope, NONCE_BYTES, ctAndTag, ctLen, TAG_BYTES)

    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BYTES * 8, nonce))
    cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
    return cipher.doFinal(ctAndTag)
  }

  fun parseVaultHeaderMeta(vaultJsonText: String): VaultHeaderMeta {
    val obj = CanonicalJson.parseObject(vaultJsonText)
    val version = obj.long("version")
    val saltBase64 = obj.str("salt")
    val verifierBase64 = obj.str("verifier")
    if (version != 1L || saltBase64 == null || !SALT_REGEX.matches(saltBase64) ||
      verifierBase64 == null || verifierBase64.isEmpty() || verifierBase64.length > 128
    ) {
      throw IllegalArgumentException("Invalid encrypted vault header")
    }
    return VaultHeaderMeta(saltBase64 = saltBase64, verifierBase64 = verifierBase64)
  }

  fun openVault(passphrase: String, vaultJsonText: String): VaultOpenResult {
    val meta = parseVaultHeaderMeta(vaultJsonText)
    val saltBytes = fromBase64(meta.saltBase64)
    val key = deriveVaultKey(passphrase, saltBytes)
    val verified = try {
      decrypt(key, fromBase64(meta.verifierBase64), VERIFIER_AAD).toString(Charsets.UTF_8)
    } catch (_: Exception) {
      throw IllegalArgumentException("Vault passphrase is incorrect or the verifier is damaged")
    }
    if (verified != VERIFIER_TEXT) {
      throw IllegalArgumentException("Vault passphrase is incorrect or the verifier is damaged")
    }
    return VaultOpenResult(key = key, saltBase64 = meta.saltBase64, verifierBase64 = meta.verifierBase64)
  }

  fun createVaultHeaderJson(passphrase: String): Pair<String, VaultOpenResult> {
    val salt = ByteArray(16).also { secureRandom.nextBytes(it) }
    val key = deriveVaultKey(passphrase, salt)
    val verifier = encrypt(key, VERIFIER_TEXT.toByteArray(Charsets.UTF_8), VERIFIER_AAD)
    val saltBase64 = toBase64(salt)
    val verifierBase64 = toBase64(verifier)
    val header = CanonicalJson.encode(
      CanonicalJson.obj(
        "version" to CanonicalJson.num(1),
        "salt" to CanonicalJson.str(saltBase64),
        "verifier" to CanonicalJson.str(verifierBase64),
      ),
    )
    return header to VaultOpenResult(key = key, saltBase64 = saltBase64, verifierBase64 = verifierBase64)
  }

  fun gzip(bytes: ByteArray): ByteArray {
    val out = ByteArrayOutputStream()
    GZIPOutputStream(out).use { it.write(bytes) }
    return out.toByteArray()
  }

  fun gunzip(bytes: ByteArray, maxOutputBytes: Int): ByteArray {
    require(maxOutputBytes > 0) { "maxOutputBytes must be positive" }
    val out = ByteArrayOutputStream()
    val buf = ByteArray(8192)
    var total = 0
    GZIPInputStream(ByteArrayInputStream(bytes)).use { gz ->
      while (true) {
        val n = gz.read(buf)
        if (n < 0) break
        total += n
        if (total > maxOutputBytes) {
          throw IllegalArgumentException("Decompressed payload exceeded limit of $maxOutputBytes bytes")
        }
        out.write(buf, 0, n)
      }
    }
    return out.toByteArray()
  }

  fun normalizePrefix(prefix: String): String {
    val parts = prefix.split('/').filter { it.isNotEmpty() }
    for (p in parts) {
      require(p != "." && p != ".." && !p.contains('\\')) { "Invalid remote prefix segment: $p" }
    }
    return parts.joinToString("/")
  }

  fun joinRemotePath(prefix: String, relative: String): String {
    val cleanPrefix = normalizePrefix(prefix)
    val cleanRel = relative.trimStart('/')
    return if (cleanPrefix.isEmpty()) cleanRel else "$cleanPrefix/$cleanRel"
  }

  fun blobRemotePath(prefix: String, key: ByteArray, plainHash: String): String {
    require(SHA256_REGEX.matches(plainHash)) { "Invalid clipboard blob hash" }
    val hmac = hmacSha256Hex(key, "$BLOB_NAME_PREFIX$plainHash")
    return joinRemotePath(prefix, "blobs/${hmac.substring(0, 2)}/$hmac.enc")
  }

  fun encodeRemoteJson(remotePath: String, key: ByteArray, jsonUtf8: ByteArray): ByteArray {
    val compressed = gzip(jsonUtf8)
    return encrypt(key, compressed, "$REMOTE_AAD_PREFIX$remotePath")
  }

  fun decodeRemoteJson(remotePath: String, key: ByteArray, envelope: ByteArray, maxOutputBytes: Int): String {
    val compressed = decrypt(key, envelope, "$REMOTE_AAD_PREFIX$remotePath")
    val plain = gunzip(compressed, maxOutputBytes)
    return plain.toString(Charsets.UTF_8)
  }

  fun encodeRemoteBlob(remotePath: String, key: ByteArray, plainJsonUtf8: ByteArray): ByteArray {
    return encrypt(key, plainJsonUtf8, "$REMOTE_AAD_PREFIX$remotePath")
  }

  fun decodeRemoteBlob(remotePath: String, key: ByteArray, envelope: ByteArray): ByteArray {
    return decrypt(key, envelope, "$REMOTE_AAD_PREFIX$remotePath")
  }
}
