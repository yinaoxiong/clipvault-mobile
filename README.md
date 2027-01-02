# ClipVault Mobile (Android 一期)

ClipVault 桌面端（`utools-clipvault`，纯 Manifest v2）的 Android 端轻客户端，基于 Expo (React Native) + 本地 Kotlin 原生模块实现，同步链路与桌面端逐字节互通，架构预留 iOS 扩展位。

## 功能概览

- **端到端加密 WebDAV 同步**：采用与桌面端一致的 `scrypt(16384, 8, 1)` + `AES-256-GCM` + `gzip` + 纯 Manifest v2 协议，详细协议约定见 [docs/protocol-mobile.md](docs/protocol-mobile.md)。
- **历史查看与按需拉图**：支持浅/深色自动切换、搜索、按全部 / 文本 / 图片 / 收藏筛选、下拉刷新、卡片右侧一键复制、详情抽屉查看与原图按需缓存。
- **独立跨网加密「文件快传」**：在 `<prefix>/transfers/` 独立命名空间内复用同一 `vault.json` 主口令，通过 HKDF-SHA256 做域隔离与一文件一密钥，采用 64 KiB 流式 AES-256-GCM（`CVF1`）与桌面端双向收发文件；支持默认 100 MiB 可调软上限（超限二次确认放行）、按需流式下载到系统下载目录（API 29+ MediaStore / API 24–28 SAF）或受限 FileProvider 用其他应用打开、永不自动过期（仅手动从云端删除），不混入剪贴板历史。
- **零冗余权限存图与收发文件**：选文件通过系统 SAF，保存图片与文件通过原生 `MediaStore` / SAF 零权限写入，不申请相册或存储读写、相机、悬浮窗、无障碍或前台常驻服务权限（APK 仅含 `INTERNET` 与 `VIBRATE`）。
- **系统分享智能路由与快捷发送入口**（手机端不做后台常驻监听）：
  1. App 主界面「发剪贴板」与「文件快传 → + 发文件」；
  2. 系统分享菜单选择「发送到 ClipVault」：纯文本与 `< 10 MiB` 单张图片走快传剪贴板（HEIC/HEIF 自动转码），多选文件、文档（含 `.txt` 文本文件）与 `≥ 10 MiB` 大图自动转入「文件快传」页流式加密发送；
  3. 系统下拉快捷磁贴「发到 ClipVault」（点击后 0.2s 透明窗获焦读取系统剪贴板并发送，自动跳过带 `EXTRA_IS_SENSITIVE` 标记的敏感剪贴板内容）。

## 日常开发与测试

```bash
# 类型检查
npm run typecheck

# 仓内自包含单测（含 Golden Vectors + node:sqlite 真实 SQL 事务，无需桌面仓库）
npm test

# 跨仓桌面端真实互操作测试（需指向基于 9085b01 且含快传模块的桌面仓）
UTOOLS_CLIPVAULT_DIR=<path/to/utools-clipvault> npm run test:desktop-interop

# 从只读桌面仓重新导出 Golden Test Vectors
UTOOLS_CLIPVAULT_DIR=<path/to/utools-clipvault> npm run export:golden-vectors
```

## 本地 Docker Android 构建与签名（一应用一钥匙）

仓库支持在 WSL / Linux 下通过轻量 Docker 容器（`.devcontainer/` 与 `docker/android-builder/Dockerfile`）执行无私钥编译，并在容器外离线签名：

```bash
# 1. 构建本地 Android 编译镜像（仅首次）
docker build -t clipvault-android-builder:local -f docker/android-builder/Dockerfile .

# 2. 运行 Kotlin 原生单元测试（并导出 kotlin-interop-out 供跨仓互验）
node scripts/run-docker-android.mjs \
  "npx expo prebuild --platform android --clean --no-install && cd android && ./gradlew :clipvault-native:testReleaseUnitTest --no-daemon --max-workers=2 -Dorg.gradle.parallel=false"

# 3. 无私钥编译 arm64-v8a release APK 并离线签名验签（默认输出到 ./release/）
npm run android:build-local
```

### 签名密钥管理与 Bitwarden 备份

本应用使用独立的 PKCS12 签名密钥（不与其他应用共用）。仓库内仅提交公开的证书信息 [scripts/android-signing.json](scripts/android-signing.json)（含 `alias` 与 `certificateSha256`），不包含任何私钥或密码。

本地签名脚本 `scripts/build-android-local.mjs` 按以下顺序查找私钥和密码，不硬编码用户名：

1. 环境变量 `ANDROID_SIGNING_KEYSTORE`、`ANDROID_SIGNING_PASSWORD_FILE`、`ANDROID_SIGNING_DIR` 或 `ANDROID_SIGNING_PASSWORD`；
2. 默认回退到中性目录 `${XDG_CONFIG_HOME:-$HOME/.config}/android-signing/`（目录权限 `700`）下的 `clipvault-release.p12`（`600`）与 `clipvault-release.pass`（`600`）；
3. 若你备份后删除了本地 `.pass` 文件，脚本会通过隐藏交互提示或 `stdin` 读取签名密码。

**换机 / 备份建议**：请将 `~/.config/android-signing/clipvault-release.p12`（作为附件或 Base64）与密码备份至个人密码管理器（如 Bitwarden）；备份完成后，可按需删除本机 `.pass` 文件，仅保留 `.p12`，或按需在换机时恢复到相同中性目录。

## 独立临时 Android 15 模拟器冒烟测试

先安装 Maestro CLI（CI 使用 2.14.0）和 Node.js 22.13 以上版本。若本机已有只读 Android 15 x86_64 SDK（通过 `--sdk` 或环境变量 `CLIPVAULT_ANDROID_SDK` / `ANDROID_HOME` 指定），可用以下方式先编出 `x86_64` 签名包，再在 `/tmp/clipvault-avd-*` 独立临时 AVD 上跑完冷启动与回环 WebDAV 冒烟（自动清理临时 AVD，不触碰本机其他 AVD，也不会执行 `adb kill-server`）：

```bash
node scripts/build-android-local.mjs --arch x86_64 --out /tmp/clipvault-local-out
node scripts/smoke-android-emulator.mjs --apk /tmp/clipvault-local-out/clipvault-mobile-v0.1.0-x86_64.apk --sdk "$ANDROID_HOME" --port 5574
rm -rf /tmp/clipvault-local-out
```

## 日常检查与 Android 17 测试

在仓库根目录运行 `npm ci && npm run check`。检查依次执行 TypeScript、Hooks ESLint、Vitest 3 和独立的 Jest 29 组件测试。RNTL 13 与 jest-expo 共用 React 19.2.3 对应的渲染器。

分支代码推送、PR 和手动触发会运行 `.github/workflows/ci.yml`。三个任务分别检查 JS、运行 Kotlin JVM 单测和互操作校验、启动 Android 17 模拟器。模拟器使用 KVM 和 16 KiB 页，旧版与当前版 x86_64 APK 用同一张临时证书签名。Maestro 通过 adb reverse 访问仅监听 127.0.0.1 的测试 WebDAV，检查覆装前后的历史记录、密钥持久化和分享上传。失败时查看 android-smoke-failure 中的 logcat 与截图。

发布工作流复用上述检查，全部通过后才会构建并签名 arm64 APK。生产签名密钥只传给最后的签名步骤。

## GitHub Actions 自动构建与发布

`.github/workflows/android-release.yml` 仅在以下两种情况触发：

- 推送语义化版本标签 `v*.*.*`：自动完成单测、Kotlin 互操作核验、无私钥构建、16 KiB 页对齐签名、证书指纹比对、权限检查，并发布 GitHub Release（附带签名 APK 与 `SHA256SUMS.txt`）。
- 手动触发 `workflow_dispatch`：默认 `publish=false`（仅产签名 Artifact 不发 Release）；传入 `publish=true` 时同步发布 Release。

需要在仓库 Secrets 中配置 4 个签名项：`ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`。

## 手机端快捷磁贴使用方式

1. 安装 APK 后先在「同步设置」页填写 WebDAV 地址、账号、密码和端到端加密口令，点击「测试连接并保存」（凭据经 Android Keystore 加密存储）。
2. 从手机屏幕顶部下拉两次打开快捷开关面板，点击编辑按钮，将 **「发到 ClipVault」** 拖入常用磁贴区。
3. 日常复制内容后下拉点一下磁贴，透明窗会短暂闪过并直接加密上传当前剪贴板内容到云端。
