package com.yinaoxiong.clipvault.nativebridge

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import java.util.concurrent.Executors

internal object NativeRuntime {
  val uploadExecutor = Executors.newSingleThreadExecutor()
  val ioExecutor = Executors.newCachedThreadPool()
  val mainHandler = Handler(Looper.getMainLooper())

  fun toast(appContext: Context, message: String) {
    mainHandler.post {
      Toast.makeText(appContext, message, Toast.LENGTH_SHORT).show()
    }
  }

  fun createSender(appContext: Context): NativeSender {
    val storage = AndroidKeystoreSyncStorage(appContext)
    return NativeSender(
      storage = storage,
      heicTranscoder = MediaStoreSaver.androidHeicTranscoder(),
    )
  }
}

/**
 * Translucent Android Share Sheet receiver (ACTION_SEND: text/plain and image MIME types).
 * - Checks EXTRA_IS_SENSITIVE on attached ClipData before reading/uploading.
 * - Reads EXTRA_STREAM bytes off the main thread (bounded < 10 MiB) while keeping this Activity
 *   alive so temporary URI read grants never expire early, then finishes and uploads via NativeSender.
 */
class ShareReceiverActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val appContext = applicationContext
    var deferFinish = false
    try {
      deferFinish = handleIntent(intent, appContext)
    } catch (e: Exception) {
      NativeRuntime.toast(appContext, "发送失败: ${e.message ?: "未知错误"}")
    } finally {
      if (!deferFinish) finish()
    }
  }

  private fun handleIntent(intent: Intent?, appContext: Context): Boolean {
    if (intent?.action != Intent.ACTION_SEND) {
      NativeRuntime.toast(appContext, "暂不支持该分享类型")
      return false
    }
    if (ClipboardSensitivity.isSensitive(intent.clipData?.description)) {
      NativeRuntime.toast(appContext, "已跳过敏感内容（不上传云端）")
      return false
    }
    val type = intent.type ?: ""
    if (type.startsWith("image/")) {
      val uri: Uri? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
      } else {
        @Suppress("DEPRECATION")
        intent.getParcelableExtra(Intent.EXTRA_STREAM)
      }
      if (uri == null) {
        NativeRuntime.toast(appContext, "未读取到分享图片")
        return false
      }
      // Read full stream bytes off main thread BEFORE finish() so transient URI read grant stays valid.
      NativeRuntime.ioExecutor.execute {
        val rawBytes = try {
          contentResolver.openInputStream(uri)?.use { stream ->
            ImageValidator.readStreamBounded(stream)
          } ?: throw IllegalArgumentException("无法读取分享图片内容")
        } catch (e: Exception) {
          NativeRuntime.toast(appContext, "图片发送失败: ${e.message ?: "无法读取图片"}")
          null
        } finally {
          NativeRuntime.mainHandler.post { finish() }
        }
        if (rawBytes != null) {
          NativeRuntime.uploadExecutor.execute {
            try {
              NativeRuntime.createSender(appContext).sendImageBytes(rawBytes, "Android 分享")
              NativeRuntime.toast(appContext, "已加密发送图片到 ClipVault")
            } catch (e: Exception) {
              NativeRuntime.toast(appContext, "图片发送失败: ${e.message ?: "网络或配置异常"}")
            }
          }
        }
      }
      return true
    }

    val sharedText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
      ?: extractClipText(intent.clipData)
      ?: intent.getStringExtra(Intent.EXTRA_SUBJECT)
    if (sharedText.isNullOrEmpty()) {
      NativeRuntime.toast(appContext, "未读取到可发送的文本内容")
      return false
    }

    NativeRuntime.uploadExecutor.execute {
      try {
        NativeRuntime.createSender(appContext).sendText(sharedText, "Android 分享")
        NativeRuntime.toast(appContext, "已加密发送到 ClipVault")
      } catch (e: Exception) {
        NativeRuntime.toast(appContext, "发送失败: ${e.message ?: "网络或配置异常"}")
      }
    }
    return false
  }

  private fun extractClipText(clipData: ClipData?): String? {
    if (clipData == null || clipData.itemCount <= 0) return null
    return clipData.getItemAt(0)?.coerceToText(this)?.toString()
  }
}
