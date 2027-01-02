package com.yinaoxiong.clipvault.nativebridge

import android.app.Activity
import android.content.ClipData
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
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
 * Translucent Android Share Sheet receiver (ACTION_SEND & ACTION_SEND_MULTIPLE for any MIME type).
 * Routing rules:
 * - Sensitive ClipData (EXTRA_IS_SENSITIVE) -> skip immediately.
 * - ACTION_SEND_MULTIPLE -> always forward to MainActivity File Transfer tab with ClipData URI grants BEFORE finish().
 * - ACTION_SEND with EXTRA_STREAM (or ClipData URI without EXTRA_TEXT):
 *   - image MIME type strictly < 10 MiB -> fast translucent clipboard upload via NativeSender.
 *   - image >= 10 MiB (ImageTooLargeException) or any non-image file (including .txt text/plain files)
 *     -> forward to MainActivity File Transfer tab BEFORE finish() while keeping URI read grants intact.
 * - ACTION_SEND with pure EXTRA_TEXT -> fast translucent clipboard text upload via NativeSender.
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
    if (intent == null) {
      NativeRuntime.toast(appContext, "暂不支持该分享类型")
      return false
    }
    if (ClipboardSensitivity.isSensitive(intent.clipData?.description)) {
      NativeRuntime.toast(appContext, "已跳过敏感内容（不上传云端）")
      return false
    }

    val streamUris = PendingTransferShareStore.extractStreamUris(intent)
    val shareNamespace = PendingTransferShareStore.resolveShareNamespace(intent.component?.className)
    if (shareNamespace == NativeTransferManager.ASR_INBOX_NAMESPACE) {
      if (streamUris.isEmpty()) {
        NativeRuntime.toast(appContext, "请分享音频文件到「发去转写」")
        return false
      }
      forwardToTransfer(streamUris, intent.type, shareNamespace)
      return false
    }

    val hasExtraStream = PendingTransferShareStore.hasExtraStream(intent)
    val rawExtraText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
    val hasExtraText = !rawExtraText.isNullOrEmpty()

    val target = PendingTransferShareStore.classifySharePayload(
      action = intent.action,
      mimeType = intent.type,
      hasExtraText = hasExtraText,
      streamUriCount = streamUris.size,
      hasExtraStream = hasExtraStream,
    )

    return when (target) {
      ShareRouteTarget.FILE_TRANSFER -> {
        forwardToTransfer(streamUris, intent.type, NativeTransferManager.DEFAULT_NAMESPACE)
        false
      }

      ShareRouteTarget.CLIPBOARD_IMAGE_CHECK_SIZE -> {
        val uri = streamUris.firstOrNull()
        if (uri == null) {
          NativeRuntime.toast(appContext, "未读取到分享图片")
          return false
        }
        // Read full stream bytes off main thread BEFORE finish() so transient URI read grants stay valid.
        // If >= 10 MiB (ImageTooLargeException), escalate to File Transfer BEFORE finishing this Activity.
        NativeRuntime.ioExecutor.execute {
          var rawBytes: ByteArray? = null
          var escalateToTransfer = false
          try {
            rawBytes = contentResolver.openInputStream(uri)?.use { stream ->
              ImageValidator.readStreamBounded(stream)
            } ?: throw IllegalArgumentException("无法读取分享图片内容")
          } catch (_: ImageValidator.ImageTooLargeException) {
            escalateToTransfer = true
          } catch (e: Exception) {
            NativeRuntime.toast(appContext, "图片发送失败: ${e.message ?: "无法读取图片"}")
          }

          NativeRuntime.mainHandler.post {
            if (escalateToTransfer) {
              try {
                forwardToTransfer(listOf(uri), intent.type, NativeTransferManager.DEFAULT_NAMESPACE)
              } catch (e: Exception) {
                NativeRuntime.toast(appContext, "转入文件快传失败: ${e.message ?: "未知错误"}")
              }
            }
            finish()
          }

          if (rawBytes != null) {
            val bytesToSend = rawBytes
            NativeRuntime.uploadExecutor.execute {
              try {
                NativeRuntime.createSender(appContext).sendImageBytes(bytesToSend, "Android 分享")
                NativeRuntime.toast(appContext, "已加密发送图片到 ClipVault")
              } catch (e: Exception) {
                NativeRuntime.toast(appContext, "图片发送失败: ${e.message ?: "网络或配置异常"}")
              }
            }
          }
        }
        true
      }

      ShareRouteTarget.CLIPBOARD_TEXT -> {
        val sharedText = rawExtraText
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
        false
      }

      ShareRouteTarget.UNSUPPORTED -> {
        // Last fallback: some apps share text only in EXTRA_SUBJECT / ClipData without EXTRA_TEXT
        val fallbackText = extractClipText(intent.clipData) ?: intent.getStringExtra(Intent.EXTRA_SUBJECT)
        if (intent.action == Intent.ACTION_SEND && !fallbackText.isNullOrEmpty() && streamUris.isEmpty()) {
          NativeRuntime.uploadExecutor.execute {
            try {
              NativeRuntime.createSender(appContext).sendText(fallbackText, "Android 分享")
              NativeRuntime.toast(appContext, "已加密发送到 ClipVault")
            } catch (e: Exception) {
              NativeRuntime.toast(appContext, "发送失败: ${e.message ?: "网络或配置异常"}")
            }
          }
          return false
        }
        NativeRuntime.toast(appContext, "暂不支持该分享类型")
        false
      }
    }
  }

  private fun forwardToTransfer(
    uris: List<Uri>,
    mimeType: String?,
    namespace: String = NativeTransferManager.DEFAULT_NAMESPACE,
  ) {
    if (uris.isEmpty()) {
      NativeRuntime.toast(applicationContext, "未读取到可传输的文件")
      return
    }
    val component = packageManager.getLaunchIntentForPackage(packageName)?.component
      ?: ComponentName(packageName, "$packageName.MainActivity")
    val launch = Intent(PendingTransferShareStore.ACTION_CLIPVAULT_TRANSFER_SHARE).apply {
      setComponent(component)
      putStringArrayListExtra(
        PendingTransferShareStore.EXTRA_TRANSFER_URIS,
        ArrayList(uris.map { it.toString() }),
      )
      putExtra(
        PendingTransferShareStore.EXTRA_TRANSFER_NAMESPACE,
        NativeTransferManager.normalizeNamespace(namespace),
      )
      if (!mimeType.isNullOrBlank()) {
        putExtra(PendingTransferShareStore.EXTRA_TRANSFER_MIME, mimeType)
      }
      val clip = ClipData.newRawUri("ClipVault Transfer", uris[0])
      for (i in 1 until uris.size) {
        clip.addItem(ClipData.Item(uris[i]))
      }
      clipData = clip
      addFlags(
        Intent.FLAG_GRANT_READ_URI_PERMISSION or
          Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_CLEAR_TOP or
          Intent.FLAG_ACTIVITY_SINGLE_TOP,
      )
    }
    startActivity(launch)
  }

  private fun extractClipText(clipData: ClipData?): String? {
    if (clipData == null || clipData.itemCount <= 0) return null
    return clipData.getItemAt(0)?.coerceToText(this)?.toString()
  }
}
