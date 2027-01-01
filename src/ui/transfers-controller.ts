import type {
  NativeTransferDownloadResult,
  NativeTransferItem,
  NativeTransferProgressEvent,
  NativeTransferSoftLimitNotice,
  NativeTransferUploadResult,
} from '../../modules/clipvault-native/src'

export const DEFAULT_TRANSFER_SOFT_LIMIT_BYTES = 100 * 1024 * 1024

export interface TransferBridgeApi {
  getTransferSoftLimitBytes(): Promise<number>
  setTransferSoftLimitBytes(limitBytes: number): Promise<boolean>
  listTransfers(forceSweep: boolean): Promise<NativeTransferItem[]>
  pickTransferFiles(): Promise<string[]>
  uploadTransferUri(uriString: string, allowOversize: boolean, opId: string): Promise<NativeTransferUploadResult>
  downloadTransferToDownloads(id: string, opId: string): Promise<NativeTransferDownloadResult>
  openTransferFile(id: string, opId: string): Promise<{ opened: boolean; fileName: string }>
  deleteTransfer(id: string): Promise<boolean>
  cancelTransfer(opId: string | null): Promise<boolean>
}

export interface TransfersControllerState {
  items: NativeTransferItem[]
  loading: boolean
  hasLoadedOnce: boolean
  error: string | null
  softLimitBytes: number
  activeOp: NativeTransferProgressEvent | null
  pendingOversize: NativeTransferSoftLimitNotice | null
  pendingQueueCount: number
}

export interface TransfersControllerDeps {
  bridge: TransferBridgeApi | null
  onStateChange: (state: TransfersControllerState) => void
  onToast?: (message: string) => void
  createOpId?: () => string
}

let fallbackOpCounter = 0
function defaultCreateOpId(): string {
  fallbackOpCounter += 1
  return `op-${Date.now()}-${fallbackOpCounter}`
}

function upsertSortedItems(items: NativeTransferItem[], incoming: NativeTransferItem): NativeTransferItem[] {
  const filtered = items.filter((it) => it.id !== incoming.id)
  filtered.push(incoming)
  filtered.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
  return filtered
}

/**
 * Pure, generation-isolated controller for Android File Transfer screen.
 * Guarantees:
 * - Config switches or dispose() increment sessionGen and cancel active native calls,
 *   ensuring stale async responses from an old server/prefix can never pollute current state.
 * - Multi-file uploads (SAF picker or Android Share Sheet) run sequentially and pause cleanly
 *   when a file exceeds softLimitBytes until the user confirms or skips it.
 */
export class TransfersSessionController {
  private readonly createOpId: () => string
  private state: TransfersControllerState = {
    items: [],
    loading: false,
    hasLoadedOnce: false,
    error: null,
    softLimitBytes: DEFAULT_TRANSFER_SOFT_LIMIT_BYTES,
    activeOp: null,
    pendingOversize: null,
    pendingQueueCount: 0,
  }
  private sessionGen = 0
  private listGen = 0
  private disposed = false
  private currentOpId: string | null = null
  private cancelledOpIds = new Set<string>()
  private uploadQueue: string[] = []
  private processingQueue = false

  constructor(private readonly deps: TransfersControllerDeps) {
    this.createOpId = deps.createOpId ?? defaultCreateOpId
  }

  getState(): TransfersControllerState {
    return this.state
  }

  private emit(patch: Partial<TransfersControllerState>) {
    this.state = { ...this.state, ...patch }
    if (!this.disposed) {
      this.deps.onStateChange(this.state)
    }
  }

  private isAlive(gen: number): boolean {
    return !this.disposed && gen === this.sessionGen
  }

  async loadSoftLimit(): Promise<number> {
    if (!this.deps.bridge) return this.state.softLimitBytes
    const gen = this.sessionGen
    try {
      const limit = await this.deps.bridge.getTransferSoftLimitBytes()
      if (this.isAlive(gen) && Number.isFinite(limit) && limit >= 0) {
        this.emit({ softLimitBytes: limit })
      }
      return limit
    } catch {
      return this.state.softLimitBytes
    }
  }

  async updateSoftLimit(limitBytes: number): Promise<void> {
    if (!Number.isFinite(limitBytes) || limitBytes < 0) {
      throw new Error('软上限必须是非负数字（0 表示不限制）')
    }
    const normalized = Math.floor(limitBytes)
    if (this.deps.bridge) {
      await this.deps.bridge.setTransferSoftLimitBytes(normalized)
    }
    if (!this.disposed) {
      this.emit({ softLimitBytes: normalized })
    }
  }

  resetForConfigChange(shouldRefresh = false) {
    this.sessionGen += 1
    this.listGen += 1
    this.currentOpId = null
    this.cancelledOpIds.clear()
    this.uploadQueue = []
    this.processingQueue = false
    void this.deps.bridge?.cancelTransfer(null).catch(() => undefined)
    this.emit({
      items: [],
      loading: false,
      hasLoadedOnce: false,
      error: null,
      activeOp: null,
      pendingOversize: null,
      pendingQueueCount: 0,
    })
    if (shouldRefresh) {
      void this.refresh(false)
    }
  }

  /**
   * Called when NativeTransferManager detects a vault.json salt rotation on the same prefix.
   * Invalidates any earlier in-flight listTransfers() via listGen, discards stale items immediately,
   * and reloads from the new vault WITHOUT cancelling an in-flight upload on the new vault key.
   */
  handleVaultSaltChanged() {
    if (this.disposed) return
    this.listGen += 1
    this.emit({
      items: [],
      loading: false,
      hasLoadedOnce: false,
      error: null,
    })
    void this.refresh(false)
  }

  async refresh(forceSweep = false): Promise<void> {
    const bridge = this.deps.bridge
    if (!bridge) return
    const gen = this.sessionGen
    const reqListGen = ++this.listGen
    this.emit({ loading: true, error: null })
    try {
      const items = await bridge.listTransfers(forceSweep)
      if (!this.isAlive(gen) || reqListGen !== this.listGen) return
      const sorted = items.slice().sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      this.emit({
        items: sorted,
        loading: false,
        hasLoadedOnce: true,
        error: null,
      })
    } catch (err) {
      if (!this.isAlive(gen) || reqListGen !== this.listGen) return
      const msg = err instanceof Error ? err.message : '加载快传文件列表失败'
      this.emit({ loading: false, hasLoadedOnce: true, error: msg })
      this.deps.onToast?.(msg)
    }
  }

  async pickAndUpload(): Promise<void> {
    const bridge = this.deps.bridge
    if (!bridge) {
      this.deps.onToast?.('原生文件选择模块不可用')
      return
    }
    const gen = this.sessionGen
    try {
      const uris = await bridge.pickTransferFiles()
      if (!this.isAlive(gen) || uris.length === 0) return
      await this.enqueueUploadUris(uris)
    } catch (err) {
      if (!this.isAlive(gen)) return
      this.deps.onToast?.(err instanceof Error ? err.message : '选择文件失败')
    }
  }

  async enqueueUploadUris(uris: string[]): Promise<void> {
    const cleaned = uris.map((u) => u.trim()).filter(Boolean)
    if (!cleaned.length || this.disposed) return
    this.uploadQueue.push(...cleaned)
    this.emit({ pendingQueueCount: this.uploadQueue.length })
    if (!this.processingQueue && !this.state.pendingOversize) {
      await this.processUploadQueue()
    }
  }

  async confirmPendingOversize(): Promise<void> {
    const pending = this.state.pendingOversize
    if (!pending || this.disposed || this.processingQueue) return
    const gen = this.sessionGen
    this.processingQueue = true
    this.emit({ pendingOversize: null })
    try {
      await this.uploadSingleUri(pending.uriString, true)
    } finally {
      this.processingQueue = false
    }
    if (this.isAlive(gen) && !this.state.pendingOversize) {
      await this.processUploadQueue()
    }
  }

  async skipPendingOversize(): Promise<void> {
    if (!this.state.pendingOversize || this.disposed) return
    this.emit({ pendingOversize: null })
    await this.processUploadQueue()
  }

  private async processUploadQueue(): Promise<void> {
    if (this.processingQueue || this.disposed || this.state.pendingOversize) return
    this.processingQueue = true
    const gen = this.sessionGen
    try {
      while (this.uploadQueue.length > 0 && this.isAlive(gen)) {
        const nextUri = this.uploadQueue.shift()!
        this.emit({ pendingQueueCount: this.uploadQueue.length })
        const pausedForConfirm = await this.uploadSingleUri(nextUri, false)
        if (pausedForConfirm || !this.isAlive(gen)) {
          break
        }
      }
    } finally {
      this.processingQueue = false
      if (this.isAlive(gen)) {
        this.emit({ pendingQueueCount: this.uploadQueue.length })
      }
    }
  }

  private async uploadSingleUri(uriString: string, allowOversize: boolean): Promise<boolean> {
    const bridge = this.deps.bridge
    if (!bridge) return false
    const gen = this.sessionGen
    const opId = this.createOpId()
    this.currentOpId = opId
    this.emit({
      activeOp: {
        opId,
        direction: 'upload',
        fileName: '准备加密上传…',
        transferredBytes: 0,
        totalBytes: 0,
        status: 'running',
      },
      error: null,
    })
    try {
      const res = await bridge.uploadTransferUri(uriString, allowOversize, opId)
      if (!this.isAlive(gen) || this.cancelledOpIds.has(opId)) return false
      if (this.currentOpId === opId) {
        this.currentOpId = null
        this.emit({ activeOp: null })
      }
      if (res.softLimitExceeded) {
        this.emit({ pendingOversize: res.softLimitExceeded })
        return true
      }
      if (res.item) {
        // Supersede any earlier in-flight refresh() so a pre-upload directory snapshot
        // cannot overwrite the newly uploaded item (GPT R2-03).
        this.listGen += 1
        this.emit({ items: upsertSortedItems(this.state.items, res.item), loading: false })
        this.deps.onToast?.(`已加密发送：${res.item.name}`)
      }
      return false
    } catch (err) {
      if (!this.isAlive(gen) || this.cancelledOpIds.has(opId)) return false
      if (this.currentOpId === opId) {
        this.currentOpId = null
        this.emit({ activeOp: null })
      }
      const msg = err instanceof Error ? err.message : '文件上传失败'
      this.deps.onToast?.(msg)
      return false
    }
  }

  async downloadToDownloads(item: NativeTransferItem): Promise<NativeTransferDownloadResult | null> {
    const bridge = this.deps.bridge
    if (!bridge) return null
    if (item.unsupportedLayout) {
      this.deps.onToast?.('该文件格式较新，请升级客户端后再下载')
      return null
    }
    const gen = this.sessionGen
    const opId = this.createOpId()
    this.currentOpId = opId
    this.emit({
      activeOp: {
        opId,
        direction: 'download',
        fileName: item.name,
        transferId: item.id,
        transferredBytes: 0,
        totalBytes: item.size,
        status: 'running',
      },
      error: null,
    })
    try {
      const res = await bridge.downloadTransferToDownloads(item.id, opId)
      if (!this.isAlive(gen) || this.cancelledOpIds.has(opId)) return null
      if (this.currentOpId === opId) {
        this.currentOpId = null
        this.emit({ activeOp: null })
      }
      if (res.cancelled) {
        this.deps.onToast?.('已取消保存')
      } else {
        this.deps.onToast?.(`已保存到下载目录：${res.fileName}`)
      }
      return res
    } catch (err) {
      if (!this.isAlive(gen) || this.cancelledOpIds.has(opId)) return null
      if (this.currentOpId === opId) {
        this.currentOpId = null
        this.emit({ activeOp: null })
      }
      this.deps.onToast?.(err instanceof Error ? err.message : '下载失败')
      return null
    }
  }

  async openFile(item: NativeTransferItem): Promise<boolean> {
    const bridge = this.deps.bridge
    if (!bridge) return false
    if (item.unsupportedLayout) {
      this.deps.onToast?.('该文件格式较新，请升级客户端后再打开')
      return false
    }
    const gen = this.sessionGen
    const opId = this.createOpId()
    this.currentOpId = opId
    this.emit({
      activeOp: {
        opId,
        direction: 'download',
        fileName: item.name,
        transferId: item.id,
        transferredBytes: 0,
        totalBytes: item.size,
        status: 'running',
      },
      error: null,
    })
    try {
      await bridge.openTransferFile(item.id, opId)
      if (!this.isAlive(gen) || this.cancelledOpIds.has(opId)) return false
      if (this.currentOpId === opId) {
        this.currentOpId = null
        this.emit({ activeOp: null })
      }
      return true
    } catch (err) {
      if (!this.isAlive(gen) || this.cancelledOpIds.has(opId)) return false
      if (this.currentOpId === opId) {
        this.currentOpId = null
        this.emit({ activeOp: null })
      }
      this.deps.onToast?.(err instanceof Error ? err.message : '打开文件失败')
      return false
    }
  }

  async deleteTransfer(id: string): Promise<boolean> {
    const bridge = this.deps.bridge
    if (!bridge) return false
    const gen = this.sessionGen
    try {
      await bridge.deleteTransfer(id)
      if (!this.isAlive(gen)) return false
      // Supersede any earlier in-flight refresh() so a pre-delete directory snapshot
      // cannot resurrect the deleted item (GPT R2-03).
      this.listGen += 1
      this.emit({ items: this.state.items.filter((it) => it.id !== id), loading: false })
      this.deps.onToast?.('已从云端删除该文件')
      return true
    } catch (err) {
      if (!this.isAlive(gen)) return false
      this.deps.onToast?.(err instanceof Error ? err.message : '删除失败')
      return false
    }
  }

  async cancelActive(): Promise<void> {
    const opId = this.currentOpId
    if (opId) this.cancelledOpIds.add(opId)
    this.uploadQueue = []
    this.currentOpId = null
    this.emit({ activeOp: null, pendingQueueCount: 0, pendingOversize: null })
    if (this.deps.bridge) {
      await this.deps.bridge.cancelTransfer(opId).catch(() => undefined)
    }
    this.deps.onToast?.('已取消传输')
  }

  handleProgressEvent(ev: NativeTransferProgressEvent) {
    if (this.disposed || !ev.opId || ev.opId !== this.currentOpId) return
    if (ev.status === 'running') {
      this.emit({ activeOp: ev })
    } else {
      this.currentOpId = null
      this.emit({ activeOp: null })
    }
  }

  dispose() {
    this.disposed = true
    this.sessionGen += 1
    this.listGen += 1
    this.currentOpId = null
    this.uploadQueue = []
    this.processingQueue = false
    void this.deps.bridge?.cancelTransfer(null).catch(() => undefined)
  }
}
