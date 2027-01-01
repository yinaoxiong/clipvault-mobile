package com.yinaoxiong.clipvault.nativebridge

import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.net.URLDecoder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.AEADBadTagException

class ClipVaultNativeTest {

  private class InMemorySyncStateStorage(
    private val fixedDeviceId: String = "android-kotlin-test-01",
  ) : SyncStateStorage {
    private var config: StoredSyncConfig? = null
    private var cachedKey: CachedVaultKey? = null
    private val seq = AtomicLong(0)
    private val lastUpload = AtomicLong(0)
    private val pendingByScope = LinkedHashMap<String, MutableList<String>>()
    private val outbox = mutableListOf<String>()
    private val blobs = ConcurrentHashMap<String, ByteArray>()
    private val saltChanged = AtomicBoolean(false)

    override fun getDeviceId(): String = fixedDeviceId
    override fun getSyncConfig(): StoredSyncConfig? = config
    override fun saveSyncConfig(config: StoredSyncConfig): Boolean {
      val changed = this.config?.keyScopeId() != config.keyScopeId()
      this.config = config
      if (changed) {
        cachedKey = null
        saltChanged.set(true)
      }
      return changed
    }
    override fun clearSyncConfig() {
      config = null
      cachedKey = null
      synchronized(pendingByScope) { pendingByScope.clear() }
      saltChanged.set(true)
    }
    override fun getCachedVaultKey(): CachedVaultKey? = cachedKey
    override fun saveCachedVaultKey(cached: CachedVaultKey) { cachedKey = cached }
    override fun clearCachedVaultKey() { cachedKey = null }
    override fun nextSeq(): Long = seq.incrementAndGet()
    override fun getLastUpload(): Long = lastUpload.get()
    override fun setLastUpload(timestampMs: Long) {
      lastUpload.updateAndGet { prev -> maxOf(prev, timestampMs) }
    }
    override fun getPendingShards(scopeKey: String): List<String> = synchronized(pendingByScope) {
      pendingByScope[scopeKey]?.toList() ?: emptyList()
    }
    override fun addPendingShard(scopeKey: String, path: String) {
      synchronized(pendingByScope) {
        val list = pendingByScope.getOrPut(scopeKey) { mutableListOf() }
        if (!list.contains(path)) list.add(path)
      }
    }
    override fun clearPendingShards(scopeKey: String, paths: Collection<String>) {
      synchronized(pendingByScope) {
        val list = pendingByScope[scopeKey] ?: return
        list.removeAll(paths.toSet())
        if (list.isEmpty()) pendingByScope.remove(scopeKey)
      }
    }
    override fun appendOutbox(lightweightClipJson: String) {
      synchronized(outbox) {
        outbox.add(lightweightClipJson)
      }
    }
    override fun drainOutbox(): List<String> = synchronized(outbox) {
      val copy = outbox.toList()
      outbox.clear()
      copy
    }
    override fun markSaltChanged() { saltChanged.set(true) }
    override fun consumeSaltChangedFlag(): Boolean = saltChanged.getAndSet(false)
    override fun writeLocalBlob(hash: String, plainUtf8: ByteArray) { blobs[hash] = plainUtf8 }
    override fun readLocalBlob(hash: String): ByteArray? = blobs[hash]
  }

  private class InMemoryWebDavServer(
    private val expectedUser: String = "test",
    private val expectedPass: String = "secret",
    private val failManifestGetWith500: AtomicBoolean = AtomicBoolean(false),
    private val failManifestPutWith500: AtomicBoolean = AtomicBoolean(false),
  ) {
    val files = ConcurrentHashMap<String, ByteArray>()
    val dirs = ConcurrentHashMap.newKeySet<String>().apply { add("") }
    val putCount = AtomicInteger(0)
    val server = MockWebServer()
    private val expectedAuth = "Basic " + ClipVaultCrypto.toBase64("$expectedUser:$expectedPass".toByteArray(Charsets.UTF_8))

    init {
      server.dispatcher = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse {
          if (request.getHeader("Authorization") != expectedAuth) {
            return MockResponse().setResponseCode(403)
          }
          val rawPath = request.path?.substringBefore('?') ?: "/"
          if (!rawPath.startsWith("/dav")) return MockResponse().setResponseCode(404)
          val key = URLDecoder.decode(rawPath.removePrefix("/dav"), "UTF-8").trim('/')
          return when (request.method) {
            "MKCOL" -> {
              val exists = dirs.contains(key)
              val parent = if (key.contains('/')) key.substringBeforeLast('/') else ""
              if (!dirs.contains(parent)) return MockResponse().setResponseCode(409)
              dirs.add(key)
              MockResponse().setResponseCode(if (exists) 405 else 201)
            }
            "PROPFIND" -> {
              if (!dirs.contains(key)) return MockResponse().setResponseCode(404)
              val depth = request.getHeader("Depth") ?: "0"
              val parent = if (key.isEmpty()) "" else "$key/"
              val sb = StringBuilder("<D:multistatus xmlns:D=\"DAV:\">")
              fun appendEntry(name: String, isDir: Boolean, data: ByteArray? = null) {
                val href = "/dav/" + (if (name.isEmpty()) "" else "$name" + if (isDir) "/" else "")
                sb.append("<D:response><D:href>$href</D:href><D:propstat><D:prop>")
                sb.append("<D:resourcetype>${if (isDir) "<D:collection/>" else ""}</D:resourcetype>")
                sb.append("<D:getcontentlength>${data?.size ?: 0}</D:getcontentlength>")
                if (data != null) {
                  val etag = "\"${ClipVaultCrypto.sha256Hex(data).take(16)}\""
                  sb.append("<D:getetag>$etag</D:getetag>")
                  sb.append("<D:getlastmodified>Thu, 01 Jan 2026 00:00:00 GMT</D:getlastmodified>")
                }
                sb.append("</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>")
              }
              appendEntry(key, true)
              if (depth == "1") {
                for (d in dirs) {
                  if (d != key && d.startsWith(parent) && !d.removePrefix(parent).contains('/')) {
                    appendEntry(d, true)
                  }
                }
                for ((f, data) in files) {
                  if (f.startsWith(parent) && !f.removePrefix(parent).contains('/')) {
                    appendEntry(f, false, data)
                  }
                }
              }
              sb.append("</D:multistatus>")
              MockResponse().setResponseCode(207).setBody(sb.toString())
            }
            "GET" -> {
              if (failManifestGetWith500.get() && key.contains("/manifests/")) {
                return MockResponse().setResponseCode(500).setBody("Simulated server failure")
              }
              val data = files[key] ?: return MockResponse().setResponseCode(404)
              MockResponse().setResponseCode(200).setBody(Buffer().write(data))
            }
            "PUT" -> {
              putCount.incrementAndGet()
              if (failManifestPutWith500.get() && key.contains("/manifests/")) {
                return MockResponse().setResponseCode(500).setBody("Simulated manifest PUT failure")
              }
              if (request.getHeader("If-None-Match") == "*" && files.containsKey(key)) {
                return MockResponse().setResponseCode(412)
              }
              val parent = if (key.contains('/')) key.substringBeforeLast('/') else ""
              if (parent.isNotEmpty() && !dirs.contains(parent)) {
                return MockResponse().setResponseCode(409)
              }
              files[key] = request.body.readByteArray()
              MockResponse().setResponseCode(201)
            }
            else -> MockResponse().setResponseCode(405)
          }
        }
      }
      server.start()
    }

    val endpoint: String get() = server.url("/dav").toString().trimEnd('/')
    fun seedFile(key: String, bytes: ByteArray) {
      val parts = key.split('/')
      var dir = ""
      for (i in 0 until parts.size - 1) {
        dir = if (dir.isEmpty()) parts[i] else "$dir/${parts[i]}"
        dirs.add(dir)
      }
      files[key] = bytes
    }
    fun resetAll() {
      files.clear()
      dirs.clear()
      dirs.add("")
    }
    fun close() = server.shutdown()
  }

  private fun findRepoRoot(): File {
    var dir = File(System.getProperty("user.dir")).canonicalFile
    repeat(8) {
      if (File(dir, "fixtures/golden-v2/expected.json").isFile) return dir
      dir = dir.parentFile ?: return@repeat
    }
    throw IllegalStateException("Could not locate clipvault-mobile repo root from ${System.getProperty("user.dir")}")
  }

  @Test
  fun decryptsDesktopGoldenVectorsByteForByte() {
    val repoRoot = findRepoRoot()
    val goldenDir = File(repoRoot, "fixtures/golden-v2")
    val expected = CanonicalJson.parseObject(File(goldenDir, "expected.json").readText(Charsets.UTF_8))

    val passphrase = expected.str("passphrase")!!
    val prefix = expected.str("prefix")!!
    val expectedKeyHex = expected.str("derivedKeyHex")!!
    val manifestPath = expected.str("manifestPath")!!
    val snapshotPath = expected.str("snapshotPath")!!

    val vaultFile = File(goldenDir, "remote/$prefix/vault.json")
    val opened = ClipVaultCrypto.openVault(passphrase, vaultFile.readText(Charsets.UTF_8))
    assertEquals(expectedKeyHex, ClipVaultCrypto.toHex(opened.key))

    val manifestBytes = File(goldenDir, "remote/$manifestPath").readBytes()
    val manifestDecoded = ClipVaultCrypto.decodeRemoteJson(
      manifestPath,
      opened.key,
      manifestBytes,
      ClipVaultCrypto.MANIFEST_LIMIT_BYTES,
    )
    val manifestObj = CanonicalJson.parseObject(manifestDecoded)
    assertEquals(2L, manifestObj.long("version"))
    assertEquals(expected.str("desktopDeviceId"), manifestObj.str("deviceId"))
    assertEquals(snapshotPath, manifestObj.obj("snapshot")?.str("path"))

    val snapBytes = File(goldenDir, "remote/$snapshotPath").readBytes()
    val snapDecoded = ClipVaultCrypto.decodeRemoteJson(
      snapshotPath,
      opened.key,
      snapBytes,
      ClipVaultCrypto.SNAPSHOT_LIMIT_BYTES,
    )
    val snapObj = CanonicalJson.parseObject(snapDecoded)
    assertEquals(1L, snapObj.long("version"))
    val snapEvents = snapObj.arr("events")!!.items
    assertTrue("Snapshot should include events", snapEvents.size >= 5)

    val shortText = expected.str("expectedShortText")!!
    val shortJson = CanonicalJson.encodeUtf8(
      CanonicalJson.obj("kind" to CanonicalJson.str("text"), "text" to CanonicalJson.str(shortText)),
    )
    assertFalse("CanonicalJson must not escape '/'", shortJson.toString(Charsets.UTF_8).contains("\\/"))
    val expectedFirstVisibleId = (expected.arr("expectedVisibleItemIds")!!.items[0] as JsonVal.Str).value
    assertEquals(expectedFirstVisibleId, ClipVaultCrypto.sha256Hex(shortJson))

    val activeShardPath = (expected.arr("activeShards")!!.items[0] as JsonVal.Str).value
    val shardBytes = File(goldenDir, "remote/$activeShardPath").readBytes()
    val shardDecoded = ClipVaultCrypto.decodeRemoteJson(
      activeShardPath,
      opened.key,
      shardBytes,
      ClipVaultCrypto.EVENT_LIMIT_BYTES,
    )
    val shardArr = CanonicalJson.parse(shardDecoded) as JsonVal.Arr
    assertTrue(shardArr.items.size >= 2)

    val blobsObj = expected.obj("blobs")!!
    assertEquals(2, blobsObj.entries.size)
    for ((plainHash, v) in blobsObj.entries) {
      val info = v as JsonVal.Obj
      val expectedBlobPath = info.str("remotePath")!!
      val expectedPlain = info.str("plainJsonUtf8")!!
      assertEquals(expectedBlobPath, ClipVaultCrypto.blobRemotePath(prefix, opened.key, plainHash))
      val encBlob = File(goldenDir, "remote/$expectedBlobPath").readBytes()
      val decPlain = ClipVaultCrypto.decodeRemoteBlob(expectedBlobPath, opened.key, encBlob)
      assertEquals(expectedPlain, decPlain.toString(Charsets.UTF_8))
      assertEquals(plainHash, ClipVaultCrypto.sha256Hex(decPlain))
    }
  }

  @Test
  fun enforcesAesGcmWireOrderAadAndGunzipBombLimit() {
    val key = ByteArray(32) { it.toByte() }
    val nonce = ByteArray(12) { (it + 1).toByte() }
    val plain = "https://example.com/a/b/c".toByteArray(Charsets.UTF_8)
    val env = ClipVaultCrypto.encrypt(key, plain, "clipvault:remote:test/key.enc", fixedNonce = nonce)
    assertEquals(12 + 16 + plain.size, env.size)
    assertArrayEquals(nonce, env.copyOfRange(0, 12))
    assertArrayEquals(plain, ClipVaultCrypto.decrypt(key, env, "clipvault:remote:test/key.enc"))

    try {
      ClipVaultCrypto.decrypt(key, env, "clipvault:remote:wrong/key.enc")
      fail("Expected AEADBadTagException on wrong AAD")
    } catch (_: AEADBadTagException) {
      // expected
    }

    val tampered = env.copyOf()
    tampered[15] = (tampered[15].toInt() xor 0x01).toByte()
    try {
      ClipVaultCrypto.decrypt(key, tampered, "clipvault:remote:test/key.enc")
      fail("Expected AEADBadTagException on tampered tag")
    } catch (_: AEADBadTagException) {
      // expected
    }

    val big = ByteArray(200_000) { 'A'.code.toByte() }
    val gz = ClipVaultCrypto.gzip(big)
    try {
      ClipVaultCrypto.gunzip(gz, maxOutputBytes = 65_536)
      fail("Expected gunzip limit exception")
    } catch (_: IllegalArgumentException) {
      // expected
    }
  }

  @Test
  fun enforcesWebDavHttpsAndImageStreamingLimitsAndHeicTranscode() {
    try {
      WebDavClient("http://webdav.example.com/dav", "user", "pass")
      fail("Expected HTTPS enforcement for authenticated non-loopback host")
    } catch (_: IllegalArgumentException) {
      // expected
    }
    WebDavClient("http://127.0.0.1:8080/dav", "user", "pass")
    WebDavClient("https://webdav.example.com/dav", "user", "pass")

    try {
      WebDavClient("https://webdav.example.com/dav", "bad:user", "pass")
      fail("Expected colon rejection")
    } catch (_: IllegalArgumentException) {
      // expected
    }

    // Streaming bounded read must stop immediately at 10 MiB without reading a 20 MiB stream
    val bytesPulled = AtomicInteger(0)
    val hugeStream = object : InputStream() {
      private var remaining = 20 * 1024 * 1024
      override fun read(): Int = if (remaining-- > 0) { bytesPulled.incrementAndGet(); 0 } else -1
      override fun read(b: ByteArray, off: Int, len: Int): Int {
        if (remaining <= 0) return -1
        val n = minOf(len, remaining)
        remaining -= n
        bytesPulled.addAndGet(n)
        return n
      }
    }
    try {
      ImageValidator.readStreamBounded(hugeStream)
      fail("Expected ImageTooLargeException for >= 10 MiB stream")
    } catch (_: ImageValidator.ImageTooLargeException) {
      assertTrue(
        "Stream must abort immediately upon crossing 10 MiB, read=${bytesPulled.get()}",
        bytesPulled.get() <= ImageValidator.MAX_IMAGE_BYTES_EXCLUSIVE + 32768,
      )
    }

    // Exactly 10 MiB rejected
    try {
      ImageValidator.readStreamBounded(ByteArrayInputStream(ByteArray(ImageValidator.MAX_IMAGE_BYTES_EXCLUSIVE)))
      fail("Expected ImageTooLargeException for exact 10 MiB")
    } catch (_: ImageValidator.ImageTooLargeException) {
      // expected
    }

    // JPEG stays JPEG (never inflated by PNG re-encoding)
    val fakeJpeg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 0x01, 0x02)
    val validatedJpeg = ImageValidator.validateOrTranscode(fakeJpeg)
    assertEquals("jpeg", validatedJpeg.mimeSubtype)
    assertArrayEquals(fakeJpeg, validatedJpeg.bytes)

    // HEIC detection + transcode callback
    val fakeHeic = ByteArray(24)
    System.arraycopy("ftypheic".toByteArray(Charsets.US_ASCII), 0, fakeHeic, 4, 8)
    assertTrue(ImageValidator.isHeicOrHeif(fakeHeic))
    val converted = ImageValidator.validateOrTranscode(fakeHeic, heicTranscoder = {
      ImageValidator.ValidatedImage("jpeg", fakeJpeg)
    })
    assertEquals("jpeg", converted.mimeSubtype)
    assertArrayEquals(fakeJpeg, converted.bytes)
  }

  @Test
  fun reDerivesKeyOnVaultSaltRotationAndRefusesWrongPassphraseWithoutAnyPut() {
    val dav = InMemoryWebDavServer()
    try {
      val passphrase = "same-passphrase-across-vault-recreate"
      val prefix = "clipvault"
      val (vaultJson1, vault1) = ClipVaultCrypto.createVaultHeaderJson(passphrase)
      dav.seedFile("$prefix/vault.json", vaultJson1.toByteArray(Charsets.UTF_8))

      val storage = InMemorySyncStateStorage(fixedDeviceId = "android-salt-test")
      storage.saveSyncConfig(
        StoredSyncConfig(dav.endpoint, prefix, "test", "secret", passphrase),
      )
      storage.consumeSaltChangedFlag() // clear initial config-save flag

      val clock = AtomicLong(1767210000000L)
      val sender = NativeSender(storage = storage, clock = { clock.addAndGet(1000L) })

      // 1. Initial send caches vault1 key
      val first = sender.sendText("first vault text")
      assertFalse(first.saltChanged)
      assertEquals(vault1.saltBase64, storage.getCachedVaultKey()?.saltBase64)

      // 2. Wipe remote cloud and recreate vault.json with NEW salt2 + SAME passphrase (old manifest is 404!)
      dav.resetAll()
      val (vaultJson2, vault2) = ClipVaultCrypto.createVaultHeaderJson(passphrase)
      assertNotEquals(vault1.saltBase64, vault2.saltBase64)
      dav.seedFile("$prefix/vault.json", vaultJson2.toByteArray(Charsets.UTF_8))

      // 3. Send again with SAME config — must detect salt2 BEFORE writing and encrypt with vault2.key!
      val second = sender.sendText("second vault text after salt rotation")
      assertTrue("saltChanged must be true after remote vault salt rotation", second.saltChanged)
      assertTrue("storage saltChanged flag must be marked for TS cursor reset", storage.consumeSaltChangedFlag())
      assertEquals(vault2.saltBase64, storage.getCachedVaultKey()?.saltBase64)

      // Verify manifest & shard decrypt with vault2.key (and NOT vault1.key)
      val manifestRaw = dav.files[second.manifestPath]!!
      val manifestJson = ClipVaultCrypto.decodeRemoteJson(
        second.manifestPath,
        vault2.key,
        manifestRaw,
        ClipVaultCrypto.MANIFEST_LIMIT_BYTES,
      )
      val activeShards = CanonicalJson.parseObject(manifestJson).arr("activeShards")!!.items
      assertEquals(1, activeShards.size)
      assertEquals(second.shardPath, (activeShards[0] as JsonVal.Str).value)

      val shardJson = ClipVaultCrypto.decodeRemoteJson(
        second.shardPath,
        vault2.key,
        dav.files[second.shardPath]!!,
        ClipVaultCrypto.EVENT_LIMIT_BYTES,
      )
      assertTrue(shardJson.contains("second vault text after salt rotation"))

      try {
        ClipVaultCrypto.decodeRemoteJson(second.manifestPath, vault1.key, manifestRaw, ClipVaultCrypto.MANIFEST_LIMIT_BYTES)
        fail("Old key must NOT decrypt new vault manifest")
      } catch (_: AEADBadTagException) {
        // expected
      }

      // 4. Wrong passphrase against vault2 must abort BEFORE any PUT!
      storage.saveSyncConfig(StoredSyncConfig(dav.endpoint, prefix, "test", "secret", "wrong-passphrase"))
      val putsBefore = dav.putCount.get()
      try {
        sender.sendText("must not upload with wrong passphrase")
        fail("Expected wrong passphrase to throw")
      } catch (_: IllegalArgumentException) {
        // expected
      }
      assertEquals("Wrong passphrase must issue ZERO PUTs", putsBefore, dav.putCount.get())
    } finally {
      dav.close()
    }
  }

  @Test
  fun isolatesPendingShardsAcrossPrefixSwitchesAndRecoversOnReturn() {
    val failManifestPut = AtomicBoolean(false)
    val dav = InMemoryWebDavServer(failManifestPutWith500 = failManifestPut)
    try {
      val passphrase = "prefix-isolation-passphrase"
      val (vaultAJson, vaultA) = ClipVaultCrypto.createVaultHeaderJson(passphrase)
      val (vaultBJson, vaultB) = ClipVaultCrypto.createVaultHeaderJson(passphrase)
      dav.seedFile("prefixA/vault.json", vaultAJson.toByteArray(Charsets.UTF_8))
      dav.seedFile("prefixB/vault.json", vaultBJson.toByteArray(Charsets.UTF_8))

      val storage = InMemorySyncStateStorage(fixedDeviceId = "android-prefix-iso")
      val clock = AtomicLong(1767220000000L)
      val sender = NativeSender(storage = storage, clock = { clock.addAndGet(1000L) })

      // 1. On prefixA, shard PUT succeeds then manifest PUT fails 500 -> leaves shardA pending under scope A
      storage.saveSyncConfig(StoredSyncConfig(dav.endpoint, "prefixA", "test", "secret", passphrase))
      failManifestPut.set(true)
      try {
        sender.sendText("prefixA pending item")
        fail("Expected manifest PUT 500")
      } catch (e: WebDavHttpException) {
        assertEquals(500, e.status)
      }
      val pendingShardA = dav.files.keys.single { it.startsWith("prefixA/events/") }
      failManifestPut.set(false)

      // 2. Switch config to prefixB and send -> prefixB manifest MUST NOT include prefixA shard!
      storage.saveSyncConfig(StoredSyncConfig(dav.endpoint, "prefixB", "test", "secret", passphrase))
      val resB = sender.sendText("prefixB clean item")
      val manifestBJson = ClipVaultCrypto.decodeRemoteJson(
        resB.manifestPath,
        vaultB.key,
        dav.files[resB.manifestPath]!!,
        ClipVaultCrypto.MANIFEST_LIMIT_BYTES,
      )
      val shardsB = CanonicalJson.parseObject(manifestBJson).arr("activeShards")!!.items
        .map { (it as JsonVal.Str).value }
      assertEquals(listOf(resB.shardPath), shardsB)
      assertFalse(shardsB.any { it.startsWith("prefixA/") })

      // 3. Switch back to prefixA and send -> MUST recover previously pending shardA alongside new shard!
      storage.saveSyncConfig(StoredSyncConfig(dav.endpoint, "prefixA", "test", "secret", passphrase))
      val resA2 = sender.sendText("prefixA second item")
      val manifestAJson = ClipVaultCrypto.decodeRemoteJson(
        resA2.manifestPath,
        vaultA.key,
        dav.files[resA2.manifestPath]!!,
        ClipVaultCrypto.MANIFEST_LIMIT_BYTES,
      )
      val shardsA = CanonicalJson.parseObject(manifestAJson).arr("activeShards")!!.items
        .map { (it as JsonVal.Str).value }
      assertEquals(setOf(pendingShardA, resA2.shardPath), shardsA.toSet())
    } finally {
      dav.close()
    }
  }

  @Test
  fun nativeSenderSerializesMergesManifestGuards500AndExportsDesktopInteropFixture() {
    val fail500 = AtomicBoolean(false)
    val dav = InMemoryWebDavServer(failManifestGetWith500 = fail500)
    try {
      val passphrase = "clipvault-kotlin-interop-passphrase-2026"
      val prefix = "clipvault"
      val (vaultJson, openedVault) = ClipVaultCrypto.createVaultHeaderJson(passphrase)
      dav.seedFile("$prefix/vault.json", vaultJson.toByteArray(Charsets.UTF_8))

      val storage = InMemorySyncStateStorage(fixedDeviceId = "android-kotlin-interop")
      storage.saveSyncConfig(
        StoredSyncConfig(
          endpoint = dav.endpoint,
          prefix = prefix,
          username = "test",
          password = "secret",
          passphrase = passphrase,
        ),
      )

      val fakeClock = AtomicLong(1767200000000L)
      val sender = NativeSender(storage = storage, clock = { fakeClock.addAndGet(1000L) })

      // 1. Inline text with URL slashes & Unicode (fresh random id != contentHash)
      val inlineText = "https://github.com/yinaoxiong/clipvault-mobile/releases — Kotlin 原生快传"
      val r1 = sender.sendText(inlineText, "Android 快捷磁贴")
      assertEquals("text", r1.kind)
      assertEquals(null, r1.blobPath)
      assertNotEquals("Item ID must be fresh random 64-hex distinct from contentHash", r1.contentHash, r1.id)

      // 2. Large text (> 4 KiB -> encrypted blob keyed by contentHash)
      val largeText = (1..120).joinToString("\n") { i ->
        "[Kotlin-$i] Long payload with slash /a/b/c/item_$i.kt"
      }
      val r2 = sender.sendText(largeText, "Android 分享")
      assertNotNull(r2.blobPath)
      assertNotEquals(r2.contentHash, r2.id)
      assertNotNull(storage.readLocalBlob(r2.contentHash))

      // 3. Valid 2x2 PNG image (blob)
      val pngBytes = ClipVaultCrypto.fromBase64(
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8DwH4iZgJQRAAoBA/2M4N8AAAAASUVORK5CYII=",
      )
      val r3 = sender.sendImageBytes(pngBytes, "Android 分享")
      assertEquals("image", r3.kind)
      assertNotNull(r3.blobPath)
      assertNotEquals(r3.contentHash, r3.id)

      // Verify HTTP 500 on GET own manifest aborts cleanly WITHOUT overwriting existing manifest!
      val manifestBefore500 = dav.files[r3.manifestPath]!!.copyOf()
      fail500.set(true)
      try {
        sender.sendText("must-fail-when-manifest-get-500")
        fail("Expected WebDavHttpException on HTTP 500")
      } catch (e: WebDavHttpException) {
        assertEquals(500, e.status)
      }
      assertArrayEquals("Existing manifest must remain intact on 500", manifestBefore500, dav.files[r3.manifestPath])
      fail500.set(false)

      // 4. Concurrency test: 4 parallel sends -> strictly serialized, all shards preserved in manifest
      val pool = Executors.newFixedThreadPool(4)
      val startLatch = CountDownLatch(1)
      val doneLatch = CountDownLatch(4)
      val errors = ConcurrentHashMap.newKeySet<Throwable>()
      val concurrentTexts = (1..4).map { idx -> "Concurrent mobile clip #$idx / path/$idx" }
      for (t in concurrentTexts) {
        pool.execute {
          try {
            startLatch.await()
            sender.sendText(t, "Android")
          } catch (e: Throwable) {
            errors.add(e)
          } finally {
            doneLatch.countDown()
          }
        }
      }
      startLatch.countDown()
      doneLatch.await()
      pool.shutdown()
      assertTrue("Unexpected concurrency errors: $errors", errors.isEmpty())

      // Verify final remote Manifest v2 has all 7 active shards intact (r1, r2, r3 + 4 concurrent)
      val finalManifestJson = ClipVaultCrypto.decodeRemoteJson(
        r3.manifestPath,
        openedVault.key,
        dav.files[r3.manifestPath]!!,
        ClipVaultCrypto.MANIFEST_LIMIT_BYTES,
      )
      val manifestObj = CanonicalJson.parseObject(finalManifestJson)
      val activeShards = manifestObj.arr("activeShards")!!.items.map { (it as JsonVal.Str).value }
      assertEquals(7, activeShards.size)
      assertEquals(7, activeShards.toSet().size)

      // Verify outbox captured all 7 lightweight items
      val outboxItems = storage.drainOutbox()
      assertEquals(7, outboxItems.size)
      assertTrue(storage.drainOutbox().isEmpty())

      // Export synthetic ciphertexts for desktop utools-clipvault cross-repo interop verification (AC2/B1)
      val repoRoot = findRepoRoot()
      val interopOut = File(repoRoot, "modules/clipvault-native/android/build/kotlin-interop-out")
      interopOut.deleteRecursively()
      interopOut.mkdirs()

      val exportedFiles = LinkedHashMap<String, JsonVal>()
      for (remoteKey in dav.files.keys.sorted()) {
        val bytes = dav.files[remoteKey]!!
        val outFile = File(interopOut, "remote/$remoteKey")
        outFile.parentFile.mkdirs()
        outFile.writeBytes(bytes)
        exportedFiles[remoteKey] = CanonicalJson.obj(
          "file" to CanonicalJson.str("remote/$remoteKey"),
          "size" to CanonicalJson.num(bytes.size),
          "sha256" to CanonicalJson.str(ClipVaultCrypto.sha256Hex(bytes)),
        )
      }

      val expectedDoc = CanonicalJson.obj(
        "passphrase" to CanonicalJson.str(passphrase),
        "prefix" to CanonicalJson.str(prefix),
        "mobileDeviceId" to CanonicalJson.str(storage.getDeviceId()),
        "derivedKeyHex" to CanonicalJson.str(ClipVaultCrypto.toHex(openedVault.key)),
        "manifestPath" to CanonicalJson.str(r3.manifestPath),
        "expectedInlineText" to CanonicalJson.str(inlineText),
        "expectedLargeText" to CanonicalJson.str(largeText),
        "expectedImageDataUrl" to CanonicalJson.str(
          "data:image/png;base64,${ClipVaultCrypto.toBase64(pngBytes)}",
        ),
        "expectedConcurrentTexts" to CanonicalJson.arr(concurrentTexts.map { CanonicalJson.str(it) }),
        "expectedShardCount" to CanonicalJson.num(7),
        "files" to JsonVal.Obj(exportedFiles),
      )
      File(interopOut, "expected.json").writeText(CanonicalJson.encode(expectedDoc) + "\n", Charsets.UTF_8)
      assertTrue(File(interopOut, "expected.json").isFile)
    } finally {
      dav.close()
    }
  }
}
