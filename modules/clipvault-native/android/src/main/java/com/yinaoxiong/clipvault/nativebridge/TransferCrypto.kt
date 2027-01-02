package com.yinaoxiong.clipvault.nativebridge

import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

data class Cvf1Header(
  val chunkSize: Int,
  val fileSalt: ByteArray,
  val rawBytes: ByteArray,
)

data class Cvf1EncryptResult(
  val sha256: String,
  val plaintextBytes: Long,
  val encryptedBytes: Long,
  val chunkSize: Int,
  val fileSalt: ByteArray,
)

data class Cvf1DecryptResult(
  val plaintextBytes: Long,
  val sha256: String,
)

/**
 * Byte-for-byte compatible CVF1 64 KiB streaming AES-256-GCM + RFC 5869 HKDF-SHA256 engine
 * matching desktop utools-clipvault src/preload/crypto/stream.ts.
 */
object TransferCrypto {
  val MAGIC = byteArrayOf('C'.code.toByte(), 'V'.code.toByte(), 'F'.code.toByte(), '1'.code.toByte())
  const val HEADER_BYTES = 32
  const val TAG_BYTES = 16
  const val NONCE_BYTES = 12
  const val SALT_BYTES = 16
  const val KEY_BYTES = 32
  const val DEFAULT_CHUNK_SIZE = 65_536
  const val MIN_CHUNK_SIZE = 4_096
  const val MAX_CHUNK_SIZE = 4 * 1024 * 1024
  const val META_MAX_BYTES = 64 * 1024
  const val DEFAULT_SOFT_LIMIT_BYTES = 100L * 1024L * 1024L
  const val META_HKDF_INFO = "clipvault:transfer-meta:v1"
  const val FILE_HKDF_INFO_PREFIX = "clipvault:transfer-file:v1:"

  private val TRANSFER_ID_REGEX = Regex("^[0-9a-f]{32}$")
  private val SHA256_REGEX = Regex("^[0-9a-f]{64}$")
  private val WINDOWS_RESERVED_STEM = Regex("^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$", RegexOption.IGNORE_CASE)
  private val secureRandom = SecureRandom()

  fun randomTransferId(): String {
    val bytes = ByteArray(16)
    secureRandom.nextBytes(bytes)
    return ClipVaultCrypto.toHex(bytes)
  }

  fun randomSalt16(): ByteArray = ByteArray(SALT_BYTES).also { secureRandom.nextBytes(it) }

  fun isValidTransferId(id: String): Boolean = TRANSFER_ID_REGEX.matches(id)

  fun assertTransferId(id: String) {
    require(isValidTransferId(id)) { "Invalid transfer ID: $id" }
  }

  fun assertChunkSize(chunkSize: Int) {
    require(chunkSize in MIN_CHUNK_SIZE..MAX_CHUNK_SIZE) {
      "Unsupported CVF1 chunk size: $chunkSize"
    }
  }

  private fun hmacSha256(key: ByteArray, vararg parts: ByteArray): ByteArray {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(key, "HmacSHA256"))
    for (p in parts) mac.update(p)
    return mac.doFinal()
  }

  /**
   * Standard RFC 5869 HKDF-SHA256 matching Node.js crypto.hkdfSync('sha256', ikm, salt, info, length).
   */
  fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int = KEY_BYTES): ByteArray {
    require(length in 1..(255 * 32)) { "Invalid HKDF output length" }
    val actualSalt = if (salt.isEmpty()) ByteArray(32) else salt
    val prk = hmacSha256(actualSalt, ikm)
    val okm = ByteArray(length)
    var prev = ByteArray(0)
    var offset = 0
    var counter = 1
    while (offset < length) {
      prev = hmacSha256(prk, prev, info, byteArrayOf(counter.toByte()))
      val copyLen = minOf(prev.size, length - offset)
      System.arraycopy(prev, 0, okm, offset, copyLen)
      offset += copyLen
      counter++
    }
    return okm
  }

  fun deriveTransferMetaKey(vaultKey: ByteArray): ByteArray {
    require(vaultKey.size == KEY_BYTES) { "Invalid vault key length" }
    return hkdfSha256(vaultKey, ByteArray(0), META_HKDF_INFO.toByteArray(Charsets.UTF_8), KEY_BYTES)
  }

  fun deriveTransferFileKey(vaultKey: ByteArray, fileSalt: ByteArray, transferId: String): ByteArray {
    require(vaultKey.size == KEY_BYTES) { "Invalid vault key length" }
    require(fileSalt.size == SALT_BYTES) { "Invalid CVF1 file salt length" }
    assertTransferId(transferId)
    return hkdfSha256(
      vaultKey,
      fileSalt,
      (FILE_HKDF_INFO_PREFIX + transferId).toByteArray(Charsets.UTF_8),
      KEY_BYTES,
    )
  }

  fun encryptedChunkCount(plaintextSize: Long, chunkSize: Int = DEFAULT_CHUNK_SIZE): Long {
    require(plaintextSize >= 0L) { "Invalid plaintext size" }
    assertChunkSize(chunkSize)
    if (plaintextSize == 0L) return 1L
    val cs = chunkSize.toLong()
    return (plaintextSize + cs - 1L) / cs
  }

  fun encryptedStreamLength(plaintextSize: Long, chunkSize: Int = DEFAULT_CHUNK_SIZE): Long {
    val chunks = encryptedChunkCount(plaintextSize, chunkSize)
    return HEADER_BYTES.toLong() + plaintextSize + chunks * TAG_BYTES.toLong()
  }

  fun buildChunkNonce(chunkIndex: Long, isFinal: Boolean): ByteArray {
    require(chunkIndex >= 0L) { "Invalid CVF1 chunk index" }
    val nonce = ByteArray(NONCE_BYTES)
    var v = chunkIndex
    for (i in 10 downTo 0) {
      nonce[i] = (v and 0xffL).toByte()
      v = v ushr 8
    }
    nonce[11] = if (isFinal) 0x01 else 0x00
    return nonce
  }

  fun encodeHeader(chunkSize: Int, fileSalt: ByteArray): ByteArray {
    assertChunkSize(chunkSize)
    require(fileSalt.size == SALT_BYTES) { "Invalid CVF1 file salt length" }
    val header = ByteArray(HEADER_BYTES)
    System.arraycopy(MAGIC, 0, header, 0, 4)
    header[4] = ((chunkSize ushr 24) and 0xff).toByte()
    header[5] = ((chunkSize ushr 16) and 0xff).toByte()
    header[6] = ((chunkSize ushr 8) and 0xff).toByte()
    header[7] = (chunkSize and 0xff).toByte()
    System.arraycopy(fileSalt, 0, header, 8, SALT_BYTES)
    // bytes 24..31 remain 0x00 (reserved)
    return header
  }

  fun decodeHeader(header: ByteArray): Cvf1Header {
    require(header.size == HEADER_BYTES) { "Truncated CVF1 header" }
    for (i in 0 until 4) {
      if (header[i] != MAGIC[i]) throw IllegalArgumentException("Invalid CVF1 magic")
    }
    val chunkSize = ((header[4].toInt() and 0xff) shl 24) or
      ((header[5].toInt() and 0xff) shl 16) or
      ((header[6].toInt() and 0xff) shl 8) or
      (header[7].toInt() and 0xff)
    assertChunkSize(chunkSize)
    for (i in 24 until HEADER_BYTES) {
      if (header[i] != 0.toByte()) {
        throw IllegalArgumentException("Unsupported non-zero CVF1 reserved header bytes")
      }
    }
    return Cvf1Header(
      chunkSize = chunkSize,
      fileSalt = header.copyOfRange(8, 24),
      rawBytes = header.copyOf(),
    )
  }

  fun buildChunkAad(header32: ByteArray, remoteDataPath: String): ByteArray {
    require(header32.size == HEADER_BYTES) { "Invalid CVF1 header length" }
    val suffix = (":" + remoteDataPath).toByteArray(Charsets.UTF_8)
    val aad = ByteArray(HEADER_BYTES + suffix.size)
    System.arraycopy(header32, 0, aad, 0, HEADER_BYTES)
    System.arraycopy(suffix, 0, aad, HEADER_BYTES, suffix.size)
    return aad
  }

  private fun readUpTo(input: InputStream, buf: ByteArray, maxLen: Int): Int {
    var total = 0
    while (total < maxLen) {
      val n = input.read(buf, total, maxLen - total)
      if (n < 0) break
      total += n
    }
    return total
  }

  private fun readExact(input: InputStream, buf: ByteArray, len: Int) {
    var total = 0
    while (total < len) {
      val n = input.read(buf, total, len - total)
      if (n < 0) throw EOFException("Truncated CVF1 encrypted stream")
      total += n
    }
  }

  fun encryptStreamTo(
    vaultKey: ByteArray,
    transferId: String,
    remoteDataPath: String,
    plaintextSize: Long,
    source: InputStream,
    output: OutputStream,
    chunkSize: Int = DEFAULT_CHUNK_SIZE,
    fileSalt: ByteArray = randomSalt16(),
    isCancelled: () -> Boolean = { false },
    onProgress: ((Long) -> Unit)? = null,
  ): Cvf1EncryptResult {
    assertTransferId(transferId)
    assertChunkSize(chunkSize)
    require(plaintextSize >= 0L) { "Invalid plaintext size" }

    val expectedEncrypted = encryptedStreamLength(plaintextSize, chunkSize)
    val totalChunks = encryptedChunkCount(plaintextSize, chunkSize)
    val header = encodeHeader(chunkSize, fileSalt)
    val fileKey = deriveTransferFileKey(vaultKey, fileSalt, transferId)
    val keySpec = SecretKeySpec(fileKey, "AES")
    val aad = buildChunkAad(header, remoteDataPath)
    val digest = MessageDigest.getInstance("SHA-256")
    val plainBuf = ByteArray(chunkSize)

    output.write(header)
    var encryptedBytes = HEADER_BYTES.toLong()
    var totalPlain = 0L

    for (chunkIndex in 0L until totalChunks) {
      if (isCancelled()) throw IOException("Transfer aborted")
      val isFinal = chunkIndex == totalChunks - 1L
      val expectedLen = if (plaintextSize == 0L) {
        0
      } else if (isFinal) {
        (plaintextSize - chunkIndex * chunkSize.toLong()).toInt()
      } else {
        chunkSize
      }
      val readLen = if (expectedLen == 0) 0 else readUpTo(source, plainBuf, expectedLen)
      if (readLen != expectedLen) {
        throw IOException("Source file size changed during upload (expected $plaintextSize)")
      }
      if (readLen > 0) {
        digest.update(plainBuf, 0, readLen)
        totalPlain += readLen.toLong()
      }

      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.ENCRYPT_MODE, keySpec, GCMParameterSpec(TAG_BYTES * 8, buildChunkNonce(chunkIndex, isFinal)))
      cipher.updateAAD(aad)
      val wire = if (readLen == 0) cipher.doFinal() else cipher.doFinal(plainBuf, 0, readLen)
      output.write(wire)
      encryptedBytes += wire.size.toLong()
      onProgress?.invoke(totalPlain)
    }

    // Verify source did not grow past plaintextSize
    if (source.read() != -1) {
      throw IOException("Source file size grew during upload")
    }
    if (encryptedBytes != expectedEncrypted || totalPlain != plaintextSize) {
      throw IOException("Internal CVF1 encrypted length mismatch")
    }
    output.flush()
    return Cvf1EncryptResult(
      sha256 = ClipVaultCrypto.toHex(digest.digest()),
      plaintextBytes = totalPlain,
      encryptedBytes = encryptedBytes,
      chunkSize = chunkSize,
      fileSalt = fileSalt.copyOf(),
    )
  }

  fun decryptStreamTo(
    vaultKey: ByteArray,
    transferId: String,
    remoteDataPath: String,
    expectedSize: Long,
    expectedSha256: String,
    expectedChunkSize: Int,
    encryptedStream: InputStream,
    output: OutputStream,
    isCancelled: () -> Boolean = { false },
    onProgress: ((Long) -> Unit)? = null,
  ): Cvf1DecryptResult {
    assertTransferId(transferId)
    assertChunkSize(expectedChunkSize)
    require(expectedSize >= 0L) { "Invalid expected plaintext size" }
    require(SHA256_REGEX.matches(expectedSha256)) { "Invalid expected SHA-256" }

    val headerBytes = ByteArray(HEADER_BYTES)
    readExact(encryptedStream, headerBytes, HEADER_BYTES)
    val header = decodeHeader(headerBytes)
    if (header.chunkSize != expectedChunkSize) {
      throw IllegalArgumentException("CVF1 chunk size mismatch (header=${header.chunkSize}, meta=$expectedChunkSize)")
    }

    val fileKey = deriveTransferFileKey(vaultKey, header.fileSalt, transferId)
    val keySpec = SecretKeySpec(fileKey, "AES")
    val aad = buildChunkAad(header.rawBytes, remoteDataPath)
    val totalChunks = encryptedChunkCount(expectedSize, header.chunkSize)
    val digest = MessageDigest.getInstance("SHA-256")
    val wireBuf = ByteArray(header.chunkSize + TAG_BYTES)
    var totalPlain = 0L

    for (chunkIndex in 0L until totalChunks) {
      if (isCancelled()) throw IOException("Transfer aborted")
      val isFinal = chunkIndex == totalChunks - 1L
      val expectedPlainLen = if (expectedSize == 0L) {
        0
      } else if (isFinal) {
        (expectedSize - chunkIndex * header.chunkSize.toLong()).toInt()
      } else {
        header.chunkSize
      }
      val wireLen = expectedPlainLen + TAG_BYTES
      readExact(encryptedStream, wireBuf, wireLen)

      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, keySpec, GCMParameterSpec(TAG_BYTES * 8, buildChunkNonce(chunkIndex, isFinal)))
      cipher.updateAAD(aad)
      val plain = cipher.doFinal(wireBuf, 0, wireLen)
      if (plain.size != expectedPlainLen) {
        throw IOException("Decrypted CVF1 chunk length mismatch")
      }
      if (plain.isNotEmpty()) {
        digest.update(plain)
        output.write(plain)
        totalPlain += plain.size.toLong()
      }
      onProgress?.invoke(totalPlain)
    }

    if (encryptedStream.read() != -1) {
      throw IOException("Trailing bytes after CVF1 final chunk")
    }
    if (totalPlain != expectedSize) {
      throw IOException("Decrypted CVF1 total length mismatch")
    }
    val actualSha = ClipVaultCrypto.toHex(digest.digest())
    if (actualSha != expectedSha256) {
      throw IOException("Decrypted CVF1 SHA-256 mismatch")
    }
    output.flush()
    return Cvf1DecryptResult(plaintextBytes = totalPlain, sha256 = actualSha)
  }

  fun sanitizeFileName(raw: String): String {
    val leaf = raw.split('/', '\\').lastOrNull { it.isNotEmpty() } ?: ""
    val cleanedBuilder = StringBuilder(leaf.length)
    for (ch in leaf) {
      val code = ch.code
      if (code < 0x20 || code == 0x7f) continue
      if (ch in "<>:\"/\\|?*") cleanedBuilder.append('_')
      else cleanedBuilder.append(ch)
    }
    var cleaned = cleanedBuilder.toString()
      .replace(Regex("\\.{2,}"), ".")
      .trim { it.isWhitespace() || it == '.' }
    if (cleaned.isEmpty()) return "file"

    val dotIdx = cleaned.lastIndexOf('.')
    val hasExt = dotIdx > 0 && dotIdx < cleaned.length - 1
    var stem = if (hasExt) cleaned.substring(0, dotIdx) else cleaned
    val ext = if (hasExt) cleaned.substring(dotIdx) else ""
    val firstSegment = cleaned.substringBefore('.')
    if (stem.isEmpty() || WINDOWS_RESERVED_STEM.matches(stem) || WINDOWS_RESERVED_STEM.matches(firstSegment)) {
      stem = "_" + stem.ifEmpty { "file" }
    }
    cleaned = stem + ext
    if (cleaned.toByteArray(Charsets.UTF_8).size > 200) {
      val safeExt = if (ext.toByteArray(Charsets.UTF_8).size <= 32) ext else ""
      val budget = 200 - safeExt.toByteArray(Charsets.UTF_8).size
      val out = StringBuilder()
      for (ch in stem) {
        if ((out.toString() + ch).toByteArray(Charsets.UTF_8).size > budget) break
        out.append(ch)
      }
      cleaned = out.toString().trimEnd { it.isWhitespace() || it == '.' }.ifEmpty { "file" } + safeExt
    }
    return cleaned
  }

  fun guessMimeType(fileName: String): String {
    val dot = fileName.lastIndexOf('.')
    if (dot <= 0 || dot == fileName.length - 1) return "application/octet-stream"
    return when (fileName.substring(dot + 1).lowercase()) {
      "pdf" -> "application/pdf"
      "txt" -> "text/plain"
      "md" -> "text/markdown"
      "csv" -> "text/csv"
      "json" -> "application/json"
      "xml" -> "application/xml"
      "html" -> "text/html"
      "zip" -> "application/zip"
      "gz" -> "application/gzip"
      "tar" -> "application/x-tar"
      "7z" -> "application/x-7z-compressed"
      "rar" -> "application/vnd.rar"
      "png" -> "image/png"
      "jpg", "jpeg" -> "image/jpeg"
      "webp" -> "image/webp"
      "gif" -> "image/gif"
      "svg" -> "image/svg+xml"
      "mp3" -> "audio/mpeg"
      "wav" -> "audio/wav"
      "m4a" -> "audio/mp4"
      "aac" -> "audio/aac"
      "ogg" -> "audio/ogg"
      "opus" -> "audio/opus"
      "flac" -> "audio/flac"
      "amr" -> "audio/amr"
      "mp4" -> "video/mp4"
      "mov" -> "video/quicktime"
      "webm" -> "video/webm"
      "apk" -> "application/vnd.android.package-archive"
      "doc" -> "application/msword"
      "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      "xls" -> "application/vnd.ms-excel"
      "xlsx" -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      "ppt" -> "application/vnd.ms-powerpoint"
      "pptx" -> "application/vnd.openxmlformats-officedocument.presentationml.presentation"
      else -> "application/octet-stream"
    }
  }
}
