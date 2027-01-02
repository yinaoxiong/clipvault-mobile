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

export type TransferNamespace = 'transfers' | 'inbox/asr'

export interface TransferAsrHint {
  title?: string
  participants?: string[]
  speakers?: number
}

export interface NativeTransferItem {
  id: string
  version: number
  layout: string
  name: string
  size: number
  mime: string
  sha256: string
  chunkSize: number
  createdAt: number
  senderDeviceId: string
  senderLabel: string
  asrHint?: TransferAsrHint
  unsupportedLayout?: boolean
}

export interface NativeTransferSoftLimitNotice {
  code: 'TRANSFER_SOFT_LIMIT_EXCEEDED'
  uriString: string
  fileName: string
  size: number
  limitBytes: number
  namespace?: TransferNamespace
  asrHint?: TransferAsrHint
}

export interface NativeTransferUploadResult {
  item?: NativeTransferItem
  softLimitExceeded?: NativeTransferSoftLimitNotice
}

export interface NativeTransferDownloadResult {
  savedUriOrPath: string
  cancelled: boolean
  fileName: string
  sha256: string
}

export interface NativeTransferProgressEvent {
  opId: string
  direction: 'upload' | 'download'
  fileName: string
  transferId?: string
  transferredBytes: number
  totalBytes: number
  status: 'running' | 'completed' | 'cancelled' | 'error'
  error?: string
}

export interface NativePendingSharedFile {
  uriString: string
  mimeType?: string
  namespace?: TransferNamespace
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
  // Encrypted file transfer (CVF1)
  getTransferSoftLimitBytes(): Promise<number>
  setTransferSoftLimitBytes(limitBytes: number): Promise<boolean>
  listTransfers(forceSweep: boolean, namespace: TransferNamespace): Promise<NativeTransferItem[]>
  pickTransferFiles(): Promise<string[]>
  uploadTransferUri(
    uriString: string,
    allowOversize: boolean,
    opId: string,
    namespace: TransferNamespace,
    asrHintJson: string,
  ): Promise<NativeTransferUploadResult>
  downloadTransferToDownloads(
    id: string,
    opId: string,
    namespace: TransferNamespace,
  ): Promise<NativeTransferDownloadResult>
  openTransferFile(
    id: string,
    opId: string,
    namespace: TransferNamespace,
  ): Promise<{ opened: boolean; fileName: string }>
  deleteTransfer(id: string, namespace: TransferNamespace): Promise<boolean>
  cancelTransfer(opId: string | null): Promise<boolean>
  drainPendingSharedFiles(): Promise<NativePendingSharedFile[]>
  addListener?(
    eventName: 'onTransferProgress' | 'onPendingSharedFiles' | 'onTransferVaultChanged',
    listener: (payload: any) => void,
  ): { remove(): void }
}

export const clipVaultNative = requireOptionalNativeModule<ClipVaultNativeBridge>('ClipVaultNative')
