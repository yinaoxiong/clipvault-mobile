package com.yinaoxiong.clipvault.nativebridge

import java.io.ByteArrayOutputStream
import java.io.InputStream

/**
 * Enforces desktop-compatible image limits and magic headers:
 * - Strictly < 10 MiB decoded bytes (matching utools-clipvault byteSize >= 10 MiB skip)
 * - Streaming bounded read to avoid OOM on large camera/gallery files
 * - Supports png/jpeg/gif/webp/bmp directly and transcodes Android HEIC/HEIF via callback
 */
object ImageValidator {
  const val MAX_IMAGE_BYTES_EXCLUSIVE = 10 * 1024 * 1024 // strictly < 10 MiB

  data class ValidatedImage(val mimeSubtype: String, val bytes: ByteArray) {
    fun toDataUrl(): String = "data:image/$mimeSubtype;base64,${ClipVaultCrypto.toBase64(bytes)}"
  }

  class ImageTooLargeException(message: String) : IllegalArgumentException(message)

  private val DATA_URL_REGEX = Regex("^data:image/([a-z0-9+.-]+);base64,([\\s\\S]+)$", RegexOption.IGNORE_CASE)
  private val HEIC_BRANDS = setOf("heic", "heix", "hevc", "hevx", "mif1", "msf1")

  fun readStreamBounded(input: InputStream, maxBytesExclusive: Int = MAX_IMAGE_BYTES_EXCLUSIVE): ByteArray {
    val out = ByteArrayOutputStream()
    val buf = ByteArray(16384)
    var total = 0
    while (true) {
      val n = input.read(buf)
      if (n < 0) break
      total += n
      if (total >= maxBytesExclusive) {
        throw ImageTooLargeException("图片超过 10 MiB 上限，已拒绝上传")
      }
      out.write(buf, 0, n)
    }
    if (total == 0) throw IllegalArgumentException("图片内容为空")
    return out.toByteArray()
  }

  fun detectDirectSubtype(bytes: ByteArray): String? {
    if (bytes.size >= 8 &&
      bytes[0] == 0x89.toByte() && bytes[1] == 0x50.toByte() && bytes[2] == 0x4E.toByte() && bytes[3] == 0x47.toByte() &&
      bytes[4] == 0x0D.toByte() && bytes[5] == 0x0A.toByte() && bytes[6] == 0x1A.toByte() && bytes[7] == 0x0A.toByte()
    ) return "png"
    if (bytes.size >= 3 &&
      bytes[0] == 0xFF.toByte() && bytes[1] == 0xD8.toByte() && bytes[2] == 0xFF.toByte()
    ) return "jpeg"
    if (bytes.size >= 6) {
      val sig = String(bytes, 0, 6, Charsets.US_ASCII)
      if (sig == "GIF87a" || sig == "GIF89a") return "gif"
    }
    if (bytes.size >= 12 &&
      String(bytes, 0, 4, Charsets.US_ASCII) == "RIFF" &&
      String(bytes, 8, 4, Charsets.US_ASCII) == "WEBP"
    ) return "webp"
    if (bytes.size >= 2 && bytes[0] == 0x42.toByte() && bytes[1] == 0x4D.toByte()) return "bmp"
    return null
  }

  fun isHeicOrHeif(bytes: ByteArray): Boolean {
    if (bytes.size < 12) return false
    if (String(bytes, 4, 4, Charsets.US_ASCII) != "ftyp") return false
    val majorBrand = String(bytes, 8, 4, Charsets.US_ASCII).lowercase()
    return majorBrand in HEIC_BRANDS
  }

  fun validateOrTranscode(
    rawBytes: ByteArray,
    heicTranscoder: ((ByteArray) -> ValidatedImage?)? = null,
    maxBytesExclusive: Int = MAX_IMAGE_BYTES_EXCLUSIVE,
  ): ValidatedImage {
    if (rawBytes.isEmpty()) throw IllegalArgumentException("图片内容为空")
    if (rawBytes.size >= maxBytesExclusive) {
      throw ImageTooLargeException("图片超过 10 MiB 上限，已拒绝上传")
    }
    detectDirectSubtype(rawBytes)?.let { subtype ->
      return ValidatedImage(subtype, rawBytes)
    }
    if (isHeicOrHeif(rawBytes)) {
      val converted = heicTranscoder?.invoke(rawBytes)
        ?: throw IllegalArgumentException("暂不支持未转码的 HEIC/HEIF 图片")
      if (converted.bytes.size >= maxBytesExclusive) {
        throw ImageTooLargeException("HEIC 转码后仍超过 10 MiB 上限，已拒绝上传")
      }
      val verifiedSubtype = detectDirectSubtype(converted.bytes)
        ?: throw IllegalArgumentException("HEIC 转码结果格式无效")
      return ValidatedImage(verifiedSubtype, converted.bytes)
    }
    throw IllegalArgumentException("不支持的图片格式（仅支持 PNG/JPEG/GIF/WebP/BMP 及 HEIC 转码）")
  }

  fun parseAndValidateDataUrl(
    dataUrl: String,
    heicTranscoder: ((ByteArray) -> ValidatedImage?)? = null,
    maxBytesExclusive: Int = MAX_IMAGE_BYTES_EXCLUSIVE,
  ): ValidatedImage {
    val match = DATA_URL_REGEX.matchEntire(dataUrl.trim())
      ?: throw IllegalArgumentException("无效的图片 Data URL")
    val cleanedB64 = match.groupValues[2].replace(Regex("\\s+"), "")
    val estimatedBytes = (cleanedB64.length * 3L) / 4L
    if (estimatedBytes >= maxBytesExclusive + 4) {
      throw ImageTooLargeException("图片超过 10 MiB 上限，已拒绝上传")
    }
    val decoded = ClipVaultCrypto.fromBase64(cleanedB64)
    return validateOrTranscode(decoded, heicTranscoder, maxBytesExclusive)
  }
}
