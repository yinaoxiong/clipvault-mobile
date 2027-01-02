package com.yinaoxiong.clipvault.nativebridge

import android.app.Activity
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.util.concurrent.atomic.AtomicReference

class ClipVaultNativeModule : Module() {
  private val pendingPickPromise = AtomicReference<Promise?>(null)
  private val pendingSafSave = AtomicReference<PendingSafSave?>(null)

  private data class PendingSafSave(
    val sourceFile: File,
    val fileName: String,
    val mime: String,
    val sha256: String,
    val promise: Promise,
  )

  private fun requireContext(): Context {
    return appContext.reactContext
      ?: throw IllegalStateException("Android application context is unavailable")
  }

  private fun storage(): AndroidKeystoreSyncStorage = AndroidKeystoreSyncStorage(requireContext())

  private fun transferManager(): NativeTransferManager = NativeTransferManager(
    storage = storage(),
    onVaultSaltRotated = {
      try {
        sendEvent("onTransferVaultChanged", mapOf("ts" to System.currentTimeMillis().toDouble()))
      } catch (_: Exception) {
        // Ignore if JS runtime is detached.
      }
    },
  )

  private fun emitTransferProgress(
    opId: String,
    direction: String,
    fileName: String,
    transferId: String?,
    transferred: Long,
    total: Long,
    status: String,
    error: String? = null,
  ) {
    try {
      val map = LinkedHashMap<String, Any>()
      map["opId"] = opId
      map["direction"] = direction
      map["fileName"] = fileName
      if (transferId != null) map["transferId"] = transferId
      map["transferredBytes"] = transferred.toDouble()
      map["totalBytes"] = total.toDouble()
      map["status"] = status
      if (error != null) map["error"] = error
      sendEvent("onTransferProgress", map)
    } catch (_: Exception) {
      // Ignore event emission errors if JS runtime is detached.
    }
  }

  override fun definition() = ModuleDefinition {
    Name("ClipVaultNative")

    Events("onTransferProgress", "onPendingSharedFiles", "onTransferVaultChanged")

    OnCreate {
      PendingTransferShareStore.setListener {
        try {
          sendEvent("onPendingSharedFiles", mapOf("ts" to System.currentTimeMillis().toDouble()))
        } catch (_: Exception) {}
      }
      PendingTransferShareStore.captureFromMainActivityIntent(appContext.currentActivity?.intent)
    }

    OnDestroy {
      PendingTransferShareStore.setListener(null)
    }

    OnNewIntent { intent ->
      PendingTransferShareStore.captureFromMainActivityIntent(intent)
    }

    OnActivityResult { _, payload ->
      val requestCode = payload.requestCode
      val resultCode = payload.resultCode
      val data = payload.data
      if (requestCode == REQ_PICK_TRANSFER_FILES) {
        val promise = pendingPickPromise.getAndSet(null) ?: return@OnActivityResult
        if (resultCode != Activity.RESULT_OK || data == null) {
          promise.resolve(emptyList<String>())
          return@OnActivityResult
        }
        val uris = LinkedHashSet<String>()
        val clip = data.clipData
        if (clip != null) {
          for (i in 0 until clip.itemCount) {
            clip.getItemAt(i)?.uri?.let { uris.add(it.toString()) }
          }
        }
        data.data?.let { uris.add(it.toString()) }
        promise.resolve(uris.toList())
        return@OnActivityResult
      }

      if (requestCode == REQ_CREATE_TRANSFER_DOCUMENT) {
        val pending = pendingSafSave.getAndSet(null) ?: return@OnActivityResult
        if (resultCode != Activity.RESULT_OK || data?.data == null) {
          pending.sourceFile.delete()
          pending.promise.resolve(
            mapOf(
              "savedUriOrPath" to "",
              "cancelled" to true,
              "fileName" to pending.fileName,
              "sha256" to pending.sha256,
            ),
          )
          return@OnActivityResult
        }
        val destUri = data.data!!
        val ctx = appContext.reactContext
        if (ctx == null) {
          pending.sourceFile.delete()
          pending.promise.reject("E_CONTEXT", "Android context unavailable", null)
          return@OnActivityResult
        }
        NativeRuntime.ioExecutor.execute {
          try {
            ctx.contentResolver.openOutputStream(destUri)?.use { out ->
              FileInputStream(pending.sourceFile).use { input ->
                input.copyTo(out, bufferSize = 64 * 1024)
              }
              out.flush()
            } ?: throw IllegalStateException("无法写入目标文件")
            pending.promise.resolve(
              mapOf(
                "savedUriOrPath" to destUri.toString(),
                "cancelled" to false,
                "fileName" to pending.fileName,
                "sha256" to pending.sha256,
              ),
            )
          } catch (e: Exception) {
            pending.promise.reject("E_SAVE", e.message ?: "保存失败", e)
          } finally {
            pending.sourceFile.delete()
          }
        }
      }
    }

    AsyncFunction("deriveVaultKey") { passphrase: String, saltBase64: String ->
      val key = ClipVaultCrypto.deriveVaultKey(passphrase, ClipVaultCrypto.fromBase64(saltBase64))
      ClipVaultCrypto.toBase64(key)
    }

    AsyncFunction("openVault") { passphrase: String, vaultJson: String ->
      val res = ClipVaultCrypto.openVault(passphrase, vaultJson)
      mapOf(
        "keyBase64" to ClipVaultCrypto.toBase64(res.key),
        "saltBase64" to res.saltBase64,
      )
    }

    AsyncFunction("decryptRemoteJson") { remotePath: String, keyBase64: String, envelopeBase64: String, maxBytes: Int ->
      ClipVaultCrypto.decodeRemoteJson(
        remotePath,
        ClipVaultCrypto.fromBase64(keyBase64),
        ClipVaultCrypto.fromBase64(envelopeBase64),
        maxBytes,
      )
    }

    AsyncFunction("decryptRemoteBytes") { remotePath: String, keyBase64: String, envelopeBase64: String ->
      val plain = ClipVaultCrypto.decodeRemoteBlob(
        remotePath,
        ClipVaultCrypto.fromBase64(keyBase64),
        ClipVaultCrypto.fromBase64(envelopeBase64),
      )
      ClipVaultCrypto.toBase64(plain)
    }

    AsyncFunction("encryptRemoteJson") { remotePath: String, keyBase64: String, jsonUtf8: String ->
      val env = ClipVaultCrypto.encodeRemoteJson(
        remotePath,
        ClipVaultCrypto.fromBase64(keyBase64),
        jsonUtf8.toByteArray(Charsets.UTF_8),
      )
      ClipVaultCrypto.toBase64(env)
    }

    AsyncFunction("encryptRemoteBytes") { remotePath: String, keyBase64: String, plainBase64: String ->
      val env = ClipVaultCrypto.encodeRemoteBlob(
        remotePath,
        ClipVaultCrypto.fromBase64(keyBase64),
        ClipVaultCrypto.fromBase64(plainBase64),
      )
      ClipVaultCrypto.toBase64(env)
    }

    AsyncFunction("blobRemotePath") { prefix: String, keyBase64: String, plainHash: String ->
      ClipVaultCrypto.blobRemotePath(prefix, ClipVaultCrypto.fromBase64(keyBase64), plainHash)
    }

    AsyncFunction("sha256Hex") { plainBase64: String ->
      ClipVaultCrypto.sha256Hex(ClipVaultCrypto.fromBase64(plainBase64))
    }

    AsyncFunction("saveSyncConfig") { configJson: String ->
      val obj = CanonicalJson.parseObject(configJson)
      val cfg = StoredSyncConfig(
        endpoint = obj.str("endpoint") ?: "",
        prefix = obj.str("prefix") ?: "",
        username = obj.str("username") ?: "",
        password = obj.str("password") ?: "",
        passphrase = obj.str("passphrase") ?: "",
      )
      require(cfg.endpoint.isNotBlank()) { "请输入 WebDAV 服务器地址" }
      require(cfg.passphrase.isNotBlank()) { "请输入同步加密主口令" }
      WebDavClient(cfg.endpoint, cfg.username, cfg.password)
      val changed = storage().saveSyncConfig(cfg)
      if (changed) NativeTransferManager.cancel(null)
      mapOf("saved" to true, "credentialsChanged" to changed)
    }

    AsyncFunction("getSyncConfig") {
      val cfg = storage().getSyncConfig() ?: return@AsyncFunction null
      CanonicalJson.encode(
        CanonicalJson.obj(
          "endpoint" to CanonicalJson.str(cfg.endpoint),
          "prefix" to CanonicalJson.str(cfg.prefix),
          "username" to CanonicalJson.str(cfg.username),
          "password" to CanonicalJson.str(cfg.password),
          "passphrase" to CanonicalJson.str(cfg.passphrase),
        ),
      )
    }

    AsyncFunction("clearSyncConfig") {
      NativeTransferManager.cancel(null)
      storage().clearSyncConfig()
    }

    AsyncFunction("getDeviceId") {
      storage().getDeviceId()
    }

    AsyncFunction("testWebDavConnection") { configJson: String ->
      val obj = CanonicalJson.parseObject(configJson)
      val endpoint = obj.str("endpoint") ?: ""
      val prefix = ClipVaultCrypto.normalizePrefix(obj.str("prefix") ?: "")
      val username = obj.str("username") ?: ""
      val password = obj.str("password") ?: ""
      val passphrase = obj.str("passphrase") ?: ""
      require(endpoint.isNotBlank()) { "请输入 WebDAV 服务器地址" }
      require(passphrase.isNotBlank()) { "请输入同步加密主口令" }

      val client = WebDavClient(endpoint, username, password)
      client.testConnection()
      val vaultBytes = client.get(ClipVaultCrypto.joinRemotePath(prefix, "vault.json"))
      if (vaultBytes != null) {
        val opened = ClipVaultCrypto.openVault(passphrase, vaultBytes.toString(Charsets.UTF_8))
        mapOf(
          "ok" to true,
          "vaultExists" to true,
          "saltBase64" to opened.saltBase64,
          "keyBase64" to ClipVaultCrypto.toBase64(opened.key),
        )
      } else {
        mapOf("ok" to true, "vaultExists" to false)
      }
    }

    AsyncFunction("sendCurrentClipboard") {
      val ctx = requireContext()
      when (val snap = ClipboardSnapshotHelper.captureOnMainThread(ctx)) {
        is ClipboardSnapshot.Empty -> mapOf("status" to "empty")
        is ClipboardSnapshot.Sensitive -> mapOf("status" to "skipped_sensitive")
        is ClipboardSnapshot.ImageUri -> {
          val rawBytes = ClipboardSnapshotHelper.readImageUriBounded(ctx, snap.uri)
          val outcome = NativeRuntime.createSender(ctx).sendImageBytes(rawBytes, "Android")
          outcomeToMap(outcome).apply { put("status", "sent") }
        }
        is ClipboardSnapshot.Text -> {
          val outcome = NativeRuntime.createSender(ctx).sendText(snap.text, "Android")
          outcomeToMap(outcome).apply { put("status", "sent") }
        }
      }
    }

    AsyncFunction("sendClipboardText") { text: String ->
      val outcome = NativeRuntime.createSender(requireContext()).sendText(text, "Android")
      outcomeToMap(outcome)
    }

    AsyncFunction("sendClipboardImageDataUrl") { dataUrl: String ->
      val outcome = NativeRuntime.createSender(requireContext()).sendImageDataUrl(dataUrl, "Android")
      outcomeToMap(outcome)
    }

    AsyncFunction("drainOutbox") {
      storage().drainOutbox()
    }

    AsyncFunction("consumeSaltChangedFlag") {
      storage().consumeSaltChangedFlag()
    }

    AsyncFunction("readLocalBlob") { hash: String ->
      storage().readLocalBlob(hash)?.toString(Charsets.UTF_8)
    }

    AsyncFunction("writeLocalBlob") { hash: String, plainUtf8: String ->
      storage().writeLocalBlob(hash, plainUtf8.toByteArray(Charsets.UTF_8))
      true
    }

    AsyncFunction("saveImageToGallery") { dataUrl: String, fileName: String ->
      MediaStoreSaver.saveDataUrlToGallery(requireContext(), dataUrl, fileName)
    }

    AsyncFunction("isClipboardSensitive") {
      val cm = requireContext().getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      ClipboardSensitivity.isSensitive(cm?.primaryClipDescription)
    }

    // ================= Encrypted File Transfer (CVF1) =================

    AsyncFunction("getTransferSoftLimitBytes") {
      storage().getTransferSoftLimitBytes().toDouble()
    }

    AsyncFunction("setTransferSoftLimitBytes") { limitBytes: Double ->
      require(limitBytes.isFinite() && limitBytes >= 0.0) { "无效的软上限数值" }
      storage().setTransferSoftLimitBytes(limitBytes.toLong())
      true
    }

    AsyncFunction("listTransfers") { forceSweep: Boolean, namespace: String, promise: Promise ->
      val mgr = transferManager()
      NativeRuntime.ioExecutor.execute {
        try {
          promise.resolve(mgr.listTransfers(forceSweep = forceSweep, namespace = namespace).map { it.toBridgeMap() })
        } catch (e: Exception) {
          promise.reject("E_LIST_TRANSFERS", e.message ?: "加载快传列表失败", e)
        }
      }
    }

    AsyncFunction("pickTransferFiles") { promise: Promise ->
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject("E_ACTIVITY", "当前界面不可用，无法打开系统文件选择器", null)
        return@AsyncFunction
      }
      if (!pendingPickPromise.compareAndSet(null, promise)) {
        promise.reject("E_BUSY", "文件选择器正在打开中", null)
        return@AsyncFunction
      }
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = "*/*"
        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
      }
      try {
        activity.startActivityForResult(intent, REQ_PICK_TRANSFER_FILES)
      } catch (e: Exception) {
        pendingPickPromise.set(null)
        promise.reject("E_PICKER", e.message ?: "无法打开文件选择器", e)
      }
    }

    AsyncFunction("uploadTransferUri") { uriString: String, allowOversize: Boolean, opId: String, namespace: String, asrHintJson: String, promise: Promise ->
      val ctx = requireContext()
      val mgr = transferManager()
      val uri = Uri.parse(uriString)
      NativeRuntime.ioExecutor.execute {
        var lastEmitMs = 0L
        var lastName = uri.lastPathSegment ?: "文件"
        try {
          val parsedHint = NativeTransferManager.parseAsrHintJson(asrHintJson)
          val meta = mgr.uploadContentUri(
            context = ctx,
            uri = uri,
            allowOversize = allowOversize,
            opId = opId,
            senderLabel = "Android",
            namespace = namespace,
            asrHint = parsedHint,
            onProgress = { fileName, done, total ->
              lastName = fileName
              val now = System.currentTimeMillis()
              if (done == 0L || done == total || now - lastEmitMs >= 120L) {
                lastEmitMs = now
                emitTransferProgress(opId, "upload", fileName, null, done, total, "running")
              }
            },
          )
          emitTransferProgress(opId, "upload", meta.name, meta.id, meta.size, meta.size, "completed")
          promise.resolve(mapOf("item" to meta.toBridgeMap()))
        } catch (e: TransferSoftLimitException) {
          emitTransferProgress(opId, "upload", e.fileName, null, 0L, e.fileSize, "cancelled")
          promise.resolve(
            mapOf(
              "softLimitExceeded" to mapOf(
                "code" to "TRANSFER_SOFT_LIMIT_EXCEEDED",
                "uriString" to uriString,
                "fileName" to e.fileName,
                "size" to e.fileSize.toDouble(),
                "limitBytes" to e.limitBytes.toDouble(),
              ),
            ),
          )
        } catch (e: Exception) {
          val cancelled = NativeTransferManager.isCancelled(opId)
          emitTransferProgress(
            opId,
            "upload",
            lastName,
            null,
            0L,
            0L,
            if (cancelled) "cancelled" else "error",
            e.message,
          )
          promise.reject(if (cancelled) "E_CANCELLED" else "E_UPLOAD", e.message ?: "上传失败", e)
        }
      }
    }

    AsyncFunction("downloadTransferToDownloads") { id: String, opId: String, namespace: String, promise: Promise ->
      val ctx = requireContext()
      val mgr = transferManager()
      NativeRuntime.ioExecutor.execute {
        var lastEmitMs = 0L
        var lastName = id
        try {
          val res = mgr.downloadToDownloads(
            context = ctx,
            id = id,
            opId = opId,
            namespace = namespace,
            onProgress = { fileName, done, total ->
              lastName = fileName
              val now = System.currentTimeMillis()
              if (done == 0L || done == total || now - lastEmitMs >= 120L) {
                lastEmitMs = now
                emitTransferProgress(opId, "download", fileName, id, done, total, "running")
              }
            },
          )
          emitTransferProgress(opId, "download", res.fileName, id, 1L, 1L, "completed")
          if (res.requiresSafFallback) {
            val activity = appContext.currentActivity
            if (activity == null) {
              File(res.savedUriOrPath).delete()
              promise.reject("E_ACTIVITY", "当前界面不可用，无法打开保存选择器", null)
              return@execute
            }
            val pending = PendingSafSave(
              sourceFile = File(res.savedUriOrPath),
              fileName = res.fileName,
              mime = res.mime,
              sha256 = res.sha256,
              promise = promise,
            )
            if (!pendingSafSave.compareAndSet(null, pending)) {
              File(res.savedUriOrPath).delete()
              promise.reject("E_BUSY", "已有保存窗口正在打开", null)
              return@execute
            }
            val createIntent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
              addCategory(Intent.CATEGORY_OPENABLE)
              type = res.mime.ifBlank { "application/octet-stream" }
              putExtra(Intent.EXTRA_TITLE, res.fileName)
            }
            activity.runOnUiThread {
              try {
                activity.startActivityForResult(createIntent, REQ_CREATE_TRANSFER_DOCUMENT)
              } catch (e: Exception) {
                pendingSafSave.set(null)
                pending.sourceFile.delete()
                promise.reject("E_SAF", e.message ?: "无法打开系统保存对话框", e)
              }
            }
          } else {
            promise.resolve(
              mapOf(
                "savedUriOrPath" to res.savedUriOrPath,
                "cancelled" to false,
                "fileName" to res.fileName,
                "sha256" to res.sha256,
              ),
            )
          }
        } catch (e: Exception) {
          val cancelled = NativeTransferManager.isCancelled(opId)
          emitTransferProgress(
            opId,
            "download",
            lastName,
            id,
            0L,
            0L,
            if (cancelled) "cancelled" else "error",
            e.message,
          )
          promise.reject(if (cancelled) "E_CANCELLED" else "E_DOWNLOAD", e.message ?: "下载失败", e)
        }
      }
    }

    AsyncFunction("openTransferFile") { id: String, opId: String, namespace: String, promise: Promise ->
      val ctx = requireContext()
      val mgr = transferManager()
      NativeRuntime.ioExecutor.execute {
        var lastEmitMs = 0L
        var lastName = id
        try {
          val (file, meta) = mgr.downloadForOpen(
            context = ctx,
            id = id,
            opId = opId,
            namespace = namespace,
            onProgress = { fileName, done, total ->
              lastName = fileName
              val now = System.currentTimeMillis()
              if (done == 0L || done == total || now - lastEmitMs >= 120L) {
                lastEmitMs = now
                emitTransferProgress(opId, "download", fileName, id, done, total, "running")
              }
            },
          )
          if (NativeTransferManager.isCancelled(opId)) {
            emitTransferProgress(opId, "download", meta.name, meta.id, 0L, meta.size, "cancelled")
            promise.reject("E_CANCELLED", "已取消打开文件", null)
            return@execute
          }
          emitTransferProgress(opId, "download", meta.name, meta.id, meta.size, meta.size, "completed")
          val authority = "${ctx.packageName}.transfer.fileprovider"
          val contentUri = FileProvider.getUriForFile(ctx, authority, file)
          val viewIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(contentUri, meta.mime.ifBlank { "application/octet-stream" })
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          val chooser = Intent.createChooser(viewIntent, "打开 ${meta.name}").apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          ctx.startActivity(chooser)
          promise.resolve(mapOf("opened" to true, "fileName" to meta.name))
        } catch (e: Exception) {
          val cancelled = NativeTransferManager.isCancelled(opId)
          emitTransferProgress(
            opId,
            "download",
            lastName,
            id,
            0L,
            0L,
            if (cancelled) "cancelled" else "error",
            e.message,
          )
          promise.reject(if (cancelled) "E_CANCELLED" else "E_OPEN", e.message ?: "打开文件失败", e)
        }
      }
    }

    AsyncFunction("deleteTransfer") { id: String, namespace: String, promise: Promise ->
      val cacheDir = requireContext().cacheDir
      val mgr = transferManager()
      NativeRuntime.ioExecutor.execute {
        try {
          mgr.deleteTransfer(id, cacheDir, namespace)
          promise.resolve(true)
        } catch (e: Exception) {
          promise.reject("E_DELETE", e.message ?: "删除失败", e)
        }
      }
    }

    AsyncFunction("cancelTransfer") { opId: String? ->
      NativeTransferManager.cancel(opId)
      true
    }

    AsyncFunction("drainPendingSharedFiles") {
      PendingTransferShareStore.captureFromMainActivityIntent(appContext.currentActivity?.intent)
      PendingTransferShareStore.drain().map { item ->
        val map = LinkedHashMap<String, Any>()
        map["uriString"] = item.uriString
        map["namespace"] = item.namespace
        if (item.mimeType != null) map["mimeType"] = item.mimeType
        map
      }
    }
  }

  private fun outcomeToMap(outcome: SendOutcome): LinkedHashMap<String, Any> {
    val map = LinkedHashMap<String, Any>()
    map["id"] = outcome.id
    map["contentHash"] = outcome.contentHash
    map["kind"] = outcome.kind
    map["preview"] = outcome.preview
    map["updatedAt"] = outcome.updatedAt.toDouble()
    map["shardPath"] = outcome.shardPath
    map["manifestPath"] = outcome.manifestPath
    if (outcome.blobPath != null) map["blobPath"] = outcome.blobPath
    map["saltChanged"] = outcome.saltChanged
    return map
  }

  companion object {
    private const val REQ_PICK_TRANSFER_FILES = 41021
    private const val REQ_CREATE_TRANSFER_DOCUMENT = 41022
  }
}
