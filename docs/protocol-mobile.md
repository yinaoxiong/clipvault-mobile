# ClipVault Mobile 同步协议与安全设计（Manifest v2）

本文说明 `clipvault-mobile` 与桌面端 `utools-clipvault`（纯 Manifest v2 基线 `9085b01`）的加密格式、远端目录结构与移动端边界约束。

## 1. 加密原语与字节序

桌面端与移动端逐字节对齐以下参数：

| 项目 | 约定 |
|---|---|
| 密钥派生（KDF） | `scrypt(N=16384, r=8, p=1, dkLen=32)`；Kotlin 侧直接调用 `org.bouncycastle.crypto.generators.SCrypt.generate`（不注册为全局 JCA Provider，保留 Android Conscrypt 硬件加速 AES-GCM） |
| 对称加密 | `AES-256-GCM`，12 字节随机 nonce，16 字节 authTag |
| 密文拼接字节序 | **`nonce (12B) || authTag (16B) || ciphertext`**（Kotlin `Cipher.doFinal` 输出为 `ciphertext || tag`，加解密两侧均显式重排） |
| `vault.json` 校验明文 | UTF-8 字符串 `ClipVault encrypted vault v1`，AAD = `clipvault:vault-verifier:v1` |
| 远端对象 AAD | `clipvault:remote:` + 含 prefix 的完整规范远端路径（如 `clipvault:remote:clipvault/manifests/<deviceId>.enc`） |
| 压缩策略与解压上限 | `manifests/`（上限 32 MiB）、`events/`（上限 4 MiB）、`snapshots/`（移动端上限 64 MiB，桌面端上限 512 MiB）均先 `gzip` 再加密，解压按上限流式截断防炸弹；`blobs/` 直接加密原始 UTF-8 JSON 字节（不 gzip） |
| Blob 寻址 | 对原始 JSON 字节计算 `sha256Hex`，再用 `HMAC-SHA256(key, "clipvault:blob-name:" + sha256Hex)` 生成 64 位小写 hex，路径为 `blobs/<hmac前2位>/<hmac>.enc` |
| 记录 ID 与内容哈希 | 手机端发出记录使用独立随机 64 位 hex `id`（与 `contentHash = sha256(canonicalContentJson)` 分离），避免重发已有内容时覆盖桌面端的收藏、置顶、标签与备注，同时保持 blob 按 `contentHash` 去重 |
| JSON 序列化 | 严格遵循 RFC 8259，**禁止将 `/` 转义为 `\/`**（Kotlin 使用 `CanonicalJson.kt`，不调用 `org.json.JSONObject.toString()`），保证内容哈希与事件结构与桌面端逐字节一致 |

## 2. 远端目录结构（纯 Manifest v2）

```text
<prefix>/
  vault.json                           # 明文 JSON：{ version: 1, salt, verifier }
  manifests/<deviceId>.enc             # 各设备独立的 Manifest v2（含 version: 2, deviceId, snapshot, coveredShards, activeShards, gcCoveredThroughSeq, updatedAt）
  snapshots/<deviceId>/<snapshotId>.enc
  events/<deviceId>/<shardId>.enc      # 增量分片数组（每条为 upsert/delete，含 revision: { at, deviceId, seq }）
  blobs/<hmac[0..1]>/<hmac>.enc        # 超过 4 KiB 的文本或图片内容
```

## 3. 移动端读写职责与安全边界

- **Pull（只读远端）**：
  - 按 `manifests/` 下各设备 manifest 的 ETag 做 O(1) 跳过；仅当 manifest 变化时按需读取 `snapshots/` 或增量 `coveredShards` + `activeShards`。
  - 若某 `coveredShard` 返回 `404`（例如被桌面端压缩清理），自动回退读取该设备最新 snapshot 恢复。
  - LWW 合并规则与桌面端一致：按完整 `revision`（`at`、`deviceId`、`seq`）取新；完整 `revision` 相同时 `delete` 优先于 `upsert`。
  - 若 `vault.json` 的 `salt` 或目标配置（含 `endpoint`、`prefix`、`username`）发生变化，立即失效本地缓存的派生密钥并重置 `peer_cursors`。
  - 在校验历史事件前，先检查 `raw?.sensitive === true || raw?.item?.sensitive === true` 并静默跳过，历史敏感记录不入手机本地 SQLite，也不报错。
  - 拉取阶段不删除远端任何文件，不改写其他设备的 manifest，不执行桌面端 7 天远端 GC。
- **Push（仅前台触发、互斥串行）**：
  - 三个前台入口（App 内「发剪贴板」、系统分享菜单 `ShareReceiverActivity`、下拉快捷磁贴 `ClipVaultQuickTileService` + 透明窗 `QuickSendClipboardActivity`）全部经 Kotlin `NativeSender` 的进程内 `ReentrantLock` 串行写出，并与配置切换互斥。
  - 读剪贴板与分享均在单次快照上检查 `ClipDescription.EXTRA_IS_SENSITIVE`（Android 13+）及 API 29–32 兼容键 `android.content.extra.IS_SENSITIVE`，敏感内容直接跳过不上传。
  - 每次写出前先读取远端 `vault.json` 校验 `salt` 与 `verifier`（一致时直接复用缓存派生密钥，免 `scrypt` 开销；盐轮换时重派生并置位游标重置；口令错误或库头缺失时零 PUT 中止），随后预读远端已有 `manifests/<deviceId>.enc`（仅明确 HTTP 404 时才新建，5xx/超时/解密失败立即中止），再依次上传 `blobs/`（按 `contentHash` 去重）→ `events/<deviceId>/<shardId>.enc` → 合并发布 `manifests/<deviceId>.enc`。未发布的 `pendingShards` 按 `endpoint|prefix|username|deviceId|salt` 严格隔离。
  - 图片在流式读取阶段按解码前原始字节严格限制 `< 10 MiB`（边读边截断防 OOM），支持 PNG / JPEG / GIF / WebP / BMP 魔数校验，遇到 HEIC / HEIF 时自动经 `BitmapFactory` 转为 JPEG/PNG 并复查上限后再加密上传。
  - 凭据（WebDAV 密码与加密口令、缓存派生密钥）均经 `AndroidKeyStore` AES-GCM 硬件/系统主密钥加密存放；本地 outbox 仅存轻量元数据，大图片字节缓存至应用私有 `cacheDir/clipvault-blobs/`。
- **网络安全与最小权限**：
  - WebDAV 启用账号密码且非本机回环地址（`localhost` / `127.0.0.1` / `::1`）时强制 HTTPS；`res/xml/network_security_config.xml` 全局 `cleartextTrafficPermitted="false"`，仅放行 `localhost` 与 `127.0.0.1` 供本地回环测试。
  - 存图到相册使用原生 Android `MediaStore.Images.Media.EXTERNAL_CONTENT_URI`，无需申请任何存储/相册/相机/悬浮窗/无障碍权限。APK 仅保留 `INTERNET` 与 `VIBRATE`。

## 4. 跨端测试分层

1. **仓内便携单测（`npm test`）**：完全基于入库的 `fixtures/golden-v2/`（从桌面只读基线 `9085b01` 导出）和 Node 内置 `node:sqlite` 运行真实 SQL 事务与同步状态机，并覆盖前端查询/分页控制器、详情加载防竞态与本地签名密码隐藏输入，无任何外部路径依赖，本机与 GitHub Actions 执行完全相同的断言。
2. **Kotlin 原生单测（`./gradlew :clipvault-native:testReleaseUnitTest`）**：使用 MockWebServer 实跑 `NativeSender`（含盐轮换刷新、跨前缀 `pendingShards` 隔离恢复、流式 10 MiB 截断与并发合并），同时将合成的 7 条分片与 2 个 blob 密文导出至 `modules/clipvault-native/android/build/kotlin-interop-out/`。
3. **跨仓桌面互操作测试（`npm run test:desktop-interop`）**：通过 `UTOOLS_CLIPVAULT_DIR` 加载桌面真实 `SyncEngine` + `ClipboardStore`，同时校验移动端 TypeScript 写出、Kotlin `NativeSender` 写出以及重发已有内容时桌面收藏/置顶/标签/备注完好无损。
