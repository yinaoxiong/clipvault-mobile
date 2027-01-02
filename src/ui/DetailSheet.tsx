import React, { useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import type { ClipContent, StoredClip } from '../core/types'
import type { ThemePalette } from '../theme/tokens'
import { DetailLoadCoordinator } from './history-controller'
import { formatBytes, formatDeviceLabel, formatRelativeTime, isMonospacePreview } from './model'

interface DetailSheetProps {
  visible: boolean
  item: StoredClip | null
  theme: ThemePalette
  onClose: () => void
  loadContent: (id: string) => Promise<ClipContent | null>
  onCopyText: (text: string) => Promise<void>
  onCopyImage: (dataUrl: string) => Promise<void>
  onSaveImage: (dataUrl: string, itemId: string) => Promise<void>
  onActionError?: (message: string) => void
}

export function DetailSheet({
  visible,
  item,
  theme,
  onClose,
  loadContent,
  onCopyText,
  onCopyImage,
  onSaveImage,
  onActionError,
}: DetailSheetProps) {
  const [loading, setLoading] = useState(false)
  const [content, setContent] = useState<ClipContent | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState(false)
  const [retryNonce, setRetryNonce] = useState(0)
  const coordinatorRef = useRef(new DetailLoadCoordinator())
  const itemId = item?.id ?? null

  useEffect(() => {
    const coord = coordinatorRef.current
    if (!visible || !item || !itemId) {
      coord.cancel()
      setContent(null)
      setError(null)
      setLoading(false)
      return
    }
    if (item.payload.type === 'inline') {
      coord.cancel()
      setContent(item.payload.content)
      setError(null)
      setLoading(false)
      return
    }
    const token = coord.begin(itemId)
    setLoading(true)
    setError(null)
    setContent(null)
    void loadContent(itemId)
      .then((loaded) => {
        if (!coord.isCurrent(token)) return
        setContent(loaded)
        if (!loaded) setError('记录已不存在')
      })
      .catch((err: unknown) => {
        if (!coord.isCurrent(token)) return
        setError(err instanceof Error ? err.message : '加载内容失败')
      })
      .finally(() => {
        if (coord.isCurrent(token)) setLoading(false)
      })
    return () => {
      coord.cancel()
    }
  }, [visible, itemId, item, retryNonce, loadContent])

  if (!item) return null
  const device = formatDeviceLabel(item)

  const handleRetry = () => {
    setRetryNonce((n) => n + 1)
  }

  const runAction = async (fn: () => Promise<void>) => {
    if (busyAction) return
    setBusyAction(true)
    try {
      await fn()
      onClose()
    } catch (err) {
      const message = err instanceof Error ? err.message : '操作失败'
      setError(message)
      onActionError?.(message)
    } finally {
      setBusyAction(false)
    }
  }

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable
          style={[styles.sheet, { backgroundColor: theme.surface, borderColor: theme.edge }]}
          onPress={(e) => e.stopPropagation()}
        >
          <View style={[styles.handle, { backgroundColor: theme.edgeStrong }]} />

          <View style={styles.head}>
            <Text style={[styles.headTitle, { color: theme.ink }]} numberOfLines={1}>
              {device.label} · {formatRelativeTime(item.updatedAt)}
            </Text>
            <Pressable
              style={[styles.closeBtn, { backgroundColor: theme.raised, borderColor: theme.edge }]}
              onPress={onClose}
              testID="btn-close-detail"
              accessibilityLabel="关闭详情"
            >
              <Text style={{ color: theme.inkSecondary, fontSize: 13, fontWeight: '700' }}>✕</Text>
            </Pressable>
          </View>

          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
            {loading && (
              <View style={styles.centerBox}>
                <ActivityIndicator size="small" color={theme.accent} />
                <Text style={[styles.hint, { color: theme.muted, marginTop: 8 }]}>
                  正在从 WebDAV 按需解密加载…
                </Text>
              </View>
            )}

            {!loading && error && (
              <View style={[styles.errorBox, { backgroundColor: theme.dangerSoft, borderColor: theme.danger }]}>
                <Text style={{ color: theme.danger, fontSize: 13 }}>{error}</Text>
                <Pressable
                  style={[styles.retryBtn, { borderColor: theme.danger }]}
                  onPress={handleRetry}
                >
                  <Text style={{ color: theme.danger, fontSize: 12, fontWeight: '600' }}>重试加载</Text>
                </Pressable>
              </View>
            )}

            {!loading && !error && content?.kind === 'image' && (
              <View>
                <Image
                  source={{ uri: content.dataUrl }}
                  style={[styles.fullImage, { borderColor: theme.edge, backgroundColor: theme.raised }]}
                  resizeMode="contain"
                />
                <Text style={[styles.hint, { color: theme.muted, marginTop: 8 }]}>
                  已通过 AES-256-GCM 从 blobs/ 解密加载 · {formatBytes(item.byteSize)}
                </Text>
              </View>
            )}

            {!loading && !error && content?.kind === 'text' && (
              <View>
                <View style={[styles.textBox, { backgroundColor: theme.raised, borderColor: theme.edge }]}>
                  <Text
                    selectable
                    style={[
                      styles.textBody,
                      { color: theme.ink },
                      isMonospacePreview(content.text) ? styles.mono : undefined,
                    ]}
                  >
                    {content.text}
                  </Text>
                </View>
                <Text style={[styles.hint, { color: theme.muted, marginTop: 8 }]}>
                  来源：{device.label}
                  {item.sourceApp ? ` (${item.sourceApp})` : ''} · {content.text.length} 字符 ·{' '}
                  {formatBytes(item.byteSize)}
                  {item.favorite ? ' · ★ 已收藏' : ''}
                </Text>
                {item.remark ? (
                  <Text style={[styles.hint, { color: theme.inkSecondary, marginTop: 4 }]}>
                    备注：{item.remark}
                  </Text>
                ) : null}
              </View>
            )}

            {!loading && !error && content?.kind === 'files' && (
              <View>
                <View style={[styles.textBox, { backgroundColor: theme.raised, borderColor: theme.edge }]}>
                  {content.files.map((f, idx) => (
                    <Text key={`${f.path}-${idx}`} selectable style={[styles.textBody, styles.mono, { color: theme.ink }]}>
                      {idx + 1}. {f.path}
                    </Text>
                  ))}
                </View>
                <Text style={[styles.hint, { color: theme.muted, marginTop: 8 }]}>
                  共 {content.files.length} 个文件元数据（文件路径在对应电脑有效）
                </Text>
              </View>
            )}
          </ScrollView>

          <View style={styles.footer}>
            {content?.kind === 'image' ? (
              <>
                <Pressable
                  disabled={busyAction}
                  style={[styles.btnOutline, { borderColor: theme.edgeStrong, backgroundColor: theme.surface }]}
                  onPress={() => void runAction(() => onSaveImage(content.dataUrl, item.id))}
                >
                  <Text style={[styles.btnOutlineText, { color: theme.ink }]}>保存到相册</Text>
                </Pressable>
                <Pressable
                  disabled={busyAction}
                  style={[styles.btnPrimary, { backgroundColor: theme.accent }]}
                  onPress={() => void runAction(() => onCopyImage(content.dataUrl))}
                >
                  <Text style={styles.btnPrimaryText}>复制图片</Text>
                </Pressable>
              </>
            ) : content?.kind === 'text' ? (
              <>
                <Pressable
                  style={[styles.btnOutline, { borderColor: theme.edgeStrong, backgroundColor: theme.surface }]}
                  onPress={onClose}
                >
                  <Text style={[styles.btnOutlineText, { color: theme.ink }]}>关闭</Text>
                </Pressable>
                <Pressable
                  disabled={busyAction}
                  style={[styles.btnPrimary, { backgroundColor: theme.accent }]}
                  onPress={() => void runAction(() => onCopyText(content.text))}
                >
                  <Text style={styles.btnPrimaryText}>复制全文</Text>
                </Pressable>
              </>
            ) : content?.kind === 'files' ? (
              <>
                <Pressable
                  style={[styles.btnOutline, { borderColor: theme.edgeStrong, backgroundColor: theme.surface }]}
                  onPress={onClose}
                >
                  <Text style={[styles.btnOutlineText, { color: theme.ink }]}>关闭</Text>
                </Pressable>
                <Pressable
                  disabled={busyAction}
                  style={[styles.btnPrimary, { backgroundColor: theme.accent }]}
                  onPress={() =>
                    void runAction(() => onCopyText(content.files.map((f) => f.path).join('\n')))
                  }
                >
                  <Text style={styles.btnPrimaryText}>复制路径列表</Text>
                </Pressable>
              </>
            ) : (
              <Pressable
                style={[styles.btnOutline, { borderColor: theme.edgeStrong, backgroundColor: theme.surface }]}
                onPress={onClose}
              >
                <Text style={[styles.btnOutlineText, { color: theme.ink }]}>关闭</Text>
              </Pressable>
            )}
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 18, 26, 0.48)',
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: 1,
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 20,
    maxHeight: '80%',
  },
  handle: {
    width: 38,
    height: 4,
    borderRadius: 999,
    alignSelf: 'center',
    marginBottom: 12,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  headTitle: {
    fontSize: 15,
    fontWeight: '700',
    flex: 1,
    marginRight: 8,
  },
  closeBtn: {
    width: 30,
    height: 30,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scroll: {
    maxHeight: 380,
  },
  scrollContent: {
    paddingBottom: 10,
  },
  centerBox: {
    paddingVertical: 32,
    alignItems: 'center',
  },
  errorBox: {
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    gap: 8,
  },
  retryBtn: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  fullImage: {
    width: '100%',
    height: 240,
    borderRadius: 12,
    borderWidth: 1,
  },
  textBox: {
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  textBody: {
    fontSize: 13.5,
    lineHeight: 21,
  },
  mono: {
    fontFamily: 'monospace',
    fontSize: 12.5,
  },
  hint: {
    fontSize: 12,
    lineHeight: 18,
  },
  footer: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 14,
  },
  btnOutline: {
    flex: 1,
    height: 42,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnOutlineText: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  btnPrimary: {
    flex: 1,
    height: 42,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnPrimaryText: {
    color: '#ffffff',
    fontSize: 13.5,
    fontWeight: '700',
  },
})
