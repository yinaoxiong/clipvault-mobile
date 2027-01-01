# iOS Native Module Parity Contract (Phase 2)

`modules/clipvault-native/src/index.ts` defines the platform-neutral JS bridge contract.
Phase 1 ships the Android Kotlin implementation under `android/`.

When adding iOS support in Phase 2, add `ios/ClipVaultNativeModule.swift` (and append `"ios"` to `expo-module.config.json`) backed by:
- **Crypto**: `CryptoKit` (`AES.GCM`, `HMAC<SHA256>`, `SHA256`) + `scrypt(N=16384, r=8, p=1, dkLen=32)` + `Compression` (`zlib`/`gzip`), keeping the exact `nonce(12B) || tag(16B) || ciphertext` wire envelope.
- **Credential Storage**: iOS Keychain (`kSecClassGenericPassword`, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) + App Group shared container for Share Extension parity.
- **Gallery Save**: `PHPhotoLibrary` (`PHAssetCreationRequest.forAsset()`, add-only authorization `NSPhotoLibraryAddUsageDescription`).
