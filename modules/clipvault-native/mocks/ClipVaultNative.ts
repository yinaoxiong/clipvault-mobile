import type { ClipVaultNativeBridge } from '../src'

type EventName = Parameters<Required<ClipVaultNativeBridge>['addListener']>[0]
export const eventNames = ['onTransferProgress', 'onPendingSharedFiles', 'onTransferVaultChanged'] as const satisfies readonly EventName[]

// Unexpected I/O should fail a test instead of silently simulating a successful operation.
async function unexpected(): Promise<never> {
  throw new Error('Mock this native operation before using it')
}

export const clipVaultNative: Required<ClipVaultNativeBridge> = {
  deriveVaultKey: unexpected,
  openVault: unexpected,
  decryptRemoteJson: unexpected,
  decryptRemoteBytes: unexpected,
  encryptRemoteJson: unexpected,
  encryptRemoteBytes: unexpected,
  blobRemotePath: unexpected,
  sha256Hex: unexpected,
  saveSyncConfig: async () => ({ saved: true, credentialsChanged: true }),
  getSyncConfig: async () => null,
  clearSyncConfig: unexpected,
  getDeviceId: async () => 'android-test',
  testWebDavConnection: async () => ({ ok: true, vaultExists: true }),
  sendCurrentClipboard: unexpected,
  sendClipboardText: unexpected,
  sendClipboardImageDataUrl: unexpected,
  drainOutbox: async () => [],
  consumeSaltChangedFlag: async () => false,
  readLocalBlob: unexpected,
  writeLocalBlob: unexpected,
  saveImageToGallery: unexpected,
  isClipboardSensitive: async () => false,
  getTransferSoftLimitBytes: async () => 104857600,
  setTransferSoftLimitBytes: async () => true,
  listTransfers: async () => [],
  pickTransferFiles: unexpected,
  uploadTransferUri: unexpected,
  downloadTransferToDownloads: unexpected,
  openTransferFile: unexpected,
  deleteTransfer: unexpected,
  cancelTransfer: async () => true,
  drainPendingSharedFiles: async () => [],
  addListener(name) {
    if (!eventNames.includes(name)) throw new Error('Unknown event: ' + name)
    return { remove() {} }
  },
}

export default clipVaultNative
