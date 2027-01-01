package com.yinaoxiong.clipvault.nativebridge

import androidx.core.content.FileProvider

/**
 * Dedicated FileProvider subclass scoped exclusively to cache-path `transfer-open/`
 * via `@xml/clipvault_transfer_file_paths`, preventing manifest merger collisions with
 * any transitive AndroidX / Expo FileProvider declarations.
 */
class ClipVaultTransferFileProvider : FileProvider()
