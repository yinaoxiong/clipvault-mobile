package com.yinaoxiong.clipvault.nativebridge

import android.content.ContentValues
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import java.io.ByteArrayOutputStream

/**
 * Zero-permission image save to the Android system gallery via MediaStore (API 29+).
 * Eliminates expo-media-library and READ_MEDIA_IMAGES / READ_EXTERNAL_STORAGE permissions.
 */
object MediaStoreSaver {
  fun saveDataUrlToGallery(context: Context, dataUrl: String, requestedName: String): String {
    val validated = ImageValidator.parseAndValidateDataUrl(dataUrl, androidHeicTranscoder())
    val ext = when (validated.mimeSubtype.lowercase()) {
      "jpeg", "jpg" -> "jpg"
      "png" -> "png"
      "gif" -> "gif"
      "webp" -> "webp"
      "bmp" -> "bmp"
      else -> "png"
    }
    val mime = when (ext) {
      "jpg" -> "image/jpeg"
      "png" -> "image/png"
      "gif" -> "image/gif"
      "webp" -> "image/webp"
      "bmp" -> "image/bmp"
      else -> "image/png"
    }
    val safeStem = requestedName
      .replace(Regex("[^A-Za-z0-9._-]"), "_")
      .trim('_')
      .ifEmpty { "clipvault_${System.currentTimeMillis()}" }
      .removeSuffix(".$ext")
    val displayName = "$safeStem.$ext"

    val resolver = context.applicationContext.contentResolver
    val values = ContentValues().apply {
      put(MediaStore.Images.Media.DISPLAY_NAME, displayName)
      put(MediaStore.Images.Media.MIME_TYPE, mime)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        put(MediaStore.Images.Media.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/ClipVault")
        put(MediaStore.Images.Media.IS_PENDING, 1)
      }
    }

    val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
      ?: throw IllegalStateException("无法写入系统相册")
    try {
      resolver.openOutputStream(uri)?.use { out ->
        out.write(validated.bytes)
        out.flush()
      } ?: throw IllegalStateException("无法打开相册写入流")

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val done = ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }
        resolver.update(uri, done, null, null)
      }
      return uri.toString()
    } catch (e: Exception) {
      resolver.delete(uri, null, null)
      throw e
    }
  }

  fun androidHeicTranscoder(): (ByteArray) -> ImageValidator.ValidatedImage? = { raw ->
    val bitmap = BitmapFactory.decodeByteArray(raw, 0, raw.size)
    if (bitmap == null) {
      null
    } else {
      try {
        val out = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, 90, out)
        ImageValidator.ValidatedImage("jpeg", out.toByteArray())
      } finally {
        bitmap.recycle()
      }
    }
  }
}
