package com.yinaoxiong.clipvault.nativebridge

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.os.Looper
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Atomic single-snapshot Android clipboard capture shared by both the in-app "发剪贴板" button
 * and the Quick Settings Tile Activity.
 * - Reads primaryClip ONCE so EXTRA_IS_SENSITIVE is checked against the exact same ClipData
 * - Streams image URIs directly through ImageValidator.readStreamBounded (< 10 MiB before any decode)
 */
internal sealed class ClipboardSnapshot {
  data object Empty : ClipboardSnapshot()
  data object Sensitive : ClipboardSnapshot()
  data class ImageUri(val uri: Uri) : ClipboardSnapshot()
  data class Text(val text: String) : ClipboardSnapshot()
}

internal object ClipboardSnapshotHelper {
  fun inspectClipData(context: Context, clip: ClipData?): ClipboardSnapshot {
    if (clip == null || clip.itemCount <= 0) return ClipboardSnapshot.Empty
    if (ClipboardSensitivity.isSensitive(clip.description)) return ClipboardSnapshot.Sensitive

    val item = clip.getItemAt(0)
    val uri = item.uri
    if (uri != null) {
      val mime = context.contentResolver.getType(uri) ?: ""
      if (mime.startsWith("image/")) {
        return ClipboardSnapshot.ImageUri(uri)
      }
    }

    val text = item.coerceToText(context)?.toString()
    return if (text.isNullOrEmpty()) ClipboardSnapshot.Empty else ClipboardSnapshot.Text(text)
  }

  fun captureOnMainThread(context: Context): ClipboardSnapshot {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      return inspectClipData(context, cm?.primaryClip)
    }
    val resultRef = AtomicReference<ClipboardSnapshot>(ClipboardSnapshot.Empty)
    val errorRef = AtomicReference<Throwable?>(null)
    val latch = CountDownLatch(1)
    NativeRuntime.mainHandler.post {
      try {
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        resultRef.set(inspectClipData(context, cm?.primaryClip))
      } catch (t: Throwable) {
        errorRef.set(t)
      } finally {
        latch.countDown()
      }
    }
    if (!latch.await(5, TimeUnit.SECONDS)) {
      throw IllegalStateException("读取系统剪贴板超时")
    }
    errorRef.get()?.let { throw RuntimeException(it.message ?: "读取系统剪贴板失败", it) }
    return resultRef.get()
  }

  fun readImageUriBounded(context: Context, uri: Uri): ByteArray {
    return context.contentResolver.openInputStream(uri)?.use { stream ->
      ImageValidator.readStreamBounded(stream)
    } ?: throw IllegalArgumentException("无法读取剪贴板图片")
  }
}
