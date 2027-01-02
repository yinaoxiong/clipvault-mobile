package com.yinaoxiong.clipvault.nativebridge

import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.os.Build

data class PendingSharedFile(
  val uriString: String,
  val mimeType: String? = null,
  val namespace: String = NativeTransferManager.DEFAULT_NAMESPACE,
)

enum class ShareRouteTarget {
  CLIPBOARD_TEXT,
  CLIPBOARD_IMAGE_CHECK_SIZE,
  FILE_TRANSFER,
  UNSUPPORTED,
}

/**
 * Public process-wide pending shared-file queue & pure intent router.
 * Kept explicitly `public` (never `internal`) so `:app`'s MainActivity.kt (injected by
 * plugins/withClipVaultAndroid.js `withMainActivity`) can enqueue shared file URIs across
 * Gradle modules during cold start and warm `onNewIntent` before React Native finishes mounting.
 */
object PendingTransferShareStore {
  const val ACTION_CLIPVAULT_TRANSFER_SHARE = "com.yinaoxiong.clipvault.action.TRANSFER_SHARE"
  const val EXTRA_TRANSFER_URIS = "com.yinaoxiong.clipvault.extra.TRANSFER_URIS"
  const val EXTRA_TRANSFER_MIME = "com.yinaoxiong.clipvault.extra.TRANSFER_MIME"
  const val EXTRA_TRANSFER_NAMESPACE = "com.yinaoxiong.clipvault.extra.TRANSFER_NAMESPACE"
  const val ASR_SHARE_ALIAS_SUFFIX = ".AsrInboxShareActivity"

  private val lock = Any()
  private val queue = ArrayDeque<PendingSharedFile>()
  @Volatile
  private var listener: (() -> Unit)? = null

  fun setListener(cb: (() -> Unit)?) {
    listener = cb
  }

  /**
   * Explicitly maps the Android Share Sheet component to its target namespace.
   * Audio files shared to the regular "发送到 ClipVault" target ALWAYS stay in `transfers`;
   * ONLY explicit selection of the "发去转写 (ClipVault)" alias targets `inbox/asr`.
   */
  fun resolveShareNamespace(componentClassName: String?): String {
    return if (componentClassName?.endsWith(ASR_SHARE_ALIAS_SUFFIX) == true) {
      NativeTransferManager.ASR_INBOX_NAMESPACE
    } else {
      NativeTransferManager.DEFAULT_NAMESPACE
    }
  }

  /**
   * Pure routing classifier shared by ShareReceiverActivity and JVM unit tests:
   * - ACTION_SEND_MULTIPLE -> always FILE_TRANSFER (including multiple images or .txt files)
   * - ACTION_SEND with stream URI and NO EXTRA_TEXT:
   *     - image MIME type -> CLIPBOARD_IMAGE_CHECK_SIZE (checked strictly < 10 MiB; >= 10 MiB escalates to FILE_TRANSFER)
   *     - anything else (including text/plain .txt/.log/.md file attachments) -> FILE_TRANSFER
   * - ACTION_SEND with EXTRA_TEXT (and no stream URI) -> CLIPBOARD_TEXT
   */
  fun classifySharePayload(
    action: String?,
    mimeType: String?,
    hasExtraText: Boolean,
    streamUriCount: Int,
    hasExtraStream: Boolean = streamUriCount > 0,
  ): ShareRouteTarget {
    if (action == Intent.ACTION_SEND_MULTIPLE) {
      return if (streamUriCount > 0) ShareRouteTarget.FILE_TRANSFER else ShareRouteTarget.UNSUPPORTED
    }
    if (action != Intent.ACTION_SEND) return ShareRouteTarget.UNSUPPORTED
    val mime = (mimeType ?: "").lowercase()
    if (hasExtraStream && streamUriCount > 0) {
      return if (mime.startsWith("image/")) {
        ShareRouteTarget.CLIPBOARD_IMAGE_CHECK_SIZE
      } else {
        ShareRouteTarget.FILE_TRANSFER
      }
    }
    if (hasExtraText) return ShareRouteTarget.CLIPBOARD_TEXT
    if (streamUriCount > 0) {
      return if (mime.startsWith("image/")) {
        ShareRouteTarget.CLIPBOARD_IMAGE_CHECK_SIZE
      } else {
        ShareRouteTarget.FILE_TRANSFER
      }
    }
    return ShareRouteTarget.UNSUPPORTED
  }

  fun hasExtraStream(intent: Intent): Boolean {
    return if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
      val list = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
      } else {
        @Suppress("DEPRECATION")
        intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
      }
      !list.isNullOrEmpty()
    } else {
      val single = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
      } else {
        @Suppress("DEPRECATION")
        intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
      }
      single != null
    }
  }

  fun captureFromMainActivityIntent(intent: Intent?): Boolean {
    if (intent == null || intent.action != ACTION_CLIPVAULT_TRANSFER_SHARE) return false
    val mime = intent.getStringExtra(EXTRA_TRANSFER_MIME)
    val namespace = try {
      NativeTransferManager.normalizeNamespace(intent.getStringExtra(EXTRA_TRANSFER_NAMESPACE))
    } catch (_: Exception) {
      NativeTransferManager.DEFAULT_NAMESPACE
    }
    val uris = LinkedHashSet<String>()
    val listExtra = intent.getStringArrayListExtra(EXTRA_TRANSFER_URIS)
    if (listExtra != null) {
      for (s in listExtra) {
        if (!s.isNullOrBlank()) uris.add(s)
      }
    }
    val clip: ClipData? = intent.clipData
    if (clip != null) {
      for (i in 0 until clip.itemCount) {
        val u: Uri? = clip.getItemAt(i)?.uri
        if (u != null) uris.add(u.toString())
      }
    }
    if (uris.isEmpty()) return false
    // Clear action so Android config changes / activity recreations do not re-enqueue the same intent.
    intent.action = Intent.ACTION_MAIN
    intent.removeExtra(EXTRA_TRANSFER_URIS)
    intent.removeExtra(EXTRA_TRANSFER_NAMESPACE)
    enqueue(uris.map { PendingSharedFile(uriString = it, mimeType = mime, namespace = namespace) })
    return true
  }

  fun enqueue(items: List<PendingSharedFile>) {
    if (items.isEmpty()) return
    synchronized(lock) {
      for (item in items) queue.addLast(item)
    }
    listener?.invoke()
  }

  fun drain(): List<PendingSharedFile> = synchronized(lock) {
    if (queue.isEmpty()) return emptyList()
    val out = queue.toList()
    queue.clear()
    out
  }

  fun clearForTest() = synchronized(lock) {
    queue.clear()
    listener = null
  }

  fun extractStreamUris(intent: Intent): List<Uri> {
    val result = LinkedHashSet<Uri>()
    if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
      val list = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
      } else {
        @Suppress("DEPRECATION")
        intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
      }
      if (list != null) {
        for (u in list) if (u != null) result.add(u)
      }
    } else {
      val single = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
      } else {
        @Suppress("DEPRECATION")
        intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
      }
      if (single != null) result.add(single)
    }
    val clip = intent.clipData
    if (clip != null) {
      for (i in 0 until clip.itemCount) {
        val u = clip.getItemAt(i)?.uri
        if (u != null) result.add(u)
      }
    }
    return result.toList()
  }
}
