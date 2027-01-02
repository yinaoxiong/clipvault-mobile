import React, { useEffect, useState } from 'react'
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import type {
  NativeTransferItem,
  NativeTransferProgressEvent,
  NativeTransferSoftLimitNotice,
  TransferAsrHint,
  TransferNamespace,
} from '../../modules/clipvault-native/src'
import type { ThemePalette } from '../theme/tokens'
import { formatBytes, formatRelativeTime } from './model'

interface TransfersScreenProps {
  theme: ThemePalette
  configured: boolean
  namespace: TransferNamespace
  items: NativeTransferItem[]
  loading: boolean
  error: string | null
  softLimitBytes: number
  activeOp: NativeTransferProgressEvent | null
  pendingOversize: NativeTransferSoftLimitNotice | null
  pendingQueueCount: number
  pendingAsrUris: string[] | null
  onSwitchNamespace: (ns: TransferNamespace) => void
  onRefresh: () => void
  onPickFiles: () => void
  onStartSendToAsr: () => void
  onSubmitAsrModal: (uris: string[], hint?: TransferAsrHint) => void
  onDismissAsrModal: () => void
  onDownload: (item: NativeTransferItem) => void
  onOpenFile: (item: NativeTransferItem) => void
  onDelete: (id: string) => void
  onCancelActive: () => void
  onConfirmOversize: () => void
  onSkipOversize: () => void
  onCopySha256: (sha256: string) => void
  onToggleTheme: () => void
  onGoSettings: () => void
}

function fileBadgeMeta(name: string, mime: string, theme: ThemePalette): {
  label: string
  bg: string
  ink: string
} {
  const lower = name.toLowerCase()
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : ''
  if (ext === 'pdf' || mime === 'application/pdf') {
    return { label: 'PDF', bg: theme.dangerSoft, ink: theme.danger }
  }
  if (['zip', 'tar', 'gz', '7z', 'rar', 'tgz'].includes(ext)) {
    return { label: 'ZIP', bg: theme.warnSoft, ink: theme.warnInk }
  }
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'heic'].includes(ext)) {
    return { label: 'IMG', bg: theme.kindImageBg, ink: theme.kindImageInk }
  }
  if (['mp4', 'mov', 'mkv', 'webm'].includes(ext) || mime.startsWith('video/')) {
    return { label: 'VID', bg: theme.kindImageBg, ink: theme.kindImageInk }
  }
  if (['m4a', 'mp3', 'wav', 'aac', 'ogg', 'opus', 'flac', 'amr'].includes(ext) || mime.startsWith('audio/')) {
    return { label: 'ASR', bg: theme.okSoft, ink: theme.okInk }
  }
  if (['txt', 'md', 'json', 'csv', 'log', 'yaml', 'yml'].includes(ext) || mime.startsWith('text/')) {
    return { label: 'TXT', bg: theme.kindTextBg, ink: theme.kindTextInk }
  }
  return { label: (ext ? ext.slice(0, 4).toUpperCase() : 'FILE'), bg: theme.kindFilesBg, ink: theme.kindFilesInk }
}

function senderBadge(item: NativeTransferItem): { label: string; isAndroid: boolean } {
  const combined = `${item.senderLabel} ${item.senderDeviceId}`.toLowerCase()
  if (combined.includes('android')) return { label: item.senderLabel || 'Android', isAndroid: true }
  if (combined.includes('mac') || combined.includes('darwin')) return { label: item.senderLabel || 'Mac', isAndroid: false }
  if (combined.includes('win')) return { label: item.senderLabel || 'Windows', isAndroid: false }
  return { label: item.senderLabel || '电脑', isAndroid: false }
}

export function TransfersScreen({
  theme,
  configured,
  namespace,
  items,
  loading,
  error,
  softLimitBytes,
  activeOp,
  pendingOversize,
  pendingQueueCount,
  pendingAsrUris,
  onSwitchNamespace,
  onRefresh,
  onPickFiles,
  onStartSendToAsr,
  onSubmitAsrModal,
  onDismissAsrModal,
  onDownload,
  onOpenFile,
  onDelete,
  onCancelActive,
  onConfirmOversize,
  onSkipOversize,
  onCopySha256,
  onToggleTheme,
  onGoSettings,
}: TransfersScreenProps) {
  const [detailItem, setDetailItem] = useState<NativeTransferItem | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<NativeTransferItem | null>(null)
  const [asrTitle, setAsrTitle] = useState('')
  const [asrParticipants, setAsrParticipants] = useState('')
  const [asrSpeakers, setAsrSpeakers] = useState('')

  useEffect(() => {
    if (!pendingAsrUris) {
      setAsrTitle('')
      setAsrParticipants('')
      setAsrSpeakers('')
    }
  }, [pendingAsrUris])

  const submitAsr = () => {
    if (!pendingAsrUris || pendingAsrUris.length === 0) return
    const title = asrTitle.trim() || undefined
    const participants = asrParticipants
      .split(/[,，、]/)
      .map((s) => s.trim())
      .filter(Boolean)
    const parsedSpeakers = Number.parseInt(asrSpeakers.trim(), 10)
    const speakers = Number.isInteger(parsedSpeakers) && parsedSpeakers >= 1 && parsedSpeakers <= 16
      ? parsedSpeakers
      : undefined
    const hint: TransferAsrHint | undefined =
      title || participants.length > 0 || speakers !== undefined
        ? {
            ...(title ? { title } : {}),
            ...(participants.length > 0 ? { participants } : {}),
            ...(speakers !== undefined ? { speakers } : {}),
          }
        : undefined
    onSubmitAsrModal(pendingAsrUris, hint)
  }

  const isAsrTab = namespace === 'inbox/asr'

  const busy = activeOp !== null
  const pct =
    activeOp && activeOp.totalBytes > 0
      ? Math.min(100, Math.round((activeOp.transferredBytes / activeOp.totalBytes) * 100))
      : null

  const renderItem = ({ item }: { item: NativeTransferItem }) => {
    const badge = fileBadgeMeta(item.name, item.mime, theme)
    const sender = senderBadge(item)
    const isUnsupported = Boolean(item.unsupportedLayout)
    const isActiveTarget = activeOp?.transferId === item.id

    return (
      <Pressable
        style={({ pressed }) => [
          styles.card,
          {
            backgroundColor: theme.surface,
            borderColor: pressed ? theme.accentBorder : theme.edge,
          },
        ]}
        onPress={() => setDetailItem(item)}
      >
        <View style={styles.cardTop}>
          <View style={[styles.fileBadge, { backgroundColor: badge.bg }]}>
            <Text style={[styles.fileBadgeText, { color: badge.ink }]} numberOfLines={1}>
              {badge.label}
            </Text>
          </View>

          <View style={styles.cardInfo}>
            <Text numberOfLines={2} style={[styles.fileName, { color: theme.ink }]}>
              {item.name}
            </Text>
            <View style={styles.metaRow}>
              <Text style={[styles.metaText, { color: theme.inkSecondary, fontWeight: '600' }]}>
                {formatBytes(item.size)}
              </Text>
              <View
                style={[
                  styles.senderPill,
                  { backgroundColor: sender.isAndroid ? theme.okSoft : theme.raised },
                ]}
              >
                <Text
                  style={[
                    styles.senderText,
                    { color: sender.isAndroid ? theme.okInk : theme.inkSecondary },
                  ]}
                >
                  {sender.label}
                </Text>
              </View>
              <Text style={[styles.metaText, { color: theme.muted }]}>
                {formatRelativeTime(item.createdAt)}
              </Text>
              {isUnsupported ? (
                <View style={[styles.senderPill, { backgroundColor: theme.warnSoft }]}>
                  <Text style={[styles.senderText, { color: theme.warnInk }]}>需升级客户端</Text>
                </View>
              ) : null}
              {item.asrHint?.title ? (
                <View style={[styles.senderPill, { backgroundColor: theme.accentSoft }]}>
                  <Text style={[styles.senderText, { color: theme.accent }]}>
                    标题: {item.asrHint.title}
                  </Text>
                </View>
              ) : null}
              {item.asrHint?.speakers ? (
                <View style={[styles.senderPill, { backgroundColor: theme.raised }]}>
                  <Text style={[styles.senderText, { color: theme.inkSecondary }]}>
                    {item.asrHint.speakers}人
                  </Text>
                </View>
              ) : null}
            </View>
          </View>
        </View>

        <View style={styles.actionRow}>
          <Pressable
            disabled={busy || isUnsupported}
            style={({ pressed }) => [
              styles.actionBtn,
              {
                backgroundColor: pressed ? theme.accentBorder : theme.accentSoft,
                borderColor: theme.accentBorder,
                opacity: busy || isUnsupported ? 0.45 : 1,
              },
            ]}
            onPress={(e) => {
              e.stopPropagation()
              onDownload(item)
            }}
          >
            <Text style={[styles.actionBtnText, { color: theme.accent }]}>
              {isActiveTarget ? '处理中…' : '↓ 保存到下载'}
            </Text>
          </Pressable>

          <Pressable
            disabled={busy || isUnsupported}
            style={({ pressed }) => [
              styles.actionBtn,
              {
                backgroundColor: pressed ? theme.raised : theme.surfaceSub,
                borderColor: theme.edge,
                opacity: busy || isUnsupported ? 0.45 : 1,
              },
            ]}
            onPress={(e) => {
              e.stopPropagation()
              onOpenFile(item)
            }}
          >
            <Text style={[styles.actionBtnText, { color: theme.ink }]}>↗ 其他应用打开</Text>
          </Pressable>

          <Pressable
            disabled={busy}
            style={({ pressed }) => [
              styles.deleteBtn,
              {
                backgroundColor: pressed ? theme.dangerSoft : theme.surfaceSub,
                borderColor: theme.edge,
                opacity: busy ? 0.45 : 1,
              },
            ]}
            onPress={(e) => {
              e.stopPropagation()
              setDeleteTarget(item)
            }}
          >
            <Text style={[styles.deleteBtnText, { color: theme.danger }]}>删云端</Text>
          </Pressable>
        </View>
      </Pressable>
    )
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.bg }]}>
      {/* Header */}
      <View style={[styles.header, { backgroundColor: theme.surface, borderBottomColor: theme.edge }]}>
        <View style={styles.headerLeft}>
          <Text style={[styles.headerTitle, { color: theme.ink }]}>文件快传</Text>
          <Text style={[styles.headerSub, { color: theme.muted }]} numberOfLines={1}>
            端到端流式加密 · 仅手动删云端 · 软上限 {softLimitBytes > 0 ? formatBytes(softLimitBytes) : '不限制'}
          </Text>
        </View>

        <View style={styles.headerActions}>
          <Pressable
            style={[styles.iconBtn, { backgroundColor: theme.raised, borderColor: theme.edge }]}
            onPress={onToggleTheme}
            accessibilityLabel="切换浅色或深色主题"
          >
            <Text style={{ fontSize: 14 }}>{theme.mode === 'dark' ? '☀️' : '🌙'}</Text>
          </Pressable>

          <Pressable
            testID="btn-send-to-asr"
            accessibilityLabel="btn-send-to-asr"
            disabled={busy}
            style={({ pressed }) => [
              styles.asrBtn,
              {
                backgroundColor: theme.okSoft,
                borderColor: theme.okInk,
                opacity: busy || pressed ? 0.8 : 1,
              },
            ]}
            onPress={configured ? onStartSendToAsr : onGoSettings}
          >
            <Text style={[styles.asrBtnText, { color: theme.okInk }]}>🎙 发去转写</Text>
          </Pressable>

          <Pressable
            testID="btn-pick-transfer-files"
            accessibilityLabel="btn-pick-transfer-files"
            disabled={busy}
            style={({ pressed }) => [
              styles.sendBtn,
              {
                backgroundColor: theme.accent,
                opacity: busy || pressed ? 0.85 : 1,
              },
            ]}
            onPress={configured ? onPickFiles : onGoSettings}
          >
            <Text style={styles.sendBtnText}>+ 发文件</Text>
          </Pressable>
        </View>
      </View>

      {/* Explicit Queue Switcher (transfers vs inbox/asr) */}
      <View style={[styles.nsBar, { backgroundColor: theme.surface, borderBottomColor: theme.edge }]}>
        <Pressable
          testID="tab-ns-transfers"
          style={[
            styles.nsPill,
            {
              backgroundColor: !isAsrTab ? theme.accentSoft : theme.surfaceSub,
              borderColor: !isAsrTab ? theme.accentBorder : theme.edge,
            },
          ]}
          onPress={() => onSwitchNamespace('transfers')}
        >
          <Text style={[styles.nsPillText, { color: !isAsrTab ? theme.accent : theme.inkSecondary }]}>
            文件快传
          </Text>
        </Pressable>
        <Pressable
          testID="tab-ns-asr"
          style={[
            styles.nsPill,
            {
              backgroundColor: isAsrTab ? theme.okSoft : theme.surfaceSub,
              borderColor: isAsrTab ? theme.okInk : theme.edge,
            },
          ]}
          onPress={() => onSwitchNamespace('inbox/asr')}
        >
          <Text style={[styles.nsPillText, { color: isAsrTab ? theme.okInk : theme.inkSecondary }]}>
            待转写队列 (inbox/asr)
          </Text>
        </Pressable>
      </View>

      {/* Share Hint Strip */}
      <View style={[styles.hintStrip, { backgroundColor: theme.surfaceSub, borderBottomColor: theme.edge }]}>
        <Text style={[styles.hintText, { color: theme.inkSecondary }]}>
          {isAsrTab
            ? '录音点右上角「🎙 发去转写」或系统分享选「发去转写 (ClipVault)」，将加密送往 ct100 离线转写队列；普通「发送到 ClipVault」不受影响。'
            : '也可在其他 App 选中文件点「分享 → 发送到 ClipVault」（普通音频也会留在文件快传，不会自动转写）。'}
        </Text>
      </View>

      {/* Active Streaming Progress Card */}
      {activeOp ? (
        <View style={[styles.progressCard, { backgroundColor: theme.accentSoft, borderBottomColor: theme.accentBorder }]}>
          <View style={styles.progressTop}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={[styles.progressTitle, { color: theme.accent }]} numberOfLines={1}>
                {activeOp.direction === 'upload' ? '↑ 正在流式加密上传' : '↓ 正在流式解密下载'}：{activeOp.fileName}
              </Text>
              <Text style={[styles.progressMeta, { color: theme.inkSecondary }]}>
                {activeOp.totalBytes > 0
                  ? `${formatBytes(activeOp.transferredBytes)} / ${formatBytes(activeOp.totalBytes)} (${pct ?? 0}%)`
                  : `${formatBytes(activeOp.transferredBytes)}`}
                {pendingQueueCount > 0 ? ` · 队列剩余 ${pendingQueueCount} 个` : ''}
              </Text>
            </View>
            <Pressable
              style={[styles.cancelBtn, { borderColor: theme.danger, backgroundColor: theme.surface }]}
              onPress={onCancelActive}
            >
              <Text style={{ color: theme.danger, fontSize: 12, fontWeight: '700' }}>取消</Text>
            </Pressable>
          </View>
          <View style={[styles.progressTrack, { backgroundColor: theme.edge }]}>
            <View
              style={[
                styles.progressFill,
                {
                  backgroundColor: theme.accent,
                  width: pct !== null ? `${pct}%` : '35%',
                },
              ]}
            />
          </View>
        </View>
      ) : null}

      {/* Error Banner */}
      {error ? (
        <View style={[styles.errBanner, { backgroundColor: theme.dangerSoft, borderBottomColor: theme.edge }]}>
          <Text numberOfLines={2} style={{ color: theme.danger, fontSize: 12 }}>
            {error}
          </Text>
        </View>
      ) : null}

      {/* Transfers List */}
      <FlatList
        data={items}
        keyExtractor={(it) => it.id}
        renderItem={renderItem}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={loading}
            onRefresh={onRefresh}
            tintColor={theme.accent}
            colors={[theme.accent]}
          />
        }
        ListHeaderComponent={
          configured ? (
            <View style={styles.listMeta}>
              <Text style={[styles.listMetaText, { color: theme.muted }]}>
                {isAsrTab
                  ? `待转写队列共 ${items.length} 条（ct100 消费完成后自动出队）`
                  : `云端共 ${items.length} 个加密文件（独立于剪贴板历史）`}
              </Text>
              <Text style={[styles.listMetaText, { color: theme.muted }]}>下拉刷新</Text>
            </View>
          ) : null
        }
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            {loading ? (
              <ActivityIndicator size="small" color={theme.accent} />
            ) : (
              <>
                <Text style={[styles.emptyTitle, { color: theme.inkSecondary }]}>
                  {!configured
                    ? '尚未配置 WebDAV 云同步，配置后即可与电脑双向加密快传文件'
                    : '云端暂无快传文件，点右上角「+ 发文件」或从其他 App 分享即可发送'}
                </Text>
                {!configured ? (
                  <Pressable
                    style={[styles.emptyCta, { backgroundColor: theme.accent }]}
                    onPress={onGoSettings}
                  >
                    <Text style={styles.emptyCtaText}>前往「同步设置」</Text>
                  </Pressable>
                ) : (
                  <Pressable
                    style={[styles.emptyCta, { backgroundColor: theme.accent }]}
                    onPress={onPickFiles}
                  >
                    <Text style={styles.emptyCtaText}>+ 选择文件发送</Text>
                  </Pressable>
                )}
              </>
            )}
          </View>
        }
      />

      {/* File Detail Modal */}
      <Modal
        visible={detailItem !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setDetailItem(null)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setDetailItem(null)}>
          <Pressable
            style={[styles.modalCard, { backgroundColor: theme.surface, borderColor: theme.edge }]}
            onPress={(e) => e.stopPropagation()}
          >
            {detailItem ? (
              <>
                <Text style={[styles.modalTitle, { color: theme.ink }]} numberOfLines={3}>
                  {detailItem.name}
                </Text>
                <View style={styles.detailGrid}>
                  <Text style={[styles.detailLine, { color: theme.inkSecondary }]}>
                    大小：{formatBytes(detailItem.size)} · 分块：{formatBytes(detailItem.chunkSize)}
                  </Text>
                  <Text style={[styles.detailLine, { color: theme.inkSecondary }]}>
                    类型：{detailItem.mime}
                  </Text>
                  <Text style={[styles.detailLine, { color: theme.inkSecondary }]}>
                    来源：{detailItem.senderLabel || detailItem.senderDeviceId} · {formatRelativeTime(detailItem.createdAt)}
                  </Text>
                  <Pressable onPress={() => onCopySha256(detailItem.sha256)}>
                    <Text style={[styles.shaText, { color: theme.accent }]} numberOfLines={2}>
                      SHA-256（点击复制）：{detailItem.sha256}
                    </Text>
                  </Pressable>
                </View>

                <View style={styles.modalBtnRow}>
                  {!detailItem.unsupportedLayout ? (
                    <>
                      <Pressable
                        disabled={busy}
                        style={[styles.modalPrimaryBtn, { backgroundColor: theme.accent, opacity: busy ? 0.5 : 1 }]}
                        onPress={() => {
                          const target = detailItem
                          setDetailItem(null)
                          onDownload(target)
                        }}
                      >
                        <Text style={styles.modalPrimaryText}>保存到下载</Text>
                      </Pressable>
                      <Pressable
                        disabled={busy}
                        style={[styles.modalOutlineBtn, { borderColor: theme.edgeStrong, opacity: busy ? 0.5 : 1 }]}
                        onPress={() => {
                          const target = detailItem
                          setDetailItem(null)
                          onOpenFile(target)
                        }}
                      >
                        <Text style={[styles.modalOutlineText, { color: theme.ink }]}>其他应用打开</Text>
                      </Pressable>
                    </>
                  ) : null}
                  <Pressable
                    style={[styles.modalOutlineBtn, { borderColor: theme.edgeStrong }]}
                    onPress={() => setDetailItem(null)}
                  >
                    <Text style={[styles.modalOutlineText, { color: theme.inkSecondary }]}>关闭</Text>
                  </Pressable>
                </View>
              </>
            ) : null}
          </Pressable>
        </Pressable>
      </Modal>

      {/* Over Soft-Limit Confirmation Modal */}
      <Modal
        visible={pendingOversize !== null}
        transparent
        animationType="fade"
        onRequestClose={onSkipOversize}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { backgroundColor: theme.surface, borderColor: theme.edge }]}>
            {pendingOversize ? (
              <>
                <Text style={[styles.modalTitle, { color: theme.warnInk }]}>文件超过当前软上限</Text>
                <Text style={[styles.detailLine, { color: theme.ink }]}>
                  「{pendingOversize.fileName}」大小为 {formatBytes(pendingOversize.size)}，超过了当前设置的软上限（
                  {formatBytes(pendingOversize.limitBytes)}）。
                </Text>
                <Text style={[styles.detailLine, { color: theme.inkSecondary }]}>
                  本应用采用 64 KiB 流式加解密，不会占满手机内存，但较大文件会消耗更多 WebDAV 空间与流量。是否继续发送？
                </Text>
                <View style={styles.modalBtnRow}>
                  <Pressable
                    style={[styles.modalOutlineBtn, { borderColor: theme.edgeStrong }]}
                    onPress={onSkipOversize}
                  >
                    <Text style={[styles.modalOutlineText, { color: theme.inkSecondary }]}>取消本次</Text>
                  </Pressable>
                  <Pressable
                    style={[styles.modalPrimaryBtn, { backgroundColor: theme.accent }]}
                    onPress={onConfirmOversize}
                  >
                    <Text style={styles.modalPrimaryText}>仍然发送</Text>
                  </Pressable>
                </View>
              </>
            ) : null}
          </View>
        </View>
      </Modal>

      {/* Explicit Send-to-ASR Modal */}
      <Modal
        visible={pendingAsrUris !== null && pendingAsrUris.length > 0}
        transparent
        animationType="fade"
        onRequestClose={onDismissAsrModal}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { backgroundColor: theme.surface, borderColor: theme.edge }]}>
            <Text style={[styles.modalTitle, { color: theme.ink }]}>
              发去 ct100 离线转写（共 {pendingAsrUris?.length ?? 0} 个文件）
            </Text>
            <Text style={[styles.detailLine, { color: theme.inkSecondary }]}>
              以下标注信息均为可选项，会随元数据一起端到端加密写入 inbox/asr 队列：
            </Text>
            <TextInput
              style={[styles.input, { color: theme.ink, borderColor: theme.edgeStrong, backgroundColor: theme.surfaceSub }]}
              testID="asr-title"
              placeholder="标题（可选，例如：产品方案对齐）"
              placeholderTextColor={theme.muted}
              value={asrTitle}
              onChangeText={setAsrTitle}
            />
            <TextInput
              style={[styles.input, { color: theme.ink, borderColor: theme.edgeStrong, backgroundColor: theme.surfaceSub }]}
              testID="asr-participants"
              placeholder="参与人（可选，逗号分隔，例如：我,张三）"
              placeholderTextColor={theme.muted}
              value={asrParticipants}
              onChangeText={setAsrParticipants}
            />
            <TextInput
              style={[styles.input, { color: theme.ink, borderColor: theme.edgeStrong, backgroundColor: theme.surfaceSub }]}
              testID="asr-speakers"
              placeholder="说话人数（可选，1-16，留空默认自动）"
              placeholderTextColor={theme.muted}
              keyboardType="number-pad"
              value={asrSpeakers}
              onChangeText={setAsrSpeakers}
            />
            <View style={styles.modalBtnRow}>
              <Pressable
                style={[styles.modalOutlineBtn, { borderColor: theme.edgeStrong }]}
                onPress={onDismissAsrModal}
              >
                <Text style={[styles.modalOutlineText, { color: theme.inkSecondary }]}>取消</Text>
              </Pressable>
              <Pressable
                style={[styles.modalPrimaryBtn, { backgroundColor: theme.accent }]}
                testID="btn-confirm-asr"
                onPress={submitAsr}
              >
                <Text style={styles.modalPrimaryText}>确认发去转写</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Confirm Delete From Cloud Modal */}
      <Modal
        visible={deleteTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setDeleteTarget(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { backgroundColor: theme.surface, borderColor: theme.edge }]}>
            {deleteTarget ? (
              <>
                <Text style={[styles.modalTitle, { color: theme.ink }]}>从云端删除该文件？</Text>
                <Text style={[styles.detailLine, { color: theme.inkSecondary }]}>
                  将删除云端密文「{deleteTarget.name}」（{formatBytes(deleteTarget.size)}）。仅删除云端副本，不影响手机或电脑本地已保存的文件。
                </Text>
                <View style={styles.modalBtnRow}>
                  <Pressable
                    style={[styles.modalOutlineBtn, { borderColor: theme.edgeStrong }]}
                    onPress={() => setDeleteTarget(null)}
                  >
                    <Text style={[styles.modalOutlineText, { color: theme.inkSecondary }]}>取消</Text>
                  </Pressable>
                  <Pressable
                    style={[styles.modalPrimaryBtn, { backgroundColor: theme.danger }]}
                    onPress={() => {
                      const targetId = deleteTarget.id
                      setDeleteTarget(null)
                      onDelete(targetId)
                    }}
                  >
                    <Text style={styles.modalPrimaryText}>确认删云端</Text>
                  </Pressable>
                </View>
              </>
            ) : null}
          </View>
        </View>
      </Modal>
    </View>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 10,
  },
  headerLeft: { flex: 1, gap: 2 },
  headerTitle: { fontSize: 17, fontWeight: '700' },
  headerSub: { fontSize: 11 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  iconBtn: {
    width: 32,
    height: 32,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendBtn: {
    height: 34,
    paddingHorizontal: 12,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendBtnText: { color: '#ffffff', fontSize: 12.5, fontWeight: '700' },
  asrBtn: {
    height: 34,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  asrBtnText: { fontSize: 12, fontWeight: '700' },
  nsBar: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  nsPill: {
    flex: 1,
    height: 32,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  nsPillText: { fontSize: 12.5, fontWeight: '700' },
  input: {
    height: 40,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 13,
  },
  hintStrip: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderBottomWidth: 1,
  },
  hintText: { fontSize: 11.5, lineHeight: 16 },
  progressCard: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 8,
  },
  progressTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  progressTitle: { fontSize: 12.5, fontWeight: '700' },
  progressMeta: { fontSize: 11.5 },
  cancelBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 1,
  },
  progressTrack: {
    height: 6,
    borderRadius: 999,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 999,
  },
  errBanner: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  listContent: {
    paddingHorizontal: 12,
    paddingBottom: 22,
    gap: 8,
  },
  listMeta: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 8,
    paddingHorizontal: 2,
  },
  listMetaText: { fontSize: 11.5 },
  card: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  cardTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  fileBadge: {
    width: 40,
    height: 40,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fileBadgeText: { fontSize: 11, fontWeight: '800' },
  cardInfo: { flex: 1, gap: 5 },
  fileName: { fontSize: 14, fontWeight: '600', lineHeight: 19 },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  metaText: { fontSize: 11.5 },
  senderPill: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5 },
  senderText: { fontSize: 11, fontWeight: '600' },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  actionBtn: {
    flex: 1,
    height: 34,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  actionBtnText: { fontSize: 12, fontWeight: '600' },
  deleteBtn: {
    height: 34,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
  },
  deleteBtnText: { fontSize: 12, fontWeight: '600' },
  emptyBox: {
    paddingVertical: 56,
    paddingHorizontal: 24,
    alignItems: 'center',
    gap: 14,
  },
  emptyTitle: { fontSize: 13.5, textAlign: 'center', lineHeight: 20 },
  emptyCta: { paddingHorizontal: 18, paddingVertical: 10, borderRadius: 10 },
  emptyCtaText: { color: '#ffffff', fontSize: 13.5, fontWeight: '700' },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 18, 25, 0.55)',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  modalTitle: { fontSize: 15.5, fontWeight: '700', lineHeight: 21 },
  detailGrid: { gap: 6 },
  detailLine: { fontSize: 13, lineHeight: 19 },
  shaText: { fontSize: 11.5, fontFamily: 'monospace', lineHeight: 17 },
  modalBtnRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 4,
  },
  modalPrimaryBtn: {
    flex: 1,
    height: 40,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
  },
  modalPrimaryText: { color: '#ffffff', fontSize: 13, fontWeight: '700' },
  modalOutlineBtn: {
    flex: 1,
    height: 40,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
  },
  modalOutlineText: { fontSize: 13, fontWeight: '600' },
})
