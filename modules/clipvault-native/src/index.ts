import { requireOptionalNativeModule } from 'expo-modules-core'

export interface NativeSyncConfig {
  endpoint: string
  prefix: string
  username: string
  password: string
  passphrase: string
}

export interface NativeSendResult {
  id: string
  contentHash: string
  kind: 'text' | 'image'
  preview: string
  updatedAt: number
  shardPath: string
  manifestPath: string
  blobPath?: string
  saltChanged?: boolean
}

export type NativeCurrentClipboardResult =
  | { status: 'empty' }
  | { status: 'skipped_sensitive' }
  | ({ status: 'sent' } & NativeSendResult)

export interface NativeTestResult {
  ok: boolean
  vaultExists: boolean
  saltBase64?: string
  keyBase64?: string
}

export interface ClipVaultNativeBridge {
  deriveVaultKey(passphrase: string, saltBase64: string): Promise<string>
  openVault(passphrase: string, vaultJson: string): Promise<{ keyBase64: string; saltBase64: string }>
  decryptRemoteJson(remotePath: string, keyBase64: string, envelopeBase64: string, maxBytes: number): Promise<string>
  decryptRemoteBytes(remotePath: string, keyBase64: string, envelopeBase64: string): Promise<string>
  encryptRemoteJson(remotePath: string, keyBase64: string, jsonUtf8: string): Promise<string>
  encryptRemoteBytes(remotePath: string, keyBase64: string, plainBase64: string): Promise<string>
  blobRemotePath(prefix: string, keyBase64: string, plainHash: string): Promise<string>
  sha256Hex(plainBase64: string): Promise<string>
  saveSyncConfig(configJson: string): Promise<{ saved: boolean; credentialsChanged: boolean }>
  getSyncConfig(): Promise<string | null>
  clearSyncConfig(): Promise<void>
  getDeviceId(): Promise<string>
  testWebDavConnection(configJson: string): Promise<NativeTestResult>
  sendCurrentClipboard(): Promise<NativeCurrentClipboardResult>
  sendClipboardText(text: string): Promise<NativeSendResult>
  sendClipboardImageDataUrl(dataUrl: string): Promise<NativeSendResult>
  drainOutbox(): Promise<string[]>
  consumeSaltChangedFlag(): Promise<boolean>
  readLocalBlob(hash: string): Promise<string | null>
  writeLocalBlob(hash: string, plainUtf8: string): Promise<boolean>
  saveImageToGallery(dataUrl: string, fileName: string): Promise<string>
  isClipboardSensitive(): Promise<boolean>
}

export const clipVaultNative = requireOptionalNativeModule<ClipVaultNativeBridge>('ClipVaultNative')
