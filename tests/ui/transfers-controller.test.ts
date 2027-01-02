import { describe, expect, it, vi } from 'vitest'
import type { NativeTransferItem, NativeTransferUploadResult } from '../../modules/clipvault-native/src'
import {
  DEFAULT_TRANSFER_SOFT_LIMIT_BYTES,
  TransfersSessionController,
  type TransferBridgeApi,
  type TransfersControllerState,
} from '../../src/ui/transfers-controller'

function makeItem(id: string, name: string, createdAt: number): NativeTransferItem {
  return {
    id,
    version: 1,
    layout: 'single',
    name,
    size: 1024,
    mime: 'application/pdf',
    sha256: 'a'.repeat(64),
    chunkSize: 65536,
    createdAt,
    senderDeviceId: 'desktop-win',
    senderLabel: 'Windows',
  }
}

function makeMockBridge(overrides: Partial<TransferBridgeApi> = {}): TransferBridgeApi {
  return {
    getTransferSoftLimitBytes: vi.fn(async () => DEFAULT_TRANSFER_SOFT_LIMIT_BYTES),
    setTransferSoftLimitBytes: vi.fn(async () => true),
    listTransfers: vi.fn(async () => []),
    pickTransferFiles: vi.fn(async () => []),
    uploadTransferUri: vi.fn(async () => ({})),
    downloadTransferToDownloads: vi.fn(async (_id, _opId) => ({
      savedUriOrPath: 'content://downloads/1',
      cancelled: false,
      fileName: 'doc.pdf',
      sha256: 'a'.repeat(64),
    })),
    openTransferFile: vi.fn(async () => ({ opened: true, fileName: 'doc.pdf' })),
    deleteTransfer: vi.fn(async () => true),
    cancelTransfer: vi.fn(async () => true),
    ...overrides,
  }
}

describe('TransfersSessionController (self-contained unit tests)', () => {
  it('lists items sorted newest-first, supports delete, and persists soft limit', async () => {
    const older = makeItem('00000000000000000000000000000001', 'old.pdf', 1000)
    const newer = makeItem('00000000000000000000000000000002', 'new.pdf', 2000)
    const bridge = makeMockBridge({
      listTransfers: vi.fn(async () => [older, newer]),
    })
    let latest!: TransfersControllerState
    const toasts: string[] = []
    const ctrl = new TransfersSessionController({
      bridge,
      onStateChange: (s) => {
        latest = s
      },
      onToast: (m) => toasts.push(m),
    })

    await ctrl.refresh(true)
    expect(latest.items.map((it) => it.id)).toEqual([newer.id, older.id])
    expect(latest.hasLoadedOnce).toBe(true)

    await ctrl.updateSoftLimit(50 * 1024 * 1024)
    expect(bridge.setTransferSoftLimitBytes).toHaveBeenCalledWith(50 * 1024 * 1024)
    expect(latest.softLimitBytes).toBe(50 * 1024 * 1024)

    const deleted = await ctrl.deleteTransfer(newer.id)
    expect(deleted).toBe(true)
    expect(latest.items.map((it) => it.id)).toEqual([older.id])
    expect(toasts.some((m) => m.includes('删除'))).toBe(true)
  })

  it('pauses upload queue on soft-limit exceed and resumes after confirm or skip', async () => {
    const bigItem = makeItem('11111111111111111111111111111111', 'big.zip', 5000)
    const smallItem = makeItem('22222222222222222222222222222222', 'small.txt', 6000)
    const calls: Array<{ uri: string; allowOversize: boolean }> = []
    const bridge = makeMockBridge({
      uploadTransferUri: vi.fn(async (uri, allowOversize): Promise<NativeTransferUploadResult> => {
        calls.push({ uri, allowOversize })
        if (uri === 'content://big' && !allowOversize) {
          return {
            softLimitExceeded: {
              code: 'TRANSFER_SOFT_LIMIT_EXCEEDED',
              uriString: uri,
              fileName: 'big.zip',
              size: 180 * 1024 * 1024,
              limitBytes: 100 * 1024 * 1024,
            },
          }
        }
        if (uri === 'content://big') return { item: bigItem }
        return { item: smallItem }
      }),
    })

    const ctrl = new TransfersSessionController({
      bridge,
      onStateChange: () => undefined,
    })

    await ctrl.enqueueUploadUris(['content://big', 'content://small'])
    expect(ctrl.getState().pendingOversize?.fileName).toBe('big.zip')
    expect(ctrl.getState().pendingQueueCount).toBe(1)
    expect(calls).toEqual([{ uri: 'content://big', allowOversize: false }])

    await ctrl.confirmPendingOversize()
    expect(ctrl.getState().pendingOversize).toBeNull()
    expect(ctrl.getState().pendingQueueCount).toBe(0)
    expect(calls).toEqual([
      { uri: 'content://big', allowOversize: false },
      { uri: 'content://big', allowOversize: true },
      { uri: 'content://small', allowOversize: false },
    ])
    expect(ctrl.getState().items.map((it) => it.id)).toEqual([smallItem.id, bigItem.id])
  })

  it('isolates stale async responses across config switches and dispose()', async () => {
    let resolveOldRefresh!: (items: NativeTransferItem[]) => void
    const oldRefreshPromise = new Promise<NativeTransferItem[]>((resolve) => {
      resolveOldRefresh = resolve
    })
    const staleItem = makeItem('99999999999999999999999999999999', 'stale-server.pdf', 9000)
    const freshItem = makeItem('88888888888888888888888888888888', 'fresh-server.pdf', 9500)

    let refreshCall = 0
    const bridge = makeMockBridge({
      listTransfers: vi.fn(() => {
        refreshCall += 1
        return refreshCall === 1 ? oldRefreshPromise : Promise.resolve([freshItem])
      }),
    })

    const ctrl = new TransfersSessionController({
      bridge,
      onStateChange: () => undefined,
    })

    const p1 = ctrl.refresh(false)
    // User switches server/prefix while old request is still in-flight
    ctrl.resetForConfigChange(true)
    // Wait for new server's refresh to resolve
    await Promise.resolve()
    await Promise.resolve()
    // Now the stale request finally resolves — MUST be ignored!
    resolveOldRefresh([staleItem])
    await p1

    expect(ctrl.getState().items.map((it) => it.id)).toEqual([freshItem.id])
    expect(bridge.cancelTransfer).toHaveBeenCalledWith(null)

    ctrl.dispose()
    ctrl.handleProgressEvent({
      opId: 'op-stale',
      direction: 'upload',
      fileName: 'ghost.bin',
      transferredBytes: 10,
      totalBytes: 100,
      status: 'running',
    })
    expect(ctrl.getState().activeOp).toBeNull()
  })

  it('tracks matching opId progress events and ignores unrelated opIds; cancelActive clears queue', async () => {
    let resolveUpload!: (v: NativeTransferUploadResult) => void
    const bridge = makeMockBridge({
      uploadTransferUri: vi.fn(
        () =>
          new Promise<NativeTransferUploadResult>((resolve) => {
            resolveUpload = resolve
          }),
      ),
    })

    const ctrl = new TransfersSessionController({
      bridge,
      onStateChange: () => undefined,
      createOpId: () => 'op-fixed-1',
    })

    const uploadPromise = ctrl.enqueueUploadUris(['content://one', 'content://two'])
    ctrl.handleProgressEvent({
      opId: 'op-other',
      direction: 'upload',
      fileName: 'wrong.bin',
      transferredBytes: 50,
      totalBytes: 100,
      status: 'running',
    })
    expect(ctrl.getState().activeOp?.fileName).toBe('准备加密上传…')

    ctrl.handleProgressEvent({
      opId: 'op-fixed-1',
      direction: 'upload',
      fileName: 'one.bin',
      transferredBytes: 65536,
      totalBytes: 131072,
      status: 'running',
    })
    expect(ctrl.getState().activeOp?.transferredBytes).toBe(65536)

    await ctrl.cancelActive()
    expect(bridge.cancelTransfer).toHaveBeenCalledWith('op-fixed-1')
    expect(ctrl.getState().activeOp).toBeNull()
    expect(ctrl.getState().pendingQueueCount).toBe(0)
    resolveUpload({})
    await uploadPromise

    // Even if native bridge later resolves with a late item after cancellation,
    // controller MUST discard it and MUST NOT append or toast success (GPT B05).
    const toasts: string[] = []
    let resolveLate!: (v: NativeTransferUploadResult) => void
    const ctrl2 = new TransfersSessionController({
      bridge: makeMockBridge({
        uploadTransferUri: vi.fn(
          () =>
            new Promise<NativeTransferUploadResult>((resolve) => {
              resolveLate = resolve
            }),
        ),
      }),
      onStateChange: () => undefined,
      onToast: (m) => toasts.push(m),
      createOpId: () => 'op-cancel-late',
    })
    const p2 = ctrl2.enqueueUploadUris(['content://late'])
    await ctrl2.cancelActive()
    resolveLate({ item: makeItem('33333333333333333333333333333333', 'late.bin', 9999) })
    await p2
    expect(ctrl2.getState().items).toEqual([])
    expect(toasts).toEqual(['已取消传输'])
  })

  it('invalidates stale list and reloads when vault salt rotation is notified (GPT B06)', async () => {
    const oldItem = makeItem('44444444444444444444444444444444', 'old-salt.pdf', 1000)
    const newItem = makeItem('55555555555555555555555555555555', 'new-salt.pdf', 2000)
    let call = 0
    const bridge = makeMockBridge({
      listTransfers: vi.fn(async () => {
        call += 1
        return call === 1 ? [oldItem] : [newItem]
      }),
    })
    const ctrl = new TransfersSessionController({
      bridge,
      onStateChange: () => undefined,
    })
    await ctrl.refresh(false)
    expect(ctrl.getState().items.map((i) => i.id)).toEqual([oldItem.id])

    ctrl.handleVaultSaltChanged()
    await Promise.resolve()
    await Promise.resolve()
    expect(ctrl.getState().items.map((i) => i.id)).toEqual([newItem.id])
  })

  it('discards out-of-order stale refresh responses after salt rotation, upload, or delete (GPT R2-03)', async () => {
    const oldItem = makeItem('66666666666666666666666666666661', 'a.txt', 1000)
    const rotatedItem = makeItem('66666666666666666666666666666662', 'b.txt', 2000)
    const uploadedItem = makeItem('66666666666666666666666666666663', 'c.txt', 3000)

    // 1. Out-of-order salt rotation: slow refresh #1 resolves AFTER new refresh #2
    let resolveList1!: (items: NativeTransferItem[]) => void
    let resolveList2!: (items: NativeTransferItem[]) => void
    let listCall = 0
    const bridge1 = makeMockBridge({
      listTransfers: vi.fn(
        () =>
          new Promise<NativeTransferItem[]>((resolve) => {
            listCall += 1
            if (listCall === 1) resolveList1 = resolve
            else resolveList2 = resolve
          }),
      ),
    })
    const ctrl1 = new TransfersSessionController({ bridge: bridge1, onStateChange: () => undefined })
    const r1 = ctrl1.refresh(false)
    ctrl1.handleVaultSaltChanged()
    resolveList2([rotatedItem])
    await Promise.resolve()
    await Promise.resolve()
    expect(ctrl1.getState().items.map((i) => i.id)).toEqual([rotatedItem.id])
    expect(ctrl1.getState().loading).toBe(false)
    // Now stale refresh #1 resolves late — MUST NOT overwrite b.txt with a.txt!
    resolveList1([oldItem])
    await r1
    expect(ctrl1.getState().items.map((i) => i.id)).toEqual([rotatedItem.id])
    expect(ctrl1.getState().loading).toBe(false)

    // 2. Slow refresh resolves AFTER upload succeeds — MUST NOT remove uploadedItem
    let resolveSlowUploadList!: (items: NativeTransferItem[]) => void
    const bridge2 = makeMockBridge({
      listTransfers: vi.fn(
        () => new Promise<NativeTransferItem[]>((resolve) => { resolveSlowUploadList = resolve }),
      ),
      uploadTransferUri: vi.fn(async () => ({ item: uploadedItem })),
    })
    const ctrl2 = new TransfersSessionController({ bridge: bridge2, onStateChange: () => undefined })
    const slowR2 = ctrl2.refresh(false)
    await ctrl2.enqueueUploadUris(['content://c'])
    expect(ctrl2.getState().items.map((i) => i.id)).toEqual([uploadedItem.id])
    expect(ctrl2.getState().loading).toBe(false)
    resolveSlowUploadList([oldItem])
    await slowR2
    expect(ctrl2.getState().items.map((i) => i.id)).toEqual([uploadedItem.id])

    // 3. Slow refresh resolves AFTER delete succeeds — MUST NOT resurrect deleted item
    let resolveSlowDelList!: (items: NativeTransferItem[]) => void
    let delListCall = 0
    const bridge3 = makeMockBridge({
      listTransfers: vi.fn(() => {
        delListCall += 1
        if (delListCall === 1) return Promise.resolve([oldItem])
        return new Promise<NativeTransferItem[]>((resolve) => { resolveSlowDelList = resolve })
      }),
    })
    const ctrl3 = new TransfersSessionController({ bridge: bridge3, onStateChange: () => undefined })
    await ctrl3.refresh(false)
    const slowR3 = ctrl3.refresh(false)
    await ctrl3.deleteTransfer(oldItem.id)
    expect(ctrl3.getState().items).toEqual([])
    expect(ctrl3.getState().loading).toBe(false)
    resolveSlowDelList([oldItem])
    await slowR3
    expect(ctrl3.getState().items).toEqual([])
  })

  it('routes explicit inbox/asr uploads with asrHint independently of transfers without audio suffix hijacking', async () => {
    const asrItem: NativeTransferItem = {
      ...makeItem('77777777777777777777777777777771', 'meeting.m4a', 4000),
      mime: 'audio/mp4',
      asrHint: { title: '架构讨论', participants: ['我', 'HR'], speakers: 2 },
    }
    const normalAudio = {
      ...makeItem('77777777777777777777777777777772', 'normal-audio.m4a', 4100),
      mime: 'audio/mp4',
    }
    const uploadCalls: Array<{ uri: string; ns: string; hintJson: string }> = []
    const listCalls: string[] = []
    const bridge = makeMockBridge({
      listTransfers: vi.fn(async (_sweep, ns) => {
        listCalls.push(ns)
        return ns === 'inbox/asr' ? [asrItem] : [normalAudio]
      }),
      uploadTransferUri: vi.fn(async (uri, _allow, _opId, ns, hintJson) => {
        uploadCalls.push({ uri, ns, hintJson })
        return { item: ns === 'inbox/asr' ? asrItem : normalAudio }
      }),
    })

    const ctrl = new TransfersSessionController({ bridge, onStateChange: () => undefined })
    // Normal upload of an .m4a file stays strictly in `transfers`
    await ctrl.enqueueUploadUris(['content://normal-audio.m4a'], 'transfers')
    expect(uploadCalls[0]).toEqual({ uri: 'content://normal-audio.m4a', ns: 'transfers', hintJson: '' })
    expect(ctrl.getState().items.map((i) => i.id)).toEqual([normalAudio.id])

    // Explicit send to inbox/asr sends serialized asrHint and isolates list state
    ctrl.setNamespace('inbox/asr', false)
    await ctrl.enqueueUploadUris(['content://meeting.m4a'], 'inbox/asr', {
      title: ' 架构讨论 ',
      participants: ['我', ' HR '],
      speakers: 2,
    })
    expect(uploadCalls[1]).toEqual({
      uri: 'content://meeting.m4a',
      ns: 'inbox/asr',
      hintJson: JSON.stringify({ title: '架构讨论', participants: ['我', 'HR'], speakers: 2 }),
    })
    expect(ctrl.getState().items.map((i) => i.id)).toEqual([asrItem.id])

    await ctrl.refresh(false)
    expect(listCalls).toEqual(['inbox/asr'])
  })
})
