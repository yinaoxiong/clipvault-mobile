package com.yinaoxiong.clipvault.nativebridge

import android.app.Activity
import android.app.PendingIntent
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import java.util.concurrent.atomic.AtomicBoolean

internal object ClipboardSensitivity {
  private const val LEGACY_IS_SENSITIVE_EXTRA = "android.content.extra.IS_SENSITIVE"

  fun isSensitive(description: ClipDescription?): Boolean {
    val extras = description?.extras ?: return false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      if (extras.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false)) return true
    }
    return extras.getBoolean(LEGACY_IS_SENSITIVE_EXTRA, false)
  }
}

/**
 * Android Quick Settings Tile ("发到 ClipVault").
 * Uses unlockAndRun + API 34+ startActivityAndCollapse(PendingIntent) (fallback for API 29-33)
 * to launch a translucent foreground Activity without booting the React Native JS engine.
 */
class ClipVaultQuickTileService : TileService() {
  override fun onStartListening() {
    super.onStartListening()
    qsTile?.let { tile ->
      tile.state = Tile.STATE_INACTIVE
      tile.label = "发到 ClipVault"
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        tile.subtitle = "点一下快传"
      }
      tile.updateTile()
    }
  }

  override fun onClick() {
    super.onClick()
    val launch = Runnable {
      val intent = Intent(this, QuickSendClipboardActivity::class.java).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        val pendingIntent = PendingIntent.getActivity(
          this,
          1001,
          intent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        startActivityAndCollapse(pendingIntent)
      } else {
        @Suppress("DEPRECATION")
        startActivityAndCollapse(intent)
      }
    }
    if (isLocked) {
      unlockAndRun(launch)
    } else {
      launch.run()
    }
  }
}

/**
 * Translucent foreground Activity (MUST use Theme.Translucent.NoTitleBar, never Theme.NoDisplay)
 * so Android 10-15 grants input focus and allows reading ClipboardManager.primaryClip inside
 * onWindowFocusChanged(hasFocus = true). Reads image URIs off the main thread while keeping
 * this translucent Activity alive until bytes are captured, then finishes immediately.
 */
class QuickSendClipboardActivity : Activity() {
  private val handled = AtomicBoolean(false)

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (!hasFocus || !handled.compareAndSet(false, true)) return
    val appContext = applicationContext
    NativeRuntime.mainHandler.post {
      val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      when (val snap = ClipboardSnapshotHelper.inspectClipData(this, cm?.primaryClip)) {
        is ClipboardSnapshot.Empty -> {
          NativeRuntime.toast(appContext, "当前手机剪贴板为空")
          finish()
        }
        is ClipboardSnapshot.Sensitive -> {
          NativeRuntime.toast(appContext, "已跳过敏感剪贴板内容（不上传云端）")
          finish()
        }
        is ClipboardSnapshot.ImageUri -> {
          // Read bounded bytes off main thread BEFORE finish() so transient URI grant remains valid
          NativeRuntime.ioExecutor.execute {
            val rawBytes = try {
              ClipboardSnapshotHelper.readImageUriBounded(this@QuickSendClipboardActivity, snap.uri)
            } catch (e: Exception) {
              NativeRuntime.toast(appContext, "图片快传失败: ${e.message ?: "无法读取图片"}")
              null
            } finally {
              NativeRuntime.mainHandler.post { finish() }
            }
            if (rawBytes != null) {
              NativeRuntime.uploadExecutor.execute {
                try {
                  NativeRuntime.createSender(appContext).sendImageBytes(rawBytes, "Android 快捷磁贴")
                  NativeRuntime.toast(appContext, "⚡ 已加密发送图片到 ClipVault")
                } catch (e: Exception) {
                  NativeRuntime.toast(appContext, "图片快传失败: ${e.message ?: "网络或配置异常"}")
                }
              }
            }
          }
        }
        is ClipboardSnapshot.Text -> {
          finish()
          NativeRuntime.uploadExecutor.execute {
            try {
              NativeRuntime.createSender(appContext).sendText(snap.text, "Android 快捷磁贴")
              NativeRuntime.toast(appContext, "⚡ 已加密发送到 ClipVault")
            } catch (e: Exception) {
              NativeRuntime.toast(appContext, "快传失败: ${e.message ?: "网络或配置异常"}")
            }
          }
        }
      }
    }
  }
}
