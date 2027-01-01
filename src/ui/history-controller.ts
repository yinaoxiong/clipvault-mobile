import type { ClipFilter, MobileSyncConfig, StoredClip } from '../core/types'

export const HISTORY_PAGE_SIZE = 100

export function mergeUniqueClips(existing: StoredClip[], incoming: StoredClip[]): StoredClip[] {
  if (!incoming.length) return existing
  const seen = new Set(existing.map((it) => it.id))
  const merged = existing.slice()
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id)
      merged.push(item)
    }
  }
  return merged
}

export interface HistoryQueryPage {
  items: StoredClip[]
  total: number
}

export interface HistoryControllerState {
  items: StoredClip[]
  totalCount: number
  cachedTotalCount: number
  keyword: string
  filter: ClipFilter
  hasMore: boolean
  loadingMore: boolean
}

export interface HistoryControllerEngine {
  drainLocalOutbox(): Promise<boolean>
  pull(): Promise<{ changed: boolean }>
  dispose?(): void
}

export interface HistoryControllerDeps {
  queryItems: (opts: { keyword: string; filter: ClipFilter; limit: number; offset: number }) => HistoryQueryPage
  countAll: () => number
  loadDeviceAndConfig: () => Promise<{ deviceId: string; config: MobileSyncConfig | null }>
  createEngine: (config: MobileSyncConfig | null) => HistoryControllerEngine | null
  onStateChange: (state: HistoryControllerState) => void
  onDeviceId?: (deviceId: string) => void
  onConfigLoaded?: (config: MobileSyncConfig | null) => void
  onError?: (err: unknown) => void
  pageSize?: number
}

/**
 * Pure, testable controller for History screen startup, filtering, search, and pagination.
 * Guarantees:
 * - Startup config load + engine init + initial pull run strictly ONCE (never re-triggered by keyword/filter)
 * - Background outbox/pull completions preserve the user's latest keyword & filter and discard stale engine runs
 * - Offset pagination deduplicates by ID and reaches all matching items beyond any page boundary
 */
export class HistorySessionController {
  private readonly pageSize: number
  private state: HistoryControllerState = {
    items: [],
    totalCount: 0,
    cachedTotalCount: 0,
    keyword: '',
    filter: 'all',
    hasMore: false,
    loadingMore: false,
  }
  private initialized = false
  private disposed = false
  private engineGen = 0
  private currentEngine: HistoryControllerEngine | null = null

  constructor(private readonly deps: HistoryControllerDeps) {
    this.pageSize = deps.pageSize ?? HISTORY_PAGE_SIZE
  }

  getState(): HistoryControllerState {
    return this.state
  }

  getEngine(): HistoryControllerEngine | null {
    return this.currentEngine
  }

  private emit(next: HistoryControllerState) {
    this.state = next
    if (!this.disposed) {
      this.deps.onStateChange(next)
    }
  }

  refreshCurrent(resetDepth = false) {
    const limit = resetDepth
      ? this.pageSize
      : Math.max(this.pageSize, this.state.items.length)
    const page = this.deps.queryItems({
      keyword: this.state.keyword,
      filter: this.state.filter,
      limit,
      offset: 0,
    })
    const cachedTotalCount = this.deps.countAll()
    this.emit({
      ...this.state,
      items: page.items,
      totalCount: page.total,
      cachedTotalCount,
      hasMore: page.items.length < page.total,
      loadingMore: false,
    })
  }

  setQuery(keyword: string, filter: ClipFilter) {
    this.state = { ...this.state, keyword, filter }
    this.refreshCurrent(true)
  }

  loadMore(): boolean {
    if (this.disposed || this.state.loadingMore || !this.state.hasMore) return false
    const offset = this.state.items.length
    const kw = this.state.keyword
    const flt = this.state.filter
    this.emit({ ...this.state, loadingMore: true })
    const page = this.deps.queryItems({
      keyword: kw,
      filter: flt,
      limit: this.pageSize,
      offset,
    })
    const merged = mergeUniqueClips(this.state.items, page.items)
    const reachedEnd = page.items.length === 0 || merged.length >= page.total
    this.emit({
      ...this.state,
      items: merged,
      totalCount: page.total,
      cachedTotalCount: this.deps.countAll(),
      hasMore: !reachedEnd,
      loadingMore: false,
    })
    return merged.length > offset
  }

  async initializeOnce(): Promise<void> {
    if (this.initialized || this.disposed) return
    this.initialized = true
    this.refreshCurrent(true)
    const initGen = ++this.engineGen
    try {
      const { deviceId, config } = await this.deps.loadDeviceAndConfig()
      if (this.disposed || initGen !== this.engineGen) return
      if (deviceId) this.deps.onDeviceId?.(deviceId)
      if (config) {
        this.deps.onConfigLoaded?.(config)
        this.currentEngine?.dispose?.()
        const engine = this.deps.createEngine(config)
        this.currentEngine = engine
        if (engine) {
          await engine.drainLocalOutbox()
          if (this.disposed || initGen !== this.engineGen) return
          this.refreshCurrent(false)
          void engine.pull()
            .then(() => {
              if (!this.disposed && initGen === this.engineGen) {
                this.refreshCurrent(false)
              }
            })
            .catch(() => undefined)
        }
      }
    } catch (err) {
      if (!this.disposed && initGen === this.engineGen) {
        this.deps.onError?.(err)
      }
    }
  }

  applySavedConfig(config: MobileSyncConfig) {
    this.currentEngine?.dispose?.()
    const gen = ++this.engineGen
    this.deps.onConfigLoaded?.(config)
    const engine = this.deps.createEngine(config)
    this.currentEngine = engine
    if (engine) {
      void engine.pull()
        .then(() => {
          if (!this.disposed && gen === this.engineGen) {
            this.refreshCurrent(false)
          }
        })
        .catch(() => undefined)
    }
  }

  dispose() {
    this.disposed = true
    this.engineGen++
    this.currentEngine?.dispose?.()
    this.currentEngine = null
  }
}

export interface DetailLoadToken {
  readonly itemId: string
  readonly gen: number
}

/**
 * Generation-based guard ensuring stale DetailSheet initial or retry loads from item A
 * can never overwrite item B's displayed content, error banner, or action payload.
 */
export class DetailLoadCoordinator {
  private gen = 0
  private activeItemId: string | null = null

  begin(itemId: string): DetailLoadToken {
    const nextGen = ++this.gen
    this.activeItemId = itemId
    return { itemId, gen: nextGen }
  }

  isCurrent(token: DetailLoadToken): boolean {
    return this.gen === token.gen && this.activeItemId === token.itemId
  }

  cancel(): void {
    this.gen++
    this.activeItemId = null
  }
}
