import type { ClipVaultNativeBridge } from '../../modules/clipvault-native/src'
import { base64ToBytes, bytesToBase64 } from './encoding'
import type { BlobCache, CryptoProvider } from './types'

export function createNativeCryptoProvider(bridge: ClipVaultNativeBridge): CryptoProvider {
  return {
    openVault(passphrase, vaultJson) {
      return bridge.openVault(passphrase, vaultJson)
    },
    decryptRemoteJson(remotePath, keyBase64, envelope, maxBytes) {
      return bridge.decryptRemoteJson(remotePath, keyBase64, bytesToBase64(envelope), maxBytes)
    },
    async decryptRemoteBytes(remotePath, keyBase64, envelope) {
      const b64 = await bridge.decryptRemoteBytes(remotePath, keyBase64, bytesToBase64(envelope))
      return base64ToBytes(b64)
    },
    async encryptRemoteJson(remotePath, keyBase64, jsonUtf8) {
      const b64 = await bridge.encryptRemoteJson(remotePath, keyBase64, jsonUtf8)
      return base64ToBytes(b64)
    },
    async encryptRemoteBytes(remotePath, keyBase64, plainBytes) {
      const b64 = await bridge.encryptRemoteBytes(remotePath, keyBase64, bytesToBase64(plainBytes))
      return base64ToBytes(b64)
    },
    blobRemotePath(prefix, keyBase64, plainHash) {
      return bridge.blobRemotePath(prefix, keyBase64, plainHash)
    },
    sha256Hex(bytes) {
      return bridge.sha256Hex(bytesToBase64(bytes))
    },
  }
}

export function createNativeBlobCache(bridge: ClipVaultNativeBridge): BlobCache {
  return {
    read(hash) {
      return bridge.readLocalBlob(hash)
    },
    async write(hash, plainUtf8) {
      await bridge.writeLocalBlob(hash, plainUtf8)
    },
  }
}
