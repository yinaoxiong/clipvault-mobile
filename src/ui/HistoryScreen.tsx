import React from 'react'
import {
  ActivityIndicator,
  FlatList,
  Image,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import type { ClipFilter, StoredClip, SyncStatus } from '../core/types'
import type { ThemePalette } from '../theme/tokens'
import { formatDeviceLabel, formatRelativeTime, isMonospacePreview } from './model'

interface HistoryScreenProps {
  theme: ThemePalette
  items: StoredClip[]
  totalCount: number
  cachedTotalCount: number
  hasMore: boolean
  loadingMore: boolean
  keyword: string
  filter: ClipFilter
  syncStatus: SyncStatus
  sendingClipboard: boolean
  imageThumbnails: Record<string, string>
  onKeywordChange: (val: string) => void
  onFilterChange: (val: ClipFilter) => void
  onLoadMore: () => void
  onRefresh: () => void
  onSendClipboard: () => void
  onQuickCopy: (item: StoredClip) => void
  onOpenDetail: (item: StoredClip) => void
  onToggleTheme: () => void
  onGoSettings: () => void
}

const FILTERS: Array<{ id: ClipFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'text', label: '文本' },
  { id: 'image', label: '图片' },
  { id: 'fav', label: '收藏' },
]

export function HistoryScreen({
  theme,
  items,
  totalCount,
  cachedTotalCount,
  hasMore,
  loadingMore,
  keyword,
  filter,
  syncStatus,
  sendingClipboard,
  imageThumbnails,
  onKeywordChange,
  onFilterChange,
  onLoadMore,
  onRefresh,
  onSendClipboard,
  onQuickCopy,
  onOpenDetail,
  onToggleTheme,
  onGoSettings,
}: HistoryScreenProps) {
  const isSyncing = syncStatus.state === 'syncing'

  const syncLabel = (() => {
    if (syncStatus.state === 'unconfigured') return '未配置同步'
    if (syncStatus.state === 'syncing') return syncStatus.detail || '同步中…'
    if (syncStatus.state === 'error') return '同步失败 · 点重试'
    if (syncStatus.lastSyncedAt) return `已同步 · ${formatRelativeTime(syncStatus.lastSyncedAt)}`
    return '点击同步'
  })()

  const syncDotColor =
    syncStatus.state === 'error'
      ? theme.danger
      : syncStatus.state === 'unconfigured'
        ? theme.muted
        : syncStatus.state === 'syncing'
          ? theme.accent
          : theme.ok

  const renderCard = ({ item }: { item: StoredClip }) => {
    const dev = formatDeviceLabel(item)
    const kindStyle =
      item.kind === 'image'
        ? { bg: theme.kindImageBg, ink: theme.kindImageInk, glyph: '🖼' }
        : item.kind === 'files'
          ? { bg: theme.kindFilesBg, ink: theme.kindFilesInk, glyph: '📁' }
          : { bg: theme.kindTextBg, ink: theme.kindTextInk, glyph: 'T' }
    const thumbUri = item.kind === 'image' && item.payload.type === 'blob'
      ? imageThumbnails[item.payload.hash]
      : undefined

    return (
      <Pressable
        style={({ pressed }) => [
          styles.card,
          {
            backgroundColor: theme.surface,
            borderColor: pressed ? theme.accentBorder : theme.edge,
          },
        ]}
        testID="history-item"
        onPress={() => onOpenDetail(item)}
      >
        <View style={[styles.kindBadge, { backgroundColor: kindStyle.bg }]}>
          <Text style={[styles.kindGlyph, { color: kindStyle.ink }]}>{kindStyle.glyph}</Text>
        </View>

        <View style={styles.cardMain}>
          {thumbUri ? (
            <Image
              source={{ uri: thumbUri }}
              style={[styles.thumb, { borderColor: theme.edge, backgroundColor: theme.raised }]}
              resizeMode="cover"
            />
          ) : null}

          <Text
            numberOfLines={2}
            style={[
              styles.cardPreview,
              { color: theme.ink },
              isMonospacePreview(item.preview) ? styles.mono : undefined,
            ]}
          >
            {item.kind === 'image' && !thumbUri
              ? `图片 · 点击展开按需解密预览`
              : item.preview}
          </Text>

          <View style={styles.cardFooter}>
            <View
              style={[
                styles.devTag,
                {
                  backgroundColor: dev.isAndroid ? theme.okSoft : theme.raised,
                },
              ]}
            >
              <Text
                style={[
                  styles.devTagText,
                  { color: dev.isAndroid ? theme.okInk : theme.inkSecondary },
                ]}
              >
                {dev.label}
              </Text>
            </View>
            <Text style={[styles.metaText, { color: theme.muted }]}>
              {formatRelativeTime(item.updatedAt)}
            </Text>
            {item.pinned ? <Text style={[styles.metaText, { color: theme.accent }]}>📌</Text> : null}
            {item.favorite ? <Text style={styles.favStar}>★</Text> : null}
            {item.tags.slice(0, 3).map((tag) => (
              <View key={tag} style={[styles.tagPill, { backgroundColor: theme.accentSoft }]}>
                <Text style={[styles.tagText, { color: theme.accent }]}>#{tag}</Text>
              </View>
            ))}
          </View>
        </View>

        <Pressable
          style={({ pressed }) => [
            styles.copyBtn,
            {
              backgroundColor: pressed ? theme.accentSoft : theme.raised,
              borderColor: pressed ? theme.accentBorder : theme.edge,
            },
          ]}
          onPress={(e) => {
            e.stopPropagation()
            onQuickCopy(item)
          }}
          accessibilityLabel="直接复制"
        >
          <Text style={{ fontSize: 15 }}>📋</Text>
        </Pressable>
      </Pressable>
    )
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.bg }]}>
      {/* Header */}
      <View style={[styles.header, { backgroundColor: theme.surface, borderBottomColor: theme.edge }]}>
        <View style={styles.brandRow}>
          <View style={[styles.logoBox, { backgroundColor: theme.accent }]}>
            <Text style={styles.logoText}>CV</Text>
          </View>
          <Text style={[styles.brandName, { color: theme.ink }]}>ClipVault</Text>
        </View>

        <View style={styles.headerActions}>
          <Pressable
            style={[
              styles.syncPill,
              {
                backgroundColor: syncStatus.state === 'syncing' ? theme.accentSoft : theme.raised,
                borderColor: syncStatus.state === 'syncing' ? theme.accentBorder : theme.edge,
              },
            ]}
            onPress={syncStatus.state === 'unconfigured' ? onGoSettings : onRefresh}
          >
            <View style={[styles.syncDot, { backgroundColor: syncDotColor }]} />
            <Text
              numberOfLines={1}
              style={[
                styles.syncText,
                { color: syncStatus.state === 'syncing' ? theme.accent : theme.inkSecondary },
              ]}
            >
              {syncLabel}
            </Text>
          </Pressable>

          <Pressable
            style={[styles.themeBtn, { backgroundColor: theme.raised, borderColor: theme.edge }]}
            onPress={onToggleTheme}
            accessibilityLabel="切换浅色或深色主题"
          >
            <Text style={{ fontSize: 14 }}>{theme.mode === 'dark' ? '☀️' : '🌙'}</Text>
          </Pressable>
        </View>
      </View>

      {/* Search + Send Clipboard CTA */}
      <View style={[styles.toolbar, { backgroundColor: theme.surface, borderBottomColor: theme.edge }]}>
        <View style={styles.searchRow}>
          <View style={[styles.searchBox, { backgroundColor: theme.raised, borderColor: theme.edge }]}>
            <Text style={{ fontSize: 13, color: theme.muted }}>🔍</Text>
            <TextInput
              value={keyword}
              onChangeText={onKeywordChange}
              placeholder="搜索历史、链接、标签…"
              placeholderTextColor={theme.muted}
              style={[styles.searchInput, { color: theme.ink }]}
              returnKeyType="search"
              autoCorrect={false}
            />
            {keyword.length > 0 ? (
              <Pressable onPress={() => onKeywordChange('')} hitSlop={8}>
                <Text style={{ color: theme.muted, fontSize: 14, fontWeight: '700' }}>✕</Text>
              </Pressable>
            ) : null}
          </View>

          <Pressable
            disabled={sendingClipboard}
            style={({ pressed }) => [
              styles.sendBtn,
              {
                backgroundColor: theme.accent,
                opacity: sendingClipboard || pressed ? 0.85 : 1,
              },
            ]}
            onPress={onSendClipboard}
          >
            {sendingClipboard ? (
              <ActivityIndicator size="small" color="#ffffff" />
            ) : (
              <Text style={styles.sendBtnText}>↑ 发剪贴板</Text>
            )}
          </Pressable>
        </View>

        <View style={styles.chipsRow}>
          {FILTERS.map((f) => {
            const active = filter === f.id
            return (
              <Pressable
                key={f.id}
                style={[
                  styles.chip,
                  {
                    backgroundColor: active ? theme.accentSoft : theme.raised,
                    borderColor: active ? theme.accentBorder : 'transparent',
                  },
                ]}
                onPress={() => onFilterChange(f.id)}
              >
                <Text
                  style={[
                    styles.chipText,
                    { color: active ? theme.accent : theme.inkSecondary, fontWeight: active ? '700' : '500' },
                  ]}
                >
                  {f.label}
                </Text>
              </Pressable>
            )
          })}
        </View>
      </View>

      {/* Error banner if last sync failed */}
      {syncStatus.state === 'error' && syncStatus.error ? (
        <View style={[styles.errBanner, { backgroundColor: theme.dangerSoft, borderBottomColor: theme.edge }]}>
          <Text numberOfLines={2} style={{ color: theme.danger, fontSize: 12 }}>
            同步异常：{syncStatus.error}
          </Text>
        </View>
      ) : null}

      {/* History FlatList */}
      <FlatList
        data={items}
        keyExtractor={(it) => it.id}
        renderItem={renderCard}
        contentContainerStyle={styles.listContent}
        onEndReached={onLoadMore}
        onEndReachedThreshold={0.4}
        refreshControl={
          <RefreshControl
            refreshing={isSyncing}
            onRefresh={onRefresh}
            tintColor={theme.accent}
            colors={[theme.accent]}
          />
        }
        ListHeaderComponent={
          <View style={styles.listMeta}>
            <Text style={[styles.listMetaText, { color: theme.muted }]}>
              {items.length < totalCount
                ? `已加载 ${items.length} / ${totalCount} 条 · 本地缓存共 ${cachedTotalCount} 条`
                : `显示 ${totalCount} 条 · 本地缓存共 ${cachedTotalCount} 条`}
            </Text>
            <Text style={[styles.listMetaText, { color: theme.muted }]}>下拉刷新</Text>
          </View>
        }
        ListFooterComponent={
          items.length > 0 ? (
            <View style={styles.footerBox}>
              {loadingMore ? (
                <ActivityIndicator size="small" color={theme.accent} />
              ) : hasMore ? (
                <Pressable onPress={onLoadMore} hitSlop={8}>
                  <Text style={[styles.listMetaText, { color: theme.accent, fontWeight: '600' }]}>
                    加载更多（剩余 {totalCount - items.length} 条）
                  </Text>
                </Pressable>
              ) : (
                <Text style={[styles.listMetaText, { color: theme.muted }]}>
                  已加载全部 {totalCount} 条
                </Text>
              )}
            </View>
          ) : null
        }
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            <Text style={[styles.emptyTitle, { color: theme.inkSecondary }]}>
              {syncStatus.state === 'unconfigured'
                ? '尚未配置 WebDAV 云同步'
                : keyword || filter !== 'all'
                  ? '没有匹配的剪贴板记录'
                  : '暂无剪贴板历史，下拉刷新拉取电脑记录'}
            </Text>
            {syncStatus.state === 'unconfigured' ? (
              <Pressable
                style={[styles.emptyCta, { backgroundColor: theme.accent }]}
                onPress={onGoSettings}
              >
                <Text style={styles.emptyCtaText}>前往「同步设置」</Text>
              </Pressable>
            ) : null}
          </View>
        }
      />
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
  },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  logoBox: {
    width: 28,
    height: 28,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  logoText: { color: '#ffffff', fontWeight: '800', fontSize: 12 },
  brandName: { fontSize: 17, fontWeight: '700' },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  syncPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    maxWidth: 170,
  },
  syncDot: { width: 7, height: 7, borderRadius: 999 },
  syncText: { fontSize: 11.5, fontWeight: '600' },
  themeBtn: {
    width: 30,
    height: 30,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toolbar: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 8,
  },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  searchBox: {
    flex: 1,
    height: 38,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  searchInput: { flex: 1, fontSize: 13.5, paddingVertical: 0 },
  sendBtn: {
    height: 38,
    paddingHorizontal: 12,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 92,
  },
  sendBtnText: { color: '#ffffff', fontSize: 12.5, fontWeight: '700' },
  chipsRow: { flexDirection: 'row', gap: 6 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  chipText: { fontSize: 12 },
  errBanner: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  listContent: {
    paddingHorizontal: 12,
    paddingBottom: 20,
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
    flexDirection: 'row',
    alignItems: 'flex-start',
    padding: 11,
    borderRadius: 12,
    borderWidth: 1,
    gap: 10,
  },
  kindBadge: {
    width: 30,
    height: 30,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
  },
  kindGlyph: { fontSize: 13, fontWeight: '700' },
  cardMain: { flex: 1, gap: 6 },
  thumb: {
    width: '100%',
    height: 92,
    borderRadius: 8,
    borderWidth: 1,
  },
  cardPreview: { fontSize: 13.5, lineHeight: 19 },
  mono: { fontFamily: 'monospace', fontSize: 12.5 },
  cardFooter: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  devTag: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5 },
  devTagText: { fontSize: 11, fontWeight: '600' },
  metaText: { fontSize: 11 },
  favStar: { color: '#f59e0b', fontSize: 12 },
  tagPill: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5 },
  tagText: { fontSize: 11, fontWeight: '600' },
  copyBtn: {
    width: 36,
    height: 36,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
  },
  emptyBox: {
    paddingVertical: 56,
    paddingHorizontal: 24,
    alignItems: 'center',
    gap: 14,
  },
  emptyTitle: { fontSize: 13.5, textAlign: 'center', lineHeight: 20 },
  emptyCta: { paddingHorizontal: 18, paddingVertical: 10, borderRadius: 10 },
  emptyCtaText: { color: '#ffffff', fontSize: 13.5, fontWeight: '700' },
  footerBox: {
    paddingVertical: 12,
    alignItems: 'center',
  },
})
