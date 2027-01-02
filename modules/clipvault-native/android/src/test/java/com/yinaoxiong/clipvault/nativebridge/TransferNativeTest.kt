package com.yinaoxiong.clipvault.nativebridge

import android.content.Intent
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URLDecoder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

class TransferNativeTest {

  private class InMemoryTransferStorage(
    private var cfg: StoredSyncConfig?,
    private val deviceId: String = "android-transfer-test-01",
    private var softLimit: Long = TransferCrypto.DEFAULT_SOFT_LIMIT_BYTES,
  ) : SyncStateStorage {
    private var cachedKey: CachedVaultKey? = null
    private var seq = 0L
    private var lastUpload = 0L
    private var saltChanged = false

    override fun getDeviceId(): String = deviceId
    override fun getSyncConfig(): StoredSyncConfig? = cfg
    override fun saveSyncConfig(config: StoredSyncConfig): Boolean { cfg = config; cachedKey = null; return true }
    override fun clearSyncConfig() { cfg = null; cachedKey = null }
    override fun getCachedVaultKey(): CachedVaultKey? = cachedKey
    override fun saveCachedVaultKey(cached: CachedVaultKey) { cachedKey = cached }
    override fun clearCachedVaultKey() { cachedKey = null }
    override fun nextSeq(): Long { seq += 1L; return seq }
    override fun getLastUpload(): Long = lastUpload
    override fun setLastUpload(timestampMs: Long) { lastUpload = timestampMs }
    override fun getPendingShards(scopeKey: String): List<String> = emptyList()
    override fun addPendingShard(scopeKey: String, path: String) {}
    override fun clearPendingShards(scopeKey: String, paths: Collection<String>) {}
    override fun appendOutbox(lightweightClipJson: String) {}
    override fun drainOutbox(): List<String> = emptyList()
    override fun markSaltChanged() { saltChanged = true }
    override fun consumeSaltChangedFlag(): Boolean {
      val v = saltChanged
      saltChanged = false
      return v
    }
    fun peekSaltChangedFlag(): Boolean = saltChanged
    override fun writeLocalBlob(hash: String, plainUtf8: ByteArray) {}
    override fun readLocalBlob(hash: String): ByteArray? = null
    override fun getTransferSoftLimitBytes(): Long = softLimit
    override fun setTransferSoftLimitBytes(limitBytes: Long) { softLimit = limitBytes }
  }

  private class MockDav {
    val files = ConcurrentHashMap<String, ByteArray>()
    val mtimes = ConcurrentHashMap<String, String>()
    val omittedFromList = ConcurrentHashMap.newKeySet<String>()
    val errorOnGet = ConcurrentHashMap.newKeySet<String>()
    val dirs = ConcurrentHashMap.newKeySet<String>().apply { add("") }
    val requests = CopyOnWriteArrayList<String>()
    val server = MockWebServer()

    private fun xmlEscape(s: String): String = s
      .replace("&", "&amp;")
      .replace("<", "&lt;")
      .replace(">", "&gt;")
      .replace("\"", "&quot;")

    fun putRaw(key: String, bytes: ByteArray, lastModified: String? = "Thu, 01 Jan 2027 00:00:00 GMT") {
      val parts = key.split('/')
      var cur = ""
      for (i in 0 until parts.size - 1) {
        cur = if (cur.isEmpty()) parts[i] else "$cur/${parts[i]}"
        dirs.add(cur)
      }
      files[key] = bytes.copyOf()
      if (lastModified != null) mtimes[key] = lastModified else mtimes.remove(key)
    }

    fun start(): String {
      server.dispatcher = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse {
          val rawPath = request.path?.substringBefore('?') ?: "/"
          if (!rawPath.startsWith("/dav")) return MockResponse().setResponseCode(404)
          val decoded = URLDecoder.decode(rawPath.removePrefix("/dav"), "UTF-8").trim('/')
          requests.add("${request.method} $decoded")

          when (request.method) {
            "MKCOL" -> {
              val existed = !dirs.add(decoded)
              return MockResponse().setResponseCode(if (existed) 405 else 201)
            }
            "PROPFIND" -> {
              if (!dirs.contains(decoded)) return MockResponse().setResponseCode(404)
              val depth = request.getHeader("Depth") ?: "0"
              val parent = if (decoded.isEmpty()) "" else "$decoded/"
              val sb = StringBuilder("<D:multistatus xmlns:D=\"DAV:\">")
              fun appendEntry(name: String, isDir: Boolean, data: ByteArray?) {
                val href = "/dav/" + name.split('/').filter { it.isNotEmpty() }.joinToString("/") { it } +
                  if (isDir && name.isNotEmpty()) "/" else ""
                sb.append("<D:response><D:href>").append(xmlEscape(href)).append("</D:href><D:propstat><D:prop>")
                sb.append("<D:resourcetype>").append(if (isDir) "<D:collection/>" else "").append("</D:resourcetype>")
                sb.append("<D:getcontentlength>").append(data?.size ?: 0).append("</D:getcontentlength>")
                if (data != null) {
                  val lm = mtimes[name]
                  if (lm != null) {
                    sb.append("<D:getlastmodified>").append(xmlEscape(lm)).append("</D:getlastmodified>")
                  }
                }
                sb.append("</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>")
              }
              appendEntry(decoded, true, null)
              if (depth == "1") {
                for (d in dirs) {
                  if (d != decoded && d.startsWith(parent) && !d.substring(parent.length).contains('/')) {
                    appendEntry(d, true, null)
                  }
                }
                for ((k, v) in files) {
                  if (k != decoded && !omittedFromList.contains(k) && k.startsWith(parent) && !k.substring(parent.length).contains('/')) {
                    appendEntry(k, false, v)
                  }
                }
              }
              sb.append("</D:multistatus>")
              return MockResponse().setResponseCode(207).setBody(sb.toString())
            }
            "GET" -> {
              if (errorOnGet.contains(decoded)) return MockResponse().setResponseCode(503)
              val data = files[decoded] ?: return MockResponse().setResponseCode(404)
              return MockResponse().setResponseCode(200).setBody(Buffer().write(data))
            }
            "PUT" -> {
              if (request.getHeader("If-None-Match") == "*" && files.containsKey(decoded)) {
                return MockResponse().setResponseCode(412)
              }
              val bytes = request.body.readByteArray()
              files[decoded] = bytes
              val sdf = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US).apply {
                timeZone = TimeZone.getTimeZone("UTC")
              }
              mtimes[decoded] = sdf.format(Date())
              return MockResponse().setResponseCode(201)
            }
            "DELETE" -> {
              mtimes.remove(decoded)
              val existed = files.remove(decoded) != null
              return MockResponse().setResponseCode(if (existed) 204 else 404)
            }
            else -> return MockResponse().setResponseCode(405)
          }
        }
      }
      server.start()
      return server.url("/dav").toString().trimEnd('/')
    }

    fun close() = server.shutdown()
  }

  private fun makePattern(size: Int, seed: Int = 31): ByteArray {
    val out = ByteArray(size)
    for (i in 0 until size) out[i] = ((i * seed + 17) and 0xff).toByte()
    return out
  }

  private fun findRepoRoot(): File {
    var cur = File(System.getProperty("user.dir")).canonicalFile
    repeat(6) {
      if (File(cur, "fixtures/transfer-v1/manifest.json").isFile) return cur
      cur = cur.parentFile ?: return@repeat
    }
    throw IllegalStateException("Could not locate fixtures/transfer-v1/manifest.json from ${System.getProperty("user.dir")}")
  }

  @Test
  fun testCvf1CryptoRoundTripAndNegativeCases() {
    val vaultKey = ByteArray(32) { it.toByte() }
    val transferId = "a1b2c3d4e5f60718293a4b5c6d7e8f90"
    val remotePath = "clipvault/transfers/data/$transferId.bin.enc"

    // HKDF domain isolation
    val metaKey = TransferCrypto.deriveTransferMetaKey(vaultKey)
    val saltA = ByteArray(16) { 0x11 }
    val saltB = ByteArray(16) { 0x22 }
    val keyA = TransferCrypto.deriveTransferFileKey(vaultKey, saltA, transferId)
    val keyB = TransferCrypto.deriveTransferFileKey(vaultKey, saltB, transferId)
    val keyOtherId = TransferCrypto.deriveTransferFileKey(vaultKey, saltA, "ffffffffffffffffffffffffffffffff")
    assertFalse(metaKey.contentEquals(vaultKey))
    assertFalse(keyA.contentEquals(metaKey))
    assertFalse(keyA.contentEquals(keyB))
    assertFalse(keyA.contentEquals(keyOtherId))

    // Length formulas
    assertEquals(48L, TransferCrypto.encryptedStreamLength(0L))
    assertEquals(65_584L, TransferCrypto.encryptedStreamLength(65_536L))
    assertEquals(65_601L, TransferCrypto.encryptedStreamLength(65_537L))

    for (size in listOf(0, 123, 65_536, 65_537, 200_000)) {
      val plain = makePattern(size)
      val outEnc = ByteArrayOutputStream()
      val encRes = TransferCrypto.encryptStreamTo(
        vaultKey = vaultKey,
        transferId = transferId,
        remoteDataPath = remotePath,
        plaintextSize = size.toLong(),
        source = ByteArrayInputStream(plain),
        output = outEnc,
      )
      val encrypted = outEnc.toByteArray()
      assertEquals(TransferCrypto.encryptedStreamLength(size.toLong()), encrypted.size.toLong())
      assertEquals(ClipVaultCrypto.sha256Hex(plain), encRes.sha256)

      val outDec = ByteArrayOutputStream()
      val decRes = TransferCrypto.decryptStreamTo(
        vaultKey = vaultKey,
        transferId = transferId,
        remoteDataPath = remotePath,
        expectedSize = size.toLong(),
        expectedSha256 = encRes.sha256,
        expectedChunkSize = TransferCrypto.DEFAULT_CHUNK_SIZE,
        encryptedStream = ByteArrayInputStream(encrypted),
        output = outDec,
      )
      assertEquals(size.toLong(), decRes.plaintextBytes)
      assertArrayEquals(plain, outDec.toByteArray())
    }

    // Negative cases on 140 KB payload
    val plain = makePattern(140_000)
    val encBuf = ByteArrayOutputStream()
    val encRes = TransferCrypto.encryptStreamTo(
      vaultKey = vaultKey,
      transferId = transferId,
      remoteDataPath = remotePath,
      plaintextSize = plain.size.toLong(),
      source = ByteArrayInputStream(plain),
      output = encBuf,
    )
    val good = encBuf.toByteArray()

    fun expectDecryptFail(bytes: ByteArray, path: String = remotePath, id: String = transferId) {
      try {
        TransferCrypto.decryptStreamTo(
          vaultKey = vaultKey,
          transferId = id,
          remoteDataPath = path,
          expectedSize = plain.size.toLong(),
          expectedSha256 = encRes.sha256,
          expectedChunkSize = TransferCrypto.DEFAULT_CHUNK_SIZE,
          encryptedStream = ByteArrayInputStream(bytes),
          output = ByteArrayOutputStream(),
        )
        fail("Expected decryption to fail")
      } catch (_: Exception) {
        // expected
      }
    }

    expectDecryptFail(good.copyOf().apply { this[0] = 'X'.code.toByte() })
    expectDecryptFail(good.copyOf().apply { this[31] = 0x01 })
    expectDecryptFail(good.copyOf().apply { this[100] = (this[100].toInt() xor 0xff).toByte() })
    expectDecryptFail(good.copyOfRange(0, good.size - 1))
    expectDecryptFail(good + byteArrayOf(0x00))
    expectDecryptFail(good, path = "other/transfers/data/$transferId.bin.enc")
    expectDecryptFail(good, id = "00000000000000000000000000000000")
  }

  @Test
  fun testShareRoutingPayloadClassificationAndExact10MiBImageBoundary() {
    // .txt/.log/.md file share (ACTION_SEND + text/plain + EXTRA_STREAM, no EXTRA_TEXT) -> FILE_TRANSFER
    assertEquals(
      ShareRouteTarget.FILE_TRANSFER,
      PendingTransferShareStore.classifySharePayload(Intent.ACTION_SEND, "text/plain", hasExtraText = false, streamUriCount = 1),
    )
    // Pure text share -> CLIPBOARD_TEXT
    assertEquals(
      ShareRouteTarget.CLIPBOARD_TEXT,
      PendingTransferShareStore.classifySharePayload(Intent.ACTION_SEND, "text/plain", hasExtraText = true, streamUriCount = 0, hasExtraStream = false),
    )
    // Browser URL share (EXTRA_TEXT + preview thumbnail URI in ClipData, NO EXTRA_STREAM) -> stays CLIPBOARD_TEXT
    assertEquals(
      ShareRouteTarget.CLIPBOARD_TEXT,
      PendingTransferShareStore.classifySharePayload(Intent.ACTION_SEND, "text/plain", hasExtraText = true, streamUriCount = 1, hasExtraStream = false),
    )
    // PDF file share with caption (EXTRA_STREAM + EXTRA_TEXT) -> FILE_TRANSFER
    assertEquals(
      ShareRouteTarget.FILE_TRANSFER,
      PendingTransferShareStore.classifySharePayload(Intent.ACTION_SEND, "application/pdf", hasExtraText = true, streamUriCount = 1, hasExtraStream = true),
    )
    // Single image share -> CLIPBOARD_IMAGE_CHECK_SIZE
    assertEquals(
      ShareRouteTarget.CLIPBOARD_IMAGE_CHECK_SIZE,
      PendingTransferShareStore.classifySharePayload(Intent.ACTION_SEND, "image/png", hasExtraText = false, streamUriCount = 1),
    )
    // ACTION_SEND_MULTIPLE (even multiple images or text files) -> always FILE_TRANSFER
    assertEquals(
      ShareRouteTarget.FILE_TRANSFER,
      PendingTransferShareStore.classifySharePayload(Intent.ACTION_SEND_MULTIPLE, "image/*", hasExtraText = false, streamUriCount = 2),
    )
    assertEquals(
      ShareRouteTarget.FILE_TRANSFER,
      PendingTransferShareStore.classifySharePayload(Intent.ACTION_SEND_MULTIPLE, "text/plain", hasExtraText = false, streamUriCount = 2),
    )
    // Exact 10 MiB image hits ImageValidator.ImageTooLargeException (strict < 10 MiB) so ShareReceiverActivity escalates to FILE_TRANSFER
    val exact10MiB = ByteArray(ImageValidator.MAX_IMAGE_BYTES_EXCLUSIVE)
    try {
      ImageValidator.readStreamBounded(ByteArrayInputStream(exact10MiB))
      fail("Exact 10 MiB must throw ImageTooLargeException")
    } catch (_: ImageValidator.ImageTooLargeException) {
      // expected -> triggers escalation to file transfer
    }

    // Explicit Share Sheet target routing: audio files shared to normal ShareReceiverActivity stay in `transfers`;
    // ONLY explicit selection of AsrInboxShareActivity targets `inbox/asr` (no suffix hijacking).
    assertEquals(
      NativeTransferManager.DEFAULT_NAMESPACE,
      PendingTransferShareStore.resolveShareNamespace("com.yinaoxiong.clipvault.nativebridge.ShareReceiverActivity"),
    )
    assertEquals(
      NativeTransferManager.DEFAULT_NAMESPACE,
      PendingTransferShareStore.resolveShareNamespace(null),
    )
    assertEquals(
      NativeTransferManager.ASR_INBOX_NAMESPACE,
      PendingTransferShareStore.resolveShareNamespace("com.yinaoxiong.clipvault.nativebridge.AsrInboxShareActivity"),
    )
    assertEquals(
      ShareRouteTarget.FILE_TRANSFER,
      PendingTransferShareStore.classifySharePayload(Intent.ACTION_SEND, "audio/mp4", hasExtraText = false, streamUriCount = 1),
    )
    // Extended audio MIME types
    assertEquals("audio/aac", TransferCrypto.guessMimeType("clip.aac"))
    assertEquals("audio/ogg", TransferCrypto.guessMimeType("clip.ogg"))
    assertEquals("audio/opus", TransferCrypto.guessMimeType("clip.opus"))
    assertEquals("audio/flac", TransferCrypto.guessMimeType("clip.flac"))
    assertEquals("audio/amr", TransferCrypto.guessMimeType("clip.amr"))
  }

  @Test
  fun testDesktopToKotlinFixturesInteropAndNegativeRejections() {
    val repoRoot = findRepoRoot()
    val fixtureDir = File(repoRoot, "fixtures/transfer-v1")
    val manifestObj = CanonicalJson.parseObject(File(fixtureDir, "manifest.json").readText(Charsets.UTF_8))
    val passphrase = manifestObj.str("passphrase")!!
    val prefix = manifestObj.str("prefix")!!
    val remoteFiles = manifestObj.arr("remoteFiles")!!.items.map { (it as JsonVal.Str).value }
    val cases = manifestObj.arr("cases")!!.items.map { it as JsonVal.Obj }

    val dav = MockDav()
    for (key in remoteFiles) {
      val f = File(fixtureDir, "remote/$key")
      assertTrue("Missing fixture file $f", f.isFile)
      dav.putRaw(key, f.readBytes())
    }
    val endpoint = dav.start()
    val work = createTempDir("kt-desktop-interop-")
    try {
      val storage = InMemoryTransferStorage(
        StoredSyncConfig(endpoint = endpoint, prefix = prefix, username = "", password = "", passphrase = passphrase),
      )
      val manager = NativeTransferManager(storage)
      val listedTransfers = manager.listTransfers(forceSweep = false, namespace = NativeTransferManager.DEFAULT_NAMESPACE)
      val listedAsr = manager.listTransfers(forceSweep = false, namespace = NativeTransferManager.ASR_INBOX_NAMESPACE)
      val transferCases = cases.filter { (it.str("namespace") ?: "transfers") == "transfers" }
      val asrCases = cases.filter { it.str("namespace") == "inbox/asr" }
      assertEquals(transferCases.size, listedTransfers.size)
      assertEquals(asrCases.size, listedAsr.size)
      assertTrue("Golden fixtures must include inbox/asr cases", asrCases.size >= 2)

      val listedByNs = mapOf(
        "transfers" to listedTransfers,
        "inbox/asr" to listedAsr,
      )

      for (c in cases) {
        val ns = c.str("namespace") ?: "transfers"
        val id = c.str("id")!!
        val expectedName = c.str("name")!!
        val expectedSize = c.long("size")!!
        val expectedSha = c.str("sha256")!!
        val item = listedByNs[ns]!!.first { it.id == id }
        assertEquals(expectedName, item.name)
        assertEquals(expectedSize, item.size)
        assertEquals(expectedSha, item.sha256)
        val expectedHint = c.obj("asrHint")
        if (expectedHint != null) {
          assertEquals(expectedHint.str("title"), item.asrHint?.title)
          val expParts = expectedHint.arr("participants")?.items?.map { (it as JsonVal.Str).value }
          assertEquals(expParts, item.asrHint?.participants)
          assertEquals(expectedHint.long("speakers")?.toInt(), item.asrHint?.speakers)
        } else {
          assertEquals(null, item.asrHint)
        }

        val dest = File(work, "out-$id.bin")
        manager.downloadToFile(item, dest, namespace = ns)
        assertEquals(expectedSize, dest.length())
        assertEquals(expectedSha, ClipVaultCrypto.sha256Hex(dest.readBytes()))
      }

      // Cross-namespace AAD tamper test: copying an inbox/asr item into transfers/ MUST fail decryption
      val asrSample = asrCases.first()
      val asrId = asrSample.str("id")!!
      val asrMetaRaw = dav.files["$prefix/inbox/asr/items/$asrId.meta.enc"]!!
      val asrDataRaw = dav.files["$prefix/inbox/asr/data/$asrId.bin.enc"]!!
      dav.putRaw("$prefix/transfers/items/$asrId.meta.enc", asrMetaRaw)
      dav.putRaw("$prefix/transfers/data/$asrId.bin.enc", asrDataRaw)
      try {
        manager.getTransferMeta(asrId, namespace = NativeTransferManager.DEFAULT_NAMESPACE)
        fail("Cross-namespace copied .meta.enc must fail AAD check")
      } catch (_: Exception) {
        // expected
      }
      val asrItem = listedAsr.first { it.id == asrId }
      val crossDest = File(work, "cross-$asrId.bin")
      try {
        manager.downloadToFile(asrItem, crossDest, namespace = NativeTransferManager.DEFAULT_NAMESPACE)
        fail("Cross-namespace copied .bin.enc must fail CVF1 AAD check")
      } catch (_: Exception) {
        assertFalse(crossDest.exists())
      }

      // Verify all 5 desktop-generated negative tampered .bin.enc fixtures fail cleanly
      val baseId = manifestObj.str("negativeBaseCaseId")!!
      val baseItem = listedTransfers.first { it.id == baseId }
      val negFiles = manifestObj.arr("negativeFiles")!!.items.map { (it as JsonVal.Str).value }
      assertTrue(negFiles.size >= 5)
      for (rel in negFiles) {
        val badBytes = File(fixtureDir, rel).readBytes()
        dav.putRaw("$prefix/transfers/data/$baseId.bin.enc", badBytes)
        val dest = File(work, "neg-${rel.replace('/', '_')}.bin")
        try {
          manager.downloadToFile(baseItem, dest)
          fail("Negative fixture $rel should have failed decryption")
        } catch (_: Exception) {
          assertFalse("Temp/dest file must not be committed on failure for $rel", dest.exists())
        }
      }
    } finally {
      dav.close()
      work.deleteRecursively()
    }
  }

  @Test
  fun testKotlinUploadLifecycleOrphanSweepSaltRotationAndExportForDesktopInterop() {
    val dav = MockDav()
    val endpoint = dav.start()
    val prefix = "clipvault-kt-transfer"
    val passphrase = "clipvault-kt-transfer-passphrase"
    var nowMs = 1_798_780_000_000L

    val storage = InMemoryTransferStorage(
      StoredSyncConfig(endpoint = endpoint, prefix = prefix, username = "", password = "", passphrase = passphrase),
      softLimit = 500_000L,
    )
    val manager = NativeTransferManager(storage = storage, clock = { nowMs })

    try {
      // 1. Soft limit check & allowOversize override
      val overBuf = ByteArray(600_000) { 0x33 }
      try {
        manager.uploadStream("over.bin", overBuf.size.toLong(), sourceOpener = { ByteArrayInputStream(overBuf) })
        fail("Expected TransferSoftLimitException")
      } catch (e: TransferSoftLimitException) {
        assertEquals(600_000L, e.fileSize)
        assertEquals(500_000L, e.limitBytes)
      }

      // 2. Upload 7 interop test cases (5 transfers + 2 inbox/asr incl. asrHint & .aac)
      data class Spec(
        val label: String,
        val id: String,
        val name: String,
        val bytes: ByteArray,
        val namespace: String = NativeTransferManager.DEFAULT_NAMESPACE,
        val asrHint: TransferAsrHint? = null,
      )
      val specs = listOf(
        Spec("empty", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa01", "empty-from-android.txt", ByteArray(0)),
        Spec("small", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa02", "note.txt", "Hello from Kotlin CVF1! 安卓流式快传测试。".toByteArray(Charsets.UTF_8)),
        Spec("exact_64k", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa03", "exact-64k-kt.bin", makePattern(65_536, 23)),
        Spec("64k_plus_1", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa04", "chunk-plus-1-kt.bin", makePattern(65_537, 29)),
        Spec("multi_unicode", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa05", "安卓测试文档_2027 (终版).pdf", makePattern(200_000, 43)),
        Spec(
          label = "asr_inbox_m4a_with_hint",
          id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa06",
          name = "2027年01月02日 14点00分.m4a",
          bytes = makePattern(80_000, 53),
          namespace = NativeTransferManager.ASR_INBOX_NAMESPACE,
          asrHint = TransferAsrHint(
            title = "安卓架构沟通",
            participants = listOf("我", "同事A"),
            speakers = 2,
          ),
        ),
        Spec(
          label = "asr_inbox_aac_plain",
          id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa07",
          name = "voice-memo.aac",
          bytes = makePattern(18_000, 59),
          namespace = NativeTransferManager.ASR_INBOX_NAMESPACE,
          asrHint = null,
        ),
      )

      val exportedCases = ArrayList<JsonVal>()
      for (spec in specs) {
        nowMs += 1_000L
        val reqBefore = dav.requests.size
        val item = manager.uploadStream(
          displayName = spec.name,
          plaintextSize = spec.bytes.size.toLong(),
          sourceOpener = { ByteArrayInputStream(spec.bytes) },
          transferId = spec.id,
          senderLabel = "Android Test",
          namespace = spec.namespace,
          asrHint = spec.asrHint,
        )
        val newPuts = dav.requests.subList(reqBefore, dav.requests.size).filter { it.startsWith("PUT ") }
        val dataPos = newPuts.indexOfFirst { it.contains("${spec.namespace}/data/${spec.id}.bin.enc") }
        val metaPos = newPuts.indexOfFirst { it.contains("${spec.namespace}/items/${spec.id}.meta.enc") }
        assertTrue("Data must upload before meta", dataPos >= 0 && metaPos > dataPos)

        val caseFields = ArrayList<Pair<String, JsonVal>>(10)
        caseFields.add("label" to CanonicalJson.str(spec.label))
        caseFields.add("namespace" to CanonicalJson.str(spec.namespace))
        caseFields.add("id" to CanonicalJson.str(item.id))
        caseFields.add("name" to CanonicalJson.str(item.name))
        caseFields.add("size" to CanonicalJson.num(item.size))
        caseFields.add("mime" to CanonicalJson.str(item.mime))
        caseFields.add("sha256" to CanonicalJson.str(ClipVaultCrypto.sha256Hex(spec.bytes)))
        caseFields.add("chunkSize" to CanonicalJson.num(item.chunkSize))
        item.asrHint?.toJsonObj()?.let { caseFields.add("asrHint" to it) }
        exportedCases.add(CanonicalJson.obj(*caseFields.toTypedArray()))
      }

      // Verify physical isolation between transfers and inbox/asr
      assertEquals(5, manager.listTransfers(forceSweep = false, namespace = NativeTransferManager.DEFAULT_NAMESPACE).size)
      assertEquals(2, manager.listTransfers(forceSweep = false, namespace = NativeTransferManager.ASR_INBOX_NAMESPACE).size)

      // Export clean encrypted WebDAV tree for desktop TransferManager + CLI reverse verification
      val repoRoot = findRepoRoot()
      val outDir = File(repoRoot, "modules/clipvault-native/android/build/kotlin-transfer-interop-out")
      if (outDir.exists()) outDir.deleteRecursively()
      outDir.mkdirs()
      val remoteFilesJson = ArrayList<JsonVal>()
      for ((key, bytes) in dav.files.entries.sortedBy { it.key }) {
        val dest = File(outDir, "remote/$key")
        dest.parentFile?.mkdirs()
        dest.writeBytes(bytes)
        remoteFilesJson.add(CanonicalJson.str(key))
      }
      val exportManifest = CanonicalJson.obj(
        "version" to CanonicalJson.num(1),
        "passphrase" to CanonicalJson.str(passphrase),
        "prefix" to CanonicalJson.str(prefix),
        "remoteFiles" to CanonicalJson.arr(remoteFilesJson),
        "cases" to CanonicalJson.arr(exportedCases),
      )
      File(outDir, "manifest.json").writeText(CanonicalJson.encode(exportManifest), Charsets.UTF_8)

      // 3. Advance clock 30 days: completed transfers must NEVER auto-expire
      nowMs += 30L * 24L * 3600L * 1000L
      val stillThere = manager.listTransfers(forceSweep = true, namespace = NativeTransferManager.DEFAULT_NAMESPACE)
      assertEquals(5, stillThere.size)
      val stillThereAsr = manager.listTransfers(forceSweep = true, namespace = NativeTransferManager.ASR_INBOX_NAMESPACE)
      assertEquals(2, stillThereAsr.size)

      // 4. Seed 3 orphan .bin.enc objects: >24h RFC1123, <24h ISO-8601, and missing lastModified
      val sdf = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US).apply {
        timeZone = TimeZone.getTimeZone("UTC")
      }
      val iso = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US).apply {
        timeZone = TimeZone.getTimeZone("UTC")
      }
      val oldOrphan = "$prefix/transfers/data/11111111111111111111111111111111.bin.enc"
      val freshOrphan = "$prefix/transfers/data/22222222222222222222222222222222.bin.enc"
      val datelessOrphan = "$prefix/transfers/data/33333333333333333333333333333333.bin.enc"
      dav.putRaw(oldOrphan, byteArrayOf(1), sdf.format(Date(nowMs - 25L * 3600L * 1000L)))
      dav.putRaw(freshOrphan, byteArrayOf(2), iso.format(Date(nowMs - 2L * 3600L * 1000L)))
      dav.putRaw(datelessOrphan, byteArrayOf(3), null)

      manager.listTransfers(forceSweep = true)
      assertFalse(dav.files.containsKey(oldOrphan))
      assertTrue(dav.files.containsKey(freshOrphan))
      assertTrue(dav.files.containsKey(datelessOrphan))

      // 5. Manual delete strictly deletes meta BEFORE data
      val targetId = specs[0].id
      val reqBeforeDel = dav.requests.size
      manager.deleteTransfer(targetId)
      val delOps = dav.requests.subList(reqBeforeDel, dav.requests.size).filter { it.startsWith("DELETE ") }
      assertTrue(delOps.size >= 2)
      assertTrue(delOps[0].contains("transfers/items/$targetId.meta.enc"))
      assertTrue(delOps[1].contains("transfers/data/$targetId.bin.enc"))

      // 6. Vault salt rotation must call markSaltChanged() WITHOUT consuming flag
      assertFalse(storage.peekSaltChangedFlag())
      val newSalt = TransferCrypto.randomSalt16()
      val newKey = ClipVaultCrypto.deriveVaultKey(passphrase, newSalt)
      val newVerifier = ClipVaultCrypto.encrypt(
        newKey,
        ClipVaultCrypto.VERIFIER_TEXT.toByteArray(Charsets.UTF_8),
        ClipVaultCrypto.VERIFIER_AAD,
      )
      val rotatedVault = CanonicalJson.encode(
        CanonicalJson.obj(
          "version" to CanonicalJson.num(1),
          "salt" to CanonicalJson.str(ClipVaultCrypto.toBase64(newSalt)),
          "verifier" to CanonicalJson.str(ClipVaultCrypto.toBase64(newVerifier)),
        ),
      )
      val saltRotatedCalls = java.util.concurrent.atomic.AtomicInteger(0)
      val manager2 = NativeTransferManager(
        storage = storage,
        clock = { nowMs },
        onVaultSaltRotated = { saltRotatedCalls.incrementAndGet() },
      )
      dav.putRaw("$prefix/vault.json", rotatedVault.toByteArray(Charsets.UTF_8))
      manager2.listTransfers(forceSweep = false)
      assertTrue("Salt rotation must set markSaltChanged without consuming it", storage.peekSaltChangedFlag())
      assertEquals("Salt rotation must notify transfer UI callback (GPT B06)", 1, saltRotatedCalls.get())
      assertNotEquals(ClipVaultCrypto.toBase64(newSalt), "")
    } finally {
      dav.close()
    }
  }

  @Test
  fun testOrphanSweepRequiresConfirmed404AndConcurrentCancelAndReservedNames() {
    assertEquals("_CON.backup.txt", TransferCrypto.sanitizeFileName("CON.backup.txt"))
    assertEquals("_lpt1.tar.gz", TransferCrypto.sanitizeFileName("lpt1.tar.gz"))

    val dav = MockDav()
    val endpoint = dav.start()
    val prefix = "clipvault-b01"
    val passphrase = "clipvault-b01-passphrase"
    val nowMs = 1_800_000_000_000L
    val storage = InMemoryTransferStorage(
      StoredSyncConfig(endpoint = endpoint, prefix = prefix, username = "", password = "", passphrase = passphrase),
    )
    val manager = NativeTransferManager(storage = storage, clock = { nowMs })
    try {
      val item200 = manager.uploadStream(
        displayName = "keep-200.txt",
        plaintextSize = 4,
        sourceOpener = { ByteArrayInputStream("keep".toByteArray()) },
      )
      val item503 = manager.uploadStream(
        displayName = "keep-503.txt",
        plaintextSize = 4,
        sourceOpener = { ByteArrayInputStream("hold".toByteArray()) },
      )
      val sdf = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US).apply {
        timeZone = TimeZone.getTimeZone("UTC")
      }
      val oldDate = sdf.format(Date(nowMs - 30L * 3600L * 1000L))
      // Simulate WebDAV 207 partial failure omitting both .meta.enc entries from PROPFIND
      dav.omittedFromList.add("$prefix/transfers/items/${item200.id}.meta.enc")
      dav.mtimes["$prefix/transfers/data/${item200.id}.bin.enc"] = oldDate
      dav.omittedFromList.add("$prefix/transfers/items/${item503.id}.meta.enc")
      dav.errorOnGet.add("$prefix/transfers/items/${item503.id}.meta.enc")
      dav.mtimes["$prefix/transfers/data/${item503.id}.bin.enc"] = oldDate
      // Confirmed orphan whose direct meta GET returns 404
      val realOrphan = "$prefix/transfers/data/44444444444444444444444444444444.bin.enc"
      dav.putRaw(realOrphan, byteArrayOf(9), oldDate)

      NativeTransferManager.clearSweepCacheForTest()
      manager.listTransfers(forceSweep = true)

      assertTrue("Direct GET 200 meta must prevent data deletion (GPT B01)", dav.files.containsKey("$prefix/transfers/data/${item200.id}.bin.enc"))
      assertTrue("Direct GET 503 meta must prevent data deletion (GPT B01)", dav.files.containsKey("$prefix/transfers/data/${item503.id}.bin.enc"))
      assertFalse("Confirmed 404 orphan >24h must be swept", dav.files.containsKey(realOrphan))

      // Concurrent cancellation during slow streaming upload (GPT B05 / Neon B1)
      val slowOpId = "op-slow-cancel-test"
      val startedLatch = java.util.concurrent.CountDownLatch(1)
      val cancelId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      val slowInput = object : java.io.InputStream() {
        var remaining = 200_000
        override fun read(): Int = -1
        override fun read(b: ByteArray, off: Int, len: Int): Int {
          if (remaining <= 0) return -1
          startedLatch.countDown()
          try { Thread.sleep(25) } catch (_: InterruptedException) {}
          val n = minOf(len, 4096, remaining)
          remaining -= n
          return n
        }
      }
      val executor = java.util.concurrent.Executors.newSingleThreadExecutor()
      try {
        val future = executor.submit<Unit> {
          manager.uploadStream(
            displayName = "slow.bin",
            plaintextSize = 200_000L,
            sourceOpener = { slowInput },
            opId = slowOpId,
            transferId = cancelId,
          )
        }
        assertTrue(startedLatch.await(5, java.util.concurrent.TimeUnit.SECONDS))
        NativeTransferManager.cancel(slowOpId)
        try {
          future.get(10, java.util.concurrent.TimeUnit.SECONDS)
          fail("Cancelled upload must fail")
        } catch (_: java.util.concurrent.ExecutionException) {
          // expected cancellation
        }
        assertFalse("Cancelled upload must never publish meta", dav.files.containsKey("$prefix/transfers/items/$cancelId.meta.enc"))
        assertFalse("Cancelled upload must clean partial data", dav.files.containsKey("$prefix/transfers/data/$cancelId.bin.enc"))
      } finally {
        executor.shutdownNow()
      }
    } finally {
      dav.close()
    }
  }

  @Test
  fun testCrossOriginGetStreamRedirectStripsAuthorization() {
    val target = MockWebServer()
    val origin = MockWebServer()
    try {
      target.enqueue(MockResponse().setResponseCode(200).setBody("stream-ok"))
      target.start()
      val targetUrl = target.url("/cdn/file.bin").toString()

      origin.enqueue(MockResponse().setResponseCode(302).addHeader("Location", targetUrl))
      origin.start()
      val dav = WebDavClient(origin.url("/dav").toString(), username = "alice", password = "secret")
      var body = ""
      val found = dav.getStream("transfers/data/test.bin.enc") { input, _ ->
        body = input.readBytes().toString(Charsets.UTF_8)
      }
      assertTrue(found)
      assertEquals("stream-ok", body)
      val targetReq = target.takeRequest()
      assertEquals(null, targetReq.getHeader("Authorization"))

      // Redirect with embedded credentials must be rejected (Neon P2-5)
      val credUrl = targetUrl.replace("http://", "http://evil:pass@")
      origin.enqueue(MockResponse().setResponseCode(302).addHeader("Location", credUrl))
      try {
        dav.getStream("transfers/data/cred.bin.enc") { _, _ -> }
        fail("Redirect with credentials must be rejected")
      } catch (_: java.io.IOException) {
        // expected
      }
    } finally {
      origin.shutdown()
      target.shutdown()
    }
  }
}
