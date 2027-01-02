import type {
  NativeTransferDownloadResult,
  NativeTransferItem,
  NativeTransferProgressEvent,
  NativeTransferSoftLimitNotice,
  NativeTransferUploadResult,
  TransferAsrHint,
  TransferNamespace,
} from '../../modules/clipvault-native/src'

export const DEFAULT_TRANSFER_SOFT_LIMIT_BYTES = 100 * 1024 * 1024

export interface TransferBridgeApi {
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
}

export interface TransfersControllerState {
  namespace: TransferNamespace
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

interface QueuedUploadTask {
  uriString: string
  namespace: TransferNamespace
  asrHint?: TransferAsrHint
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

function normalizeAsrHintForWire(hint?: TransferAsrHint): TransferAsrHint | undefined {
  if (!hint) return undefined
  const title = hint.title?.trim() || undefined
  const participants = hint.participants?.map((p) => p.trim()).filter(Boolean)
  const speakers = typeof hint.speakers === 'number' && Number.isInteger(hint.speakers) && hint.speakers > 0
    ? hint.speakers
    : undefined
  const out: TransferAsrHint = {}
  if (title) out.title = title
  if (participants && participants.length > 0) out.participants = participants
  if (speakers !== undefined) out.speakers = speakers
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Pure, generation-isolated controller for Android File Transfer & explicit ASR Inbox screen.
 * Guarantees:
 * - Transfers (`transfers`) and ASR Inbox (`inbox/asr`) are physically isolated; audio files sent
 *   via normal transfer are NEVER auto-hijacked into `inbox/asr`.
 * - Config switches or dispose() increment sessionGen and cancel active native calls.
 */
export class TransfersSessionController {
  private readonly createOpId: () => string
  private state: TransfersControllerState = {
    namespace: 'transfers',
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
  private uploadQueue: QueuedUploadTask[] = []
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

  setNamespace(nextNamespace: TransferNamespace, shouldRefresh = true) {
    if (this.disposed || this.state.namespace === nextNamespace) return
    this.listGen += 1
    this.emit({
      namespace: nextNamespace,
      items: [],
      loading: false,
      hasLoadedOnce: false,
      error: null,
    })
    if (shouldRefresh) {
      void this.refresh(false)
    }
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
    const ns = this.state.namespace
    this.emit({ loading: true, error: null })
    try {
      const items = await bridge.listTransfers(forceSweep, ns)
      if (!this.isAlive(gen) || reqListGen !== this.listGen || this.state.namespace !== ns) return
      const sorted = items.slice().sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      this.emit({
        items: sorted,
        loading: false,
        hasLoadedOnce: true,
        error: null,
      })
    } catch (err) {
      if (!this.isAlive(gen) || reqListGen !== this.listGen || this.state.namespace !== ns) return
      const msg = err instanceof Error ? err.message : '加载快传文件列表失败'
      this.emit({ loading: false, hasLoadedOnce: true, error: msg })
      this.deps.onToast?.(msg)
    }
  }

  async pickFiles(): Promise<string[]> {
    const bridge = this.deps.bridge
    if (!bridge) {
      this.deps.onToast?.('原生文件选择模块不可用')
      return []
    }
    const gen = this.sessionGen
    try {
      const uris = await bridge.pickTransferFiles()
      if (!this.isAlive(gen)) return []
      return uris
    } catch (err) {
      if (!this.isAlive(gen)) return []
      this.deps.onToast?.(err instanceof Error ? err.message : '选择文件失败')
      return []
    }
  }

  async pickAndUpload(namespace: TransferNamespace = 'transfers', asrHint?: TransferAsrHint): Promise<void> {
    const uris = await this.pickFiles()
    if (uris.length === 0) return
    await this.enqueueUploadUris(uris, namespace, asrHint)
  }

  async enqueueUploadUris(
    uris: string[],
    namespace: TransferNamespace = 'transfers',
    asrHint?: TransferAsrHint,
  ): Promise<void> {
    const cleaned = uris.map((u) => u.trim()).filter(Boolean)
    if (!cleaned.length || this.disposed) return
    const cleanHint = namespace === 'inbox/asr' ? normalizeAsrHintForWire(asrHint) : undefined
    for (const uriString of cleaned) {
      this.uploadQueue.push({ uriString, namespace, asrHint: cleanHint })
    }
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
      await this.uploadSingleTask(
        {
          uriString: pending.uriString,
          namespace: pending.namespace ?? 'transfers',
          asrHint: pending.asrHint,
        },
        true,
      )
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
        const nextTask = this.uploadQueue.shift()!
        this.emit({ pendingQueueCount: this.uploadQueue.length })
        const pausedForConfirm = await this.uploadSingleTask(nextTask, false)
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

  private async uploadSingleTask(task: QueuedUploadTask, allowOversize: boolean): Promise<boolean> {
    const bridge = this.deps.bridge
    if (!bridge) return false
    const gen = this.sessionGen
    const opId = this.createOpId()
    this.currentOpId = opId
    this.emit({
      activeOp: {
        opId,
        direction: 'upload',
        fileName: task.namespace === 'inbox/asr' ? '准备发去转写…' : '准备加密上传…',
        transferredBytes: 0,
        totalBytes: 0,
        status: 'running',
      },
      error: null,
    })
    try {
      const hintJson = task.asrHint ? JSON.stringify(task.asrHint) : ''
      const res = await bridge.uploadTransferUri(task.uriString, allowOversize, opId, task.namespace, hintJson)
      if (!this.isAlive(gen) || this.cancelledOpIds.has(opId)) return false
      if (this.currentOpId === opId) {
        this.currentOpId = null
        this.emit({ activeOp: null })
      }
      if (res.softLimitExceeded) {
        this.emit({
          pendingOversize: {
            ...res.softLimitExceeded,
            namespace: task.namespace,
            asrHint: task.asrHint,
          },
        })
        return true
      }
      if (res.item) {
        if (this.state.namespace === task.namespace) {
          this.listGen += 1
          this.emit({ items: upsertSortedItems(this.state.items, res.item), loading: false })
        }
        const verb = task.namespace === 'inbox/asr' ? '已加密发去转写' : '已加密发送'
        this.deps.onToast?.(`${verb}：${res.item.name}`)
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
    const ns = this.state.namespace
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
      const res = await bridge.downloadTransferToDownloads(item.id, opId, ns)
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
    const ns = this.state.namespace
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
      await bridge.openTransferFile(item.id, opId, ns)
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
    const ns = this.state.namespace
    try {
      await bridge.deleteTransfer(id, ns)
      if (!this.isAlive(gen) || this.state.namespace !== ns) return false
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
