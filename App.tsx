import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AppState,
  Pressable,
  StyleSheet,
  Text,
  useColorScheme,
  View,
} from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { StatusBar } from 'expo-status-bar'
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context'
import {
  clipVaultNative,
  type NativeTransferProgressEvent,
  type TransferAsrHint,
  type TransferNamespace,
} from './modules/clipvault-native/src'
import { createNativeBlobCache, createNativeCryptoProvider } from './src/core/crypto-adapter'
import { openExpoSqliteDriver } from './src/core/expo-sqlite-driver'
import { MobileClipboardStore } from './src/core/storage'
import { MobileSyncEngine } from './src/core/sync-engine'
import type { ClipContent, ClipFilter, MobileSyncConfig, StoredClip, SyncStatus } from './src/core/types'
import { WebDavRemoteStore } from './src/core/webdav'
import { getTheme, type ThemeMode } from './src/theme/tokens'
import { DetailSheet } from './src/ui/DetailSheet'
import { HistorySessionController, type HistoryControllerState } from './src/ui/history-controller'
import { HistoryScreen } from './src/ui/HistoryScreen'
import { extractBase64FromDataUrl } from './src/ui/model'
import { SettingsScreen } from './src/ui/SettingsScreen'
import {
  DEFAULT_TRANSFER_SOFT_LIMIT_BYTES,
  TransfersSessionController,
  type TransfersControllerState,
} from './src/ui/transfers-controller'
import { TransfersScreen } from './src/ui/TransfersScreen'

type ActiveTab = 'history' | 'transfers' | 'settings'

function ClipVaultRoot() {
  const systemScheme = useColorScheme()
  const [themeOverride, setThemeOverride] = useState<ThemeMode | null>(null)
  const themeMode: ThemeMode = themeOverride ?? (systemScheme === 'dark' ? 'dark' : 'light')
  const theme = useMemo(() => getTheme(themeMode), [themeMode])

  const [tab, setTab] = useState<ActiveTab>('history')
  const tabRef = useRef<ActiveTab>('history')
  tabRef.current = tab

  const [deviceId, setDeviceId] = useState('')
  const [savedConfig, setSavedConfig] = useState<MobileSyncConfig | null>(null)
  const savedConfigRef = useRef<MobileSyncConfig | null>(null)
  const configReadyRef = useRef(false)

  const [listState, setListState] = useState<HistoryControllerState>({
    items: [],
    totalCount: 0,
    cachedTotalCount: 0,
    keyword: '',
    filter: 'all',
    hasMore: false,
    loadingMore: false,
  })
  const [transfersState, setTransfersState] = useState<TransfersControllerState>({
    namespace: 'transfers',
    items: [],
    loading: false,
    hasLoadedOnce: false,
    error: null,
    softLimitBytes: DEFAULT_TRANSFER_SOFT_LIMIT_BYTES,
    activeOp: null,
    pendingOversize: null,
    pendingQueueCount: 0,
  })
  const [pendingAsrUris, setPendingAsrUris] = useState<string[] | null>(null)
  const [syncStatus, setSyncStatus] = useState<SyncStatus>({ state: 'unconfigured' })
  const [sendingClipboard, setSendingClipboard] = useState(false)
  const [selectedItem, setSelectedItem] = useState<StoredClip | null>(null)
  const [imageThumbnails, setImageThumbnails] = useState<Record<string, string>>({})
  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const storeRef = useRef<MobileClipboardStore | null>(null)
  const engineRef = useRef<MobileSyncEngine | null>(null)
  const controllerRef = useRef<HistorySessionController | null>(null)
  const transfersControllerRef = useRef<TransfersSessionController | null>(null)

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 2600)
  }, [])

  const getStore = useCallback(() => {
    if (!storeRef.current) {
      storeRef.current = new MobileClipboardStore(openExpoSqliteDriver())
    }
    return storeRef.current
  }, [])

  const drainSharedTransfers = useCallback(async () => {
    if (!clipVaultNative || !configReadyRef.current) return
    try {
      const pending = await clipVaultNative.drainPendingSharedFiles()
      if (!pending || pending.length === 0) return
      if (!savedConfigRef.current) {
        setTab('settings')
        showToast('收到分享文件，请先配置 WebDAV 同步后再分享发送')
        return
      }
      setTab('transfers')
      const asrUris = pending.filter((p) => p.namespace === 'inbox/asr').map((p) => p.uriString)
      const normalUris = pending.filter((p) => p.namespace !== 'inbox/asr').map((p) => p.uriString)
      if (normalUris.length > 0) {
        void transfersControllerRef.current?.enqueueUploadUris(normalUris, 'transfers')
      }
      if (asrUris.length > 0) {
        transfersControllerRef.current?.setNamespace('inbox/asr', true)
        setPendingAsrUris(asrUris)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '读取系统分享文件失败')
    }
  }, [showToast])

  const warmThumbnails = useCallback((visibleItems: StoredClip[]) => {
    if (!clipVaultNative) return
    const blobHashes = visibleItems
      .filter((it) => it.kind === 'image' && it.payload.type === 'blob')
      .map((it) => (it.payload as { type: 'blob'; hash: string }).hash)
    if (!blobHashes.length) return
    void Promise.all(
      blobHashes.map(async (hash) => {
        const raw = await clipVaultNative!.readLocalBlob(hash)
        if (!raw) return null
        const parsed = JSON.parse(raw) as ClipContent
        return parsed.kind === 'image' ? ([hash, parsed.dataUrl] as const) : null
      }),
    ).then((pairs) => {
      const updates: Record<string, string> = {}
      for (const pair of pairs) {
        if (pair) updates[pair[0]] = pair[1]
      }
      if (Object.keys(updates).length) {
        setImageThumbnails((prev) => ({ ...prev, ...updates }))
      }
    })
  }, [])

  const buildEngine = useCallback(
    (cfg: MobileSyncConfig | null) => {
      engineRef.current?.dispose()
      if (!cfg || !clipVaultNative) {
        engineRef.current = null
        setSyncStatus({ state: 'unconfigured' })
        return null
      }
      const store = getStore()
      const remote = new WebDavRemoteStore({
        type: 'webdav',
        endpoint: cfg.endpoint,
        username: cfg.username,
        password: cfg.password,
      })
      const engine = new MobileSyncEngine({
        store,
        remote,
        crypto: createNativeCryptoProvider(clipVaultNative),
        blobCache: createNativeBlobCache(clipVaultNative),
        config: cfg,
        drainOutbox: () => clipVaultNative!.drainOutbox(),
        consumeSaltChangedFlag: () => clipVaultNative!.consumeSaltChangedFlag(),
        onStatus: (st) => setSyncStatus(st),
      })
      engineRef.current = engine
      const last = store.getMeta('last_synced_at')
      setSyncStatus({ state: 'idle', ...(last ? { lastSyncedAt: Number(last) } : {}) })
      return engine
    },
    [getStore],
  )

  // Strictly one-time startup initialization (never re-runs on keyword, filter, or tab changes)
  useEffect(() => {
    const store = getStore()
    const transfersCtrl = new TransfersSessionController({
      bridge: clipVaultNative,
      onStateChange: setTransfersState,
      onToast: showToast,
    })
    transfersControllerRef.current = transfersCtrl
    void transfersCtrl.loadSoftLimit()

    const controller = new HistorySessionController({
      queryItems: (q) => store.queryItems(q),
      countAll: () => store.countAll(),
      loadDeviceAndConfig: async () => {
        if (!clipVaultNative) {
          configReadyRef.current = true
          return { deviceId: '', config: null }
        }
        const [devId, cfgJson] = await Promise.all([
          clipVaultNative.getDeviceId(),
          clipVaultNative.getSyncConfig(),
        ])
        const parsed = cfgJson ? (JSON.parse(cfgJson) as MobileSyncConfig) : null
        savedConfigRef.current = parsed
        configReadyRef.current = true
        void drainSharedTransfers()
        return {
          deviceId: devId,
          config: parsed,
        }
      },
      createEngine: (cfg) => buildEngine(cfg),
      onStateChange: (next) => {
        setListState(next)
        warmThumbnails(next.items)
      },
      onDeviceId: setDeviceId,
      onConfigLoaded: (cfg) => {
        savedConfigRef.current = cfg
        setSavedConfig(cfg)
      },
      onError: (err) => showToast(err instanceof Error ? err.message : '初始化失败'),
    })
    controllerRef.current = controller
    void controller.initializeOnce()

    const progressSub = clipVaultNative?.addListener?.('onTransferProgress', (ev: NativeTransferProgressEvent) => {
      transfersCtrl.handleProgressEvent(ev)
    })
    const pendingShareSub = clipVaultNative?.addListener?.('onPendingSharedFiles', () => {
      void drainSharedTransfers()
    })
    const vaultChangedSub = clipVaultNative?.addListener?.('onTransferVaultChanged', () => {
      transfersCtrl.handleVaultSaltChanged()
    })

    const handleStartSendToAsr = useCallback(async () => {
    const ctrl = transfersControllerRef.current
    if (!ctrl) return
    const uris = await ctrl.pickFiles()
    if (uris.length > 0) {
      setPendingAsrUris(uris)
    }
  }, [])

  const handleSubmitAsrModal = useCallback((uris: string[], hint?: TransferAsrHint) => {
    setPendingAsrUris(null)
    const ctrl = transfersControllerRef.current
    if (!ctrl) return
    ctrl.setNamespace('inbox/asr', false)
    void ctrl.enqueueUploadUris(uris, 'inbox/asr', hint)
  }, [])

  const handleSwitchNamespace = useCallback((ns: TransferNamespace) => {
    transfersControllerRef.current?.setNamespace(ns, true)
  }, [])

  return () => {
      progressSub?.remove()
      pendingShareSub?.remove()
      vaultChangedSub?.remove()
      transfersCtrl.dispose()
      if (transfersControllerRef.current === transfersCtrl) {
        transfersControllerRef.current = null
      }
      controller.dispose()
      if (controllerRef.current === controller) {
        controllerRef.current = null
      }
    }
  }, [buildEngine, drainSharedTransfers, getStore, showToast, warmThumbnails])

  // Re-drain native outbox and pending shared transfer files whenever app returns to foreground
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        if (engineRef.current) {
          void engineRef.current.drainLocalOutbox().then((changed) => {
            if (changed) controllerRef.current?.refreshCurrent(false)
          })
        }
        void drainSharedTransfers()
      }
    })
    const handleStartSendToAsr = useCallback(async () => {
    const ctrl = transfersControllerRef.current
    if (!ctrl) return
    const uris = await ctrl.pickFiles()
    if (uris.length > 0) {
      setPendingAsrUris(uris)
    }
  }, [])

  const handleSubmitAsrModal = useCallback((uris: string[], hint?: TransferAsrHint) => {
    setPendingAsrUris(null)
    const ctrl = transfersControllerRef.current
    if (!ctrl) return
    ctrl.setNamespace('inbox/asr', false)
    void ctrl.enqueueUploadUris(uris, 'inbox/asr', hint)
  }, [])

  const handleSwitchNamespace = useCallback((ns: TransferNamespace) => {
    transfersControllerRef.current?.setNamespace(ns, true)
  }, [])

  return () => sub.remove()
  }, [drainSharedTransfers])

  // Auto-load transfer list the first time user opens the Transfers tab when configured
  // (avoid racing with an active cold-start share upload).
  useEffect(() => {
    if (
      tab === 'transfers' &&
      savedConfig &&
      !transfersState.hasLoadedOnce &&
      !transfersState.loading &&
      !transfersState.activeOp
    ) {
      void transfersControllerRef.current?.refresh(false)
    }
  }, [tab, savedConfig, transfersState.hasLoadedOnce, transfersState.loading, transfersState.activeOp])

  const handleKeywordChange = useCallback((nextKeyword: string) => {
    const ctrl = controllerRef.current
    if (!ctrl) return
    ctrl.setQuery(nextKeyword, ctrl.getState().filter)
  }, [])

  const handleFilterChange = useCallback((nextFilter: ClipFilter) => {
    const ctrl = controllerRef.current
    if (!ctrl) return
    ctrl.setQuery(ctrl.getState().keyword, nextFilter)
  }, [])

  const handleLoadMore = useCallback(() => {
    controllerRef.current?.loadMore()
  }, [])

  const triggerPull = useCallback(
    async (silent = false) => {
      const engine = engineRef.current
      if (!engine) {
        if (!silent) showToast('请先在「同步设置」填写 WebDAV 信息')
        return
      }
      try {
        const res = await engine.pull()
        controllerRef.current?.refreshCurrent(false)
        if (!silent) {
          showToast(res.changed ? '已同步最新剪贴板记录' : '已是最新（ETag 未变化）')
        }
      } catch (err) {
        if (!silent) {
          showToast(err instanceof Error ? err.message : '同步失败')
        }
      }
    },
    [showToast],
  )

  const loadContent = useCallback(async (id: string): Promise<ClipContent | null> => {
    const engine = engineRef.current
    if (engine) {
      const content = await engine.fetchItemContent(id)
      if (content?.kind === 'image') {
        const item = getStore().getItem(id)
        if (item?.payload.type === 'blob') {
          const blobHash = item.payload.hash
          setImageThumbnails((prev) => ({ ...prev, [blobHash]: content.dataUrl }))
        }
      }
      return content
    }
    const item = getStore().getItem(id)
    if (!item) return null
    if (item.payload.type === 'inline') return item.payload.content
    if (clipVaultNative) {
      const cached = await clipVaultNative.readLocalBlob(item.payload.hash)
      if (cached) return JSON.parse(cached) as ClipContent
    }
    throw new Error('请先配置 WebDAV 同步以加载云端附件')
  }, [getStore])

  const handleCopyText = useCallback(
    async (text: string) => {
      await Clipboard.setStringAsync(text)
      showToast('已复制到手机剪贴板')
    },
    [showToast],
  )

  const handleCopyImage = useCallback(
    async (dataUrl: string) => {
      const b64 = extractBase64FromDataUrl(dataUrl)
      await Clipboard.setImageAsync(b64)
      showToast('已复制图片到手机剪贴板')
    },
    [showToast],
  )

  const handleSaveImage = useCallback(
    async (dataUrl: string, itemId: string) => {
      if (!clipVaultNative) throw new Error('原生相册模块不可用')
      await clipVaultNative.saveImageToGallery(dataUrl, `clipvault_${itemId.slice(0, 8)}`)
      showToast('图片已保存到相册 Pictures/ClipVault')
    },
    [showToast],
  )

  const handleQuickCopy = useCallback(
    async (item: StoredClip) => {
      try {
        const content = await loadContent(item.id)
        if (!content) {
          showToast('记录内容不可用')
          return
        }
        if (content.kind === 'text') {
          await handleCopyText(content.text)
        } else if (content.kind === 'image') {
          await handleCopyImage(content.dataUrl)
        } else {
          await handleCopyText(content.files.map((f) => f.path).join('\n'))
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : '复制失败')
      }
    },
    [handleCopyImage, handleCopyText, loadContent, showToast],
  )

  const handleSendClipboard = useCallback(async () => {
    if (!clipVaultNative) {
      showToast('原生发送模块不可用')
      return
    }
    if (!savedConfig) {
      setTab('settings')
      showToast('请先配置 WebDAV 同步后再发送')
      return
    }
    setSendingClipboard(true)
    try {
      const result = await clipVaultNative.sendCurrentClipboard()
      if (result.status === 'skipped_sensitive') {
        showToast('已跳过敏感剪贴板内容（不上传云端）')
        return
      }
      if (result.status === 'empty') {
        showToast('当前手机剪贴板为空')
        return
      }
      if (engineRef.current) await engineRef.current.drainLocalOutbox()
      controllerRef.current?.refreshCurrent(false)
      showToast(
        result.kind === 'image'
          ? '已加密发送图片到 WebDAV'
          : '已加密发送到 WebDAV，电脑几秒后可粘贴',
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : '发送失败')
    } finally {
      setSendingClipboard(false)
    }
  }, [savedConfig, showToast])

  const handleTestConnection = useCallback(async (cfg: MobileSyncConfig) => {
    if (!clipVaultNative) throw new Error('原生加密模块不可用')
    const res = await clipVaultNative.testWebDavConnection(JSON.stringify(cfg))
    return { vaultExists: Boolean(res.vaultExists) }
  }, [])

  const handleSaveConfig = useCallback(
    async (cfg: MobileSyncConfig) => {
      if (!clipVaultNative) throw new Error('原生 Keystore 模块不可用')
      await clipVaultNative.saveSyncConfig(JSON.stringify(cfg))
      savedConfigRef.current = cfg
      controllerRef.current?.applySavedConfig(cfg)
      transfersControllerRef.current?.resetForConfigChange(tabRef.current === 'transfers')
    },
    [],
  )

  const handleSaveTransferSoftLimit = useCallback(async (limitBytes: number) => {
    const ctrl = transfersControllerRef.current
    if (!ctrl) throw new Error('快传控制器尚未就绪')
    await ctrl.updateSoftLimit(limitBytes)
  }, [])

  const handleStartSendToAsr = useCallback(async () => {
    const ctrl = transfersControllerRef.current
    if (!ctrl) return
    const uris = await ctrl.pickFiles()
    if (uris.length > 0) {
      setPendingAsrUris(uris)
    }
  }, [])

  const handleSubmitAsrModal = useCallback((uris: string[], hint?: TransferAsrHint) => {
    setPendingAsrUris(null)
    const ctrl = transfersControllerRef.current
    if (!ctrl) return
    ctrl.setNamespace('inbox/asr', false)
    void ctrl.enqueueUploadUris(uris, 'inbox/asr', hint)
  }, [])

  const handleSwitchNamespace = useCallback((ns: TransferNamespace) => {
    transfersControllerRef.current?.setNamespace(ns, true)
  }, [])

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.surface }]} edges={['top', 'bottom']}>
      <StatusBar style={theme.mode === 'dark' ? 'light' : 'dark'} />

      <View style={styles.content}>
        {tab === 'history' ? (
          <HistoryScreen
            theme={theme}
            items={listState.items}
            totalCount={listState.totalCount}
            cachedTotalCount={listState.cachedTotalCount}
            hasMore={listState.hasMore}
            loadingMore={listState.loadingMore}
            keyword={listState.keyword}
            filter={listState.filter}
            syncStatus={syncStatus}
            sendingClipboard={sendingClipboard}
            imageThumbnails={imageThumbnails}
            onKeywordChange={handleKeywordChange}
            onFilterChange={handleFilterChange}
            onLoadMore={handleLoadMore}
            onRefresh={() => void triggerPull(false)}
            onSendClipboard={() => void handleSendClipboard()}
            onQuickCopy={(item) => void handleQuickCopy(item)}
            onOpenDetail={setSelectedItem}
            onToggleTheme={() => setThemeOverride(theme.mode === 'dark' ? 'light' : 'dark')}
            onGoSettings={() => setTab('settings')}
          />
        ) : tab === 'transfers' ? (
          <TransfersScreen
            theme={theme}
            configured={savedConfig !== null}
            namespace={transfersState.namespace}
            items={transfersState.items}
            loading={transfersState.loading}
            error={transfersState.error}
            softLimitBytes={transfersState.softLimitBytes}
            activeOp={transfersState.activeOp}
            pendingOversize={transfersState.pendingOversize}
            pendingQueueCount={transfersState.pendingQueueCount}
            pendingAsrUris={pendingAsrUris}
            onSwitchNamespace={handleSwitchNamespace}
            onRefresh={() => void transfersControllerRef.current?.refresh(true)}
            onPickFiles={() => void transfersControllerRef.current?.pickAndUpload('transfers')}
            onStartSendToAsr={() => void handleStartSendToAsr()}
            onSubmitAsrModal={handleSubmitAsrModal}
            onDismissAsrModal={() => setPendingAsrUris(null)}
            onDownload={(item) => void transfersControllerRef.current?.downloadToDownloads(item)}
            onOpenFile={(item) => void transfersControllerRef.current?.openFile(item)}
            onDelete={(id) => void transfersControllerRef.current?.deleteTransfer(id)}
            onCancelActive={() => void transfersControllerRef.current?.cancelActive()}
            onConfirmOversize={() => void transfersControllerRef.current?.confirmPendingOversize()}
            onSkipOversize={() => void transfersControllerRef.current?.skipPendingOversize()}
            onCopySha256={(sha) => void handleCopyText(sha)}
            onToggleTheme={() => setThemeOverride(theme.mode === 'dark' ? 'light' : 'dark')}
            onGoSettings={() => setTab('settings')}
          />
        ) : (
          <SettingsScreen
            theme={theme}
            initialConfig={savedConfig}
            deviceId={deviceId}
            transferSoftLimitBytes={transfersState.softLimitBytes}
            onTestConnection={handleTestConnection}
            onSaveConfig={handleSaveConfig}
            onSaveTransferSoftLimit={handleSaveTransferSoftLimit}
          />
        )}
      </View>

      {/* Bottom 3-Tab Navigation */}
      <View style={[styles.bottomNav, { backgroundColor: theme.surface, borderTopColor: theme.edge }]}>
        <Pressable
          testID="tab-history"
          accessibilityLabel="tab-history"
          style={styles.navBtn}
          onPress={() => setTab('history')}
        >
          <Text style={styles.navIco}>📋</Text>
          <Text
            style={[
              styles.navLabel,
              { color: tab === 'history' ? theme.accent : theme.muted, fontWeight: tab === 'history' ? '700' : '500' },
            ]}
          >
            历史记录
          </Text>
        </Pressable>
        <Pressable
          testID="tab-transfers"
          accessibilityLabel="tab-transfers"
          style={styles.navBtn}
          onPress={() => setTab('transfers')}
        >
          <Text style={styles.navIco}>📦</Text>
          <Text
            style={[
              styles.navLabel,
              {
                color: tab === 'transfers' ? theme.accent : theme.muted,
                fontWeight: tab === 'transfers' ? '700' : '500',
              },
            ]}
          >
            文件快传
          </Text>
        </Pressable>
        <Pressable
          testID="tab-settings"
          accessibilityLabel="tab-settings"
          style={styles.navBtn}
          onPress={() => setTab('settings')}
        >
          <Text style={styles.navIco}>⚙️</Text>
          <Text
            style={[
              styles.navLabel,
              {
                color: tab === 'settings' ? theme.accent : theme.muted,
                fontWeight: tab === 'settings' ? '700' : '500',
              },
            ]}
          >
            同步设置
          </Text>
        </Pressable>
      </View>

      {/* Detail Bottom Sheet */}
      <DetailSheet
        visible={selectedItem !== null}
        item={selectedItem}
        theme={theme}
        onClose={() => setSelectedItem(null)}
        loadContent={loadContent}
        onCopyText={handleCopyText}
        onCopyImage={handleCopyImage}
        onSaveImage={handleSaveImage}
        onActionError={showToast}
      />

      {/* Toast */}
      {toast ? (
        <View pointerEvents="none" style={styles.toastWrap}>
          <View style={styles.toastPill}>
            <Text style={styles.toastText}>{toast}</Text>
          </View>
        </View>
      ) : null}
    </SafeAreaView>
  )
}

export default function App() {
  return (
    <SafeAreaProvider>
      <ClipVaultRoot />
    </SafeAreaProvider>
  )
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  content: { flex: 1 },
  bottomNav: {
    flexDirection: 'row',
    borderTopWidth: 1,
    height: 58,
  },
  navBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  navIco: { fontSize: 17 },
  navLabel: { fontSize: 11.5 },
  toastWrap: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 72,
    alignItems: 'center',
  },
  toastPill: {
    backgroundColor: 'rgba(24, 28, 38, 0.92)',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 999,
  },
  toastText: {
    color: '#ffffff',
    fontSize: 12.5,
    fontWeight: '600',
  },
})
