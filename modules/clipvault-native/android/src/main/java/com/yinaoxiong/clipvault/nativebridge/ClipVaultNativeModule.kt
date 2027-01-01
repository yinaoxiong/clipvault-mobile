package com.yinaoxiong.clipvault.nativebridge

import android.content.ClipboardManager
import android.content.Context
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class ClipVaultNativeModule : Module() {
  private fun requireContext(): Context {
    return appContext.reactContext
      ?: throw IllegalStateException("Android application context is unavailable")
  }

  private fun storage(): AndroidKeystoreSyncStorage = AndroidKeystoreSyncStorage(requireContext())

  override fun definition() = ModuleDefinition {
    Name("ClipVaultNative")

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
      // Validate endpoint & HTTPS policy eagerly before saving
      WebDavClient(cfg.endpoint, cfg.username, cfg.password)
      val changed = storage().saveSyncConfig(cfg)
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
}
