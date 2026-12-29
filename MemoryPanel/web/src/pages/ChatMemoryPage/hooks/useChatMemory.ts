/**
 * useChatMemory - all state and data logic for the Chat Memory page.
 * The component layer keeps only JSX rendering; state / data logic lives here.
 */
import type { MemoryReadScope } from '@/lib/api/chat-memory';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAgents, useTeams } from '@/services';
import { readAuth } from '@/components/LoginGate';
import { feedback, confirmThenRun } from '@/lib/feedback';
import { chatMemoryApi, type ChatMemoryBlock, type ChatMemorySearchHit } from '@/lib/teamApi';
import { type MemoryBlock, type MemoryLayer, type ScopeTab } from '../constants/types';
import { useScopeTabLabels } from '../constants/constants';
import {
  buildInitialLayerCounts,
  defaultTimeRange,
  isRangeTooLargeError,
  layerPageSize,
  mapLayerItem,
  type TimeRange,
} from '../utils/memory-utils';
import { getLayerCount } from '../utils/utils';

export function useChatMemory(props: { activeTeamId?: string | null } = {}) {
  const { t } = useTranslation();
  const scopeTabLabels = useScopeTabLabels();
  const auth = readAuth();
  const { activeTeamId: storeActiveTeamId, activeTeam } = useTeams();
  const currentUserId = auth?.user_id ?? '';
  const activeTeamId = props.activeTeamId ?? storeActiveTeamId;
  const { agents: teamAgents } = useAgents(activeTeamId);
  const ownedTeamAgents = useMemo(
    () => teamAgents.filter((a) => a.owner_user_id === currentUserId),
    [teamAgents, currentUserId],
  );

  const [blocks, setBlocks] = useState<MemoryBlock[]>([]);
  const [blocksLoading, setBlocksLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [layer, setLayer] = useState<MemoryLayer>('L1');
  const [layerPages, setLayerPages] = useState<
    Record<string, Partial<Record<MemoryLayer, number>>>
  >({});
  // Total count per layer within the current time window (key: `${blockId}|${layer}`).
  // layerCounts stores the full total (obtained with limit=1 when a block is selected); with a time filter (L0/L1),
  // only the BFF's res.total is the in-window count, and pagination must use it, otherwise the page count is inflated.
  const [windowTotals, setWindowTotals] = useState<
    Record<string, Partial<Record<MemoryLayer, number>>>
  >({});
  const [layerLoading, setLayerLoading] = useState(false);
  const [layerItemLoadingId, setLayerItemLoadingId] = useState<string | null>(null);
  // Manual refresh counter: incrementing re-triggers current-layer loading and the four-layer count fetch (driven by effect dependencies).
  const [refreshNonce, setRefreshNonce] = useState(0);
  // Detail-page time filter (only applies to L0 / L1), defaults to "previous day ~ now"
  const [timeRange, setTimeRange] = useState<TimeRange>(() => defaultTimeRange());
  // True when the backend detects the filter range is too large; BlockDetail shows a hint instead of the empty state
  const [rangeTooLarge, setRangeTooLarge] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showAllocate, setShowAllocate] = useState(false);
  // Open on Team assets: what the whole team shares is the most useful starting point.
  const [scopeTab, setScopeTab] = useState<ScopeTab>('team');
  const [agentFilter, setAgentFilter] = useState<string>('');

  useEffect(() => {
    if (ownedTeamAgents.length === 0) {
      setAgentFilter('');
      return;
    }
    if (!agentFilter || !ownedTeamAgents.some((a) => a.agent_id === agentFilter)) {
      setAgentFilter(ownedTeamAgents[0].agent_id);
    }
  }, [ownedTeamAgents, agentFilter]);

  // -- Data loading --
  // Request sequence number to prevent races: when switching tabs quickly, an earlier request may return later,
  // and the old tab's data would overwrite the new tab's data. Each fetch increments the sequence number,
  // and the response checks whether it is still the latest; if not, it is discarded.
  const fetchSeqRef = useRef(0);
  // Team from the previous fetch, used to distinguish "switch team" from "switch tab / switch agent".
  // On team switch, refresh silently (keep the old list until new data arrives), no empty flash or skeleton;
  // on tab / agent switch, clear + loading as before.
  const prevTeamIdRef = useRef(activeTeamId);
  // Cap on consecutive L0 "auto-expand time range" runs: when the window reaches its earliest point, expand back by 24h,
  // until the backend confirms the memory block has no records at earlier times either (reload returns empty -> l0Ended set).
  // This counter is an extreme fallback (prevents infinite loops in abnormal cases); a manual filter change resets it when the component remounts.
  const l0AutoExpandCountRef = useRef(0);

  const fetchBlocks = useCallback(async () => {
    if (!activeTeamId) {
      setBlocks([]);
      setBlocksLoading(false);
      return;
    }
    // With no agent selected on the fixed tab, don't send a request, but make sure loading is turned off
    if (scopeTab === 'fixed' && !agentFilter) {
      setBlocks([]);
      setBlocksLoading(false);
      return;
    }
    const seq = ++fetchSeqRef.current;
    // On team switch, refresh silently (keep the old list until new data arrives), no empty flash or skeleton;
    // on tab / agent switch, still clear + loading.
    const teamChanged = prevTeamIdRef.current !== activeTeamId;
    prevTeamIdRef.current = activeTeamId;
    if (!teamChanged) {
      setBlocksLoading(true);
      // Clear old data immediately - otherwise switching tabs first shows the previous tab's list,
      // then suddenly replaces it when new data arrives, which looks like a "flash".
      setBlocks([]);
    }
    try {
      let res: { items: ChatMemoryBlock[]; total?: number };
      if (scopeTab === 'fixed') {
        res = await chatMemoryApi.agentFixed(agentFilter);
      } else {
        res = await chatMemoryApi.teamAssets(activeTeamId);
      }
      if (seq !== fetchSeqRef.current) return; // superseded by a later request
      const mapped: MemoryBlock[] = res.items.map((b) => ({
        id: b.id,
        title: b.title,
        summary: b.summary ?? '',
        tags: [],
        updated_at_ms: b.updated_at_ms,
        agent_id: b.agent_id ?? undefined,
        uploaded_by_user_id: b.uploaded_by_user_id,
        scope: b.scope,
        layer_counts: b.layer_counts,
        bound_agent_count: b.bound_agent_count,
        layers: { L0: [], L1: [], L2: [], L3: [] },
        // Initially fill only the **real** counts returned by the backend (>0); layers that are 0 / not yet persisted stay undefined = "unknown".
        // Unknown layers show a placeholder badge, and real counts are requested on demand when the user switches to that layer tab,
        // avoiding pinging the other 3 layers just because a block was selected (pure pre-requests for things the user hasn't viewed).
        layerCounts: buildInitialLayerCounts(b.layer_counts),
      }));
      setBlocks(mapped);
    } catch (e: unknown) {
      if (seq !== fetchSeqRef.current) return;
      feedback.notify.error((e instanceof Error ? e.message : String(e)) || t('memory.notify.loadFailed'));
      setBlocks([]);
    } finally {
      if (seq === fetchSeqRef.current) setBlocksLoading(false);
    }
    // Note: setSelectedId is no longer called here - previously fetchBlocks' useCallback depended
    // on selectedId, so every block selection re-fetched the whole list (the main cause of lag).
    // The default-selection logic is now handled by a separate effect below.
  }, [activeTeamId, scopeTab, agentFilter, t]);

  // Trigger fetchBlocks: depends on raw params + fetchBlocks, and dedupes by key to avoid repeated triggers in a short time.
  // Previously, a bare `useEffect(() => fetchBlocks(), [fetchBlocks])` fired multiple times because the fetchBlocks reference changed
  // (agentFilter and other dependencies syncing asynchronously), causing the same endpoint to be requested repeatedly.
  const fetchKeyRef = useRef<string>('');
  useEffect(() => {
    // Only the fixed tab fetches by agentFilter; the team tab's data source (teamAssets) is unrelated to the selected
    // agent. If agentFilter were part of the team key, then once ownedTeamAgents finished loading asynchronously
    // agentFilter would change from '' to the first agent, changing the key and triggering a **fully duplicate**
    // teamAssets request (one extra call on page entry).
    const key =
      scopeTab === 'fixed'
        ? `${activeTeamId}|${scopeTab}|${agentFilter}`
        : `${activeTeamId}|${scopeTab}`;
    if (fetchKeyRef.current === key) return;
    fetchKeyRef.current = key;
    void fetchBlocks();
  }, [activeTeamId, scopeTab, agentFilter, fetchBlocks]);

  // After the list changes, clear the selection only if the currently selected memory block is no longer in the list.
  // Don't auto-select the first one on page entry (consistent with skill behavior); load details after the user clicks.
  useEffect(() => {
    if (selectedId && !blocks.some((b) => b.id === selectedId)) {
      setSelectedId(null);
    }
  }, [blocks, selectedId]);

  // -- Layer pagination loading --
  const selected = useMemo(
    () => (selectedId ? (blocks.find((b) => b.id === selectedId) ?? null) : null),
    [selectedId, blocks],
  );
  const layerPage = selected?.id ? (layerPages[selected.id]?.[layer] ?? 0) : 0;
  const pageSize = layerPageSize(layer);
  /** Total count of the current layer within the current time window; falls back to the full total when no window cache exists (L2/L3 always equal the full total) */
  const windowTotal = selected?.id
    ? (windowTotals[selected.id]?.[layer] ?? getLayerCount(selected, layer))
    : 0;

  const [memoryScope, setMemoryScope] = useState<MemoryReadScope>({});
  const scopeGeneration = useRef(0);
  const applyScope = useCallback((scope: MemoryReadScope) => {
    scopeGeneration.current++;
    setMemoryScope(scope);
    setLayerPages({});
    setWindowTotals({});
    setRangeTooLarge(false);
    setBlocks(prev => prev.map(b => ({
      ...b, l0Ended: false, layers: { ...b.layers, L0: [], L1: [] },
      layerCounts: { ...b.layerCounts, L0: undefined, L1: undefined },
    })));
  }, []);
  useEffect(() => { applyScope({}); }, [activeTeamId, agentFilter, scopeTab, applyScope]);

  // -- Layer counts: fetch all four layers in parallel once a block is selected --
  // Business confirmed: layer_counts returned by teamAssets / agentFixed / myAgents is unreliable,
  // accurate counts require calling the four layer endpoints L0/L1/L2/L3 for the selected block.
  // This was removed during an earlier endpoint optimization, which made the badge counts wrong.
  const layerCountSeqRef = useRef(0);
  // Records the last processed refreshNonce, to distinguish "selected block changed" from "manual refresh":
  // only on manual refresh (nonce changed) is the layerCounts cache ignored and the four-layer counts force-refetched.
  const layerCountNonceRef = useRef(refreshNonce);
  useEffect(() => {
    if (!selected?.id) return;
    const blockId = selected.id;
    const seq = ++layerCountSeqRef.current;
    const forceRefresh = layerCountNonceRef.current !== refreshNonce;
    layerCountNonceRef.current = refreshNonce;

    const layers: MemoryLayer[] = ['L0', 'L1', 'L2', 'L3'];
    layers.forEach((l) => {
      // Layers that already have real counts are not requested again; force refetch on manual refresh.
      if (!forceRefresh && selected.layerCounts[l] !== undefined) return;

      chatMemoryApi
        .layer(blockId, l, 1, 0, undefined, undefined, undefined, undefined, l === 'L0' || l === 'L1' ? memoryScope : undefined)
        .then((res) => {
          if (seq !== layerCountSeqRef.current) return; // superseded by a later selection
          setBlocks((prev) =>
            prev.map((b) =>
              b.id === blockId ? { ...b, layerCounts: { ...b.layerCounts, [l]: res.total } } : b,
            ),
          );
        })
        .catch(() => {
          // A single-layer count failure doesn't block other layers; ignore silently
        });
    });
    return () => { layerCountSeqRef.current++; };
  }, [selected?.id, refreshNonce, memoryScope]);

  // When switching memory blocks, reset the time filter to the default "previous day ~ now" (business confirmed: reset on every open)
  useEffect(() => {
    setTimeRange(defaultTimeRange());
    setRangeTooLarge(false);
  }, [selected?.id]);

  // On block switch / time range change, invalidate the in-window total cache (pagination and totals must be recomputed for the new window)
  useEffect(() => {
    setWindowTotals({});
  }, [selected?.id, timeRange.start, timeRange.end]);

  useEffect(() => {
    if (!selected?.id) {
      setLayerLoading(false);
      return;
    }
    let cancelled = false;
    setLayerLoading(true);
    // The time filter only applies to L0 / L1; L2 / L3 are aggregated products and take no time params
    const useTimeFilter = layer === 'L0' || layer === 'L1';
    const timeStart = useTimeFilter ? timeRange.start || undefined : undefined;
    const timeEnd = useTimeFilter ? timeRange.end || undefined : undefined;
    chatMemoryApi
      .layer(
        selected.id,
        layer,
        pageSize,
        layerPage * pageSize,
        undefined,
        undefined,
        timeStart,
        timeEnd,
        useTimeFilter ? memoryScope : undefined,
      )
      .then((res) => {
        if (cancelled) return;
        setRangeTooLarge(false);
        // With a time filter, res.total is the count "within the current time window"; store it separately for pagination
        // (layerCounts remains the full total and must not be touched). L2/L3 have no time dimension, so window total = full total.
        setWindowTotals((prev) => ({
          ...prev,
          [selected.id]: { ...(prev[selected.id] ?? {}), [layer]: res.total },
        }));
        setBlocks((prev) =>
          prev.map((b) => {
            if (b.id !== selected.id) return b;
            const updated = {
              ...b,
              layers: { ...b.layers },
              // Note: for time-range queries res.total is the count "within the range", not the full total.
              // The full total was already fetched via a limit=1 request when the block was selected and stored in layerCounts;
              // it must not be overwritten here, or the badge count / L0 load-more check would be wrong.
              // Only sync the full total when there is no time filter (L2/L3, or L0/L1 after the time range is cleared).
              ...(!useTimeFilter
                ? { layerCounts: { ...b.layerCounts, [layer]: res.total } }
                : {}),
            };
            if (res.layer === 'L0') {
              updated.layers.L0 = res.items;
              // On first load / reload after the time filter changes: records in window -> reset "reached earliest",
              // no records -> set it (the memory block has no data at earlier times either, so auto-expansion stops here).
              // This is the convergence condition of auto-expanding the time range, avoiding endless backward expansion.
              updated.l0Ended = res.items.length === 0;
            } else if (res.layer === 'L1') updated.layers.L1 = res.items.map(mapLayerItem);
            else if (res.layer === 'L2') updated.layers.L2 = res.items.map(mapLayerItem);
            else if (res.layer === 'L3') updated.layers.L3 = res.items.map(mapLayerItem);
            return updated;
          }),
        );
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        // Range too large: no error toast; BlockDetail renders the "too many memory entries" guidance instead
        if (isRangeTooLargeError(e)) {
          setRangeTooLarge(true);
          return;
        }
        feedback.notify.error(e instanceof Error ? e.message : t('memory.notify.layerFailed'));
      })
      .finally(() => {
        if (!cancelled) setLayerLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selected?.id, layer, layerPage, pageSize, timeRange.start, timeRange.end, refreshNonce, memoryScope, t]);

  const handleLayerPageChange = useCallback(
    (nextPage: number) => {
      if (!selected?.id) return;
      setLayerPages((prev) => ({
        ...prev,
        [selected.id]: { ...(prev[selected.id] ?? {}), [layer]: Math.max(0, nextPage) },
      }));
    },
    [selected?.id, layer],
  );

  // -- L0 load more (triggered by pull-down / scrolling to the top) --
  // L0 always consumes page 0 (the latest batch); "load more" uses the timestamp of the last message as a cursor
  // (before_ts) to request earlier messages, instead of using the array length as an offset.
  // Reason: the store's scan+skip is expensive for large offsets; filtering by timestamp reduces the query from O(offset+limit)
  // to O(limit). The array keeps the backend's new->old order, the render layer reverses it to old->new, and appended items appear at the top.
  const [l0MoreLoading, setL0MoreLoading] = useState(false);
  const handleL0LoadMore = useCallback(async () => {
    if (!selected?.id || layer !== 'L0' || l0MoreLoading) return;
    const items = selected.layers.L0;
    const total = selected.layerCounts.L0 ?? items.length;
    // Already confirmed to have reached the earliest in the current time window: send no request (double safeguard; BlockDetail normally hides the entry)
    if (selected.l0Ended) return;
    if (items.length >= total) return;
    // Cursor: the array is ordered new->old, so the last item is the oldest loaded message
    const lastItem = items[items.length - 1];
    const beforeTs = lastItem?.created_at;
    setL0MoreLoading(true);
    try {
      // When beforeTs has a value, pass offset 0 (the backend filters by time_end); on first load without beforeTs, use offset=0.
      // Pass through the timeStart lower bound: loading earlier messages must not go beyond the user's filter range, consistent with the first load.
      const timeStart = timeRange.start || undefined;
      const generation = scopeGeneration.current;
      const res = await chatMemoryApi.layer(
        selected.id,
        'L0',
        pageSize,
        0,
        undefined,
        beforeTs,
        timeStart,
        undefined,
        memoryScope,
      );
      if (generation !== scopeGeneration.current) return;
      const noMore = res.items.length === 0;
      setBlocks((prev) =>
        prev.map((b) => {
          if (b.id !== selected.id) return b;
          // Defensive dedupe: when concurrency/refresh makes pages overlap, don't render the same message twice
          const existing = new Set(b.layers.L0.map((m) => m.id));
          const more = res.items.filter((m) => !existing.has(m.id));
          // Note: with cursor pagination the backend's total is the remaining count after filtering (time_end < beforeTs),
          // not the full total. Keep the full total from the first load, to avoid the false impression that "the total decreases after loading more".
          return {
            ...b,
            layers: { ...b.layers, L0: [...b.layers.L0, ...more] },
            // No new items this time (empty after dedupe) = reached the earliest in the current time window; set the flag to hide the "load earlier" entry
            l0Ended: b.l0Ended || more.length === 0,
          };
        }),
      );
      // When the window has reached its earliest point -> auto-expand the time range backward (24h earlier), triggering an L0 reload,
      // so users can keep seeing earlier memories without editing the filter by hand (design intent: the time filter shouldn't be
      // an obstacle to tracing back history). If still no data after reload, the effect sets l0Ended to stop expansion.
      // count is only an extreme fallback against infinite loops; the normal path converges naturally via "empty after expansion -> l0Ended".
      if (noMore && timeRange.start && l0AutoExpandCountRef.current < 30) {
        l0AutoExpandCountRef.current += 1;
        const newStart = new Date(new Date(timeRange.start).getTime() - 24 * 60 * 60 * 1000);
        setL0MoreLoading(false);
        setTimeRange((prev) => ({ ...prev, start: newStart.toISOString() }));
        return;
      }
    } catch (e: unknown) {
      feedback.notify.error((e instanceof Error ? e.message : String(e)) || t('memory.notify.layerFailed'));
    } finally {
      setL0MoreLoading(false);
    }
  }, [selected, layer, l0MoreLoading, pageSize, timeRange.start, memoryScope, t]);

  const handleLayerItemLoad = useCallback(
    async (itemId: string) => {
      if (!selected?.id || layer !== 'L2') return;
      const current = selected.layers.L2.find((item) => item.id === itemId);
      if (!current) return;
      if (current.body.trim()) {
        setBlocks((prev) =>
          prev.map((b) => {
            if (b.id !== selected.id) return b;
            return {
              ...b,
              layers: {
                ...b.layers,
                L2: b.layers.L2.map((item) =>
                  item.id === itemId ? { ...item, body: '', tags: [] } : item,
                ),
              },
            };
          }),
        );
        return;
      }
      setLayerItemLoadingId(itemId);
      try {
        const res = await chatMemoryApi.layer(selected.id, 'L2', 1, 0, itemId);
        const loaded = res.items[0] ? mapLayerItem(res.items[0]) : null;
        if (!loaded) return;
        setBlocks((prev) =>
          prev.map((b) => {
            if (b.id !== selected.id) return b;
            return {
              ...b,
              layers: {
                ...b.layers,
                L2: b.layers.L2.map((item) => (item.id === itemId ? { ...item, ...loaded } : item)),
              },
            };
          }),
        );
      } catch (e: unknown) {
        feedback.notify.error((e instanceof Error ? e.message : String(e)) || t('memory.notify.l2Failed'));
      } finally {
        setLayerItemLoadingId(null);
      }
    },
    [selected?.id, selected?.layers.L2, layer, t],
  );

  // -- Edit: save single-layer content (Owner-only; on success optimistically update the entry body) --
  // L1 = content overwrite; L2 = whole scenario body overwrite (BFF strips META before writing, kernel rebuilds META);
  // L3 = whole core persona overwrite. On failure it throws, leaving the caller (edit dialog) to keep the input and show a hint.
  const handleSaveLayerItem = useCallback(
    async (targetLayer: 'L1' | 'L2' | 'L3', itemId: string, content: string) => {
      if (!selected?.id) return;
      await chatMemoryApi.updateLayer(selected.id, targetLayer, {
        id: itemId,
        content,
      });
      setBlocks((prev) =>
        prev.map((b) => {
          if (b.id !== selected.id) return b;
          return {
            ...b,
            layers: {
              ...b.layers,
              [targetLayer]: b.layers[targetLayer].map((item) =>
                item.id === itemId ? { ...item, body: content } : item,
              ),
            },
          };
        }),
      );
      feedback.notify.success(t('memory.notify.editSuccess'));
    },
    [selected?.id, t],
  );

  // -- Search: L0 (conversation) / L1 (atomic memory) semantic / keyword search --
  // Cross-session recall, returns hits with a score; the result state is managed by BlockDetail,
  // and only the request function is provided here (depends on the currently selected block).
  const searchLayer = useCallback(
    async (targetLayer: 'L0' | 'L1', query: string): Promise<ChatMemorySearchHit[]> => {
      if (!selected?.id) return [];
      const res = await chatMemoryApi.searchLayer(selected.id, targetLayer, query, 30, undefined, memoryScope);
      return res.items ?? [];
    },
    [selected?.id, memoryScope],
  );

  // -- Filters and helpers --
  const filtered = useMemo(() => {
    if (scopeTab === 'fixed')
      return agentFilter ? blocks.filter((b) => b.agent_id === agentFilter) : [];
    return blocks;
  }, [blocks, scopeTab, agentFilter]);

  function agentLabel(id?: string): string {
    if (!id) return '';
    const a = teamAgents.find((x) => x.agent_id === id);
    return a ? a.name : id;
  }

  function selfChatMemoryAgentId(b: MemoryBlock): string | undefined {
    if (!activeTeamId) return undefined;
    const prefix = `chat_memory-${activeTeamId}-`;
    if (b.id.startsWith(prefix)) return b.id.slice(prefix.length) || undefined;
    return b.agent_id;
  }

  function isSelfChatMemory(b: MemoryBlock): boolean {
    // Only count as self when "this chat_memory is the own memory of the **agent currently being viewed**" - unbinding is not allowed.
    // Earlier bug: any asset named `chat_memory-{team}-{agentX}` was judged as self,
    // so after another agent's memory was borrowed into the current agent (e.g. test3 borrowed test-bugfix's),
    // it was also misjudged as self, and the "unbind" button never showed.
    // On the fixed tab agentFilter is the current agent; team/personal tabs have no "unbind" semantics,
    // so the original prefix check is kept as a fallback.
    if (!activeTeamId) return false;
    if (scopeTab === 'fixed' && agentFilter) {
      return b.id === `chat_memory-${activeTeamId}-${agentFilter}`;
    }
    const ownerAgentId = selfChatMemoryAgentId(b);
    return !!ownerAgentId && b.id === `chat_memory-${activeTeamId}-${ownerAgentId}`;
  }

  function allocatableAgents(b: MemoryBlock) {
    // Doc section 4.5 allocate permission rules:
    //   1. agent.owner = me (can only allocate to agents you own, otherwise 403 NOT_YOUR_AGENT)
    //   3. An agent's own chat_memory cannot be allocated to itself
    // So the data source is ownedTeamAgents, excluding the agent that owns this memory block.
    const ownerAgentId = selfChatMemoryAgentId(b);
    return ownedTeamAgents
      .filter((a) => a.agent_id !== ownerAgentId)
      .map((a) => ({ agent_id: a.agent_id, name: a.name }));
  }

  // -- Actions --
  async function handleDeleteBlock(id: string) {
    const block = blocks.find((b) => b.id === id);
    const teamId = activeTeamId;
    const agentId = block?.agent_id;
    if (!teamId || !agentId) return;
    await confirmThenRun(
      {
        message: t('memory.confirm.unbind'),
        description: t('memory.confirm.unbind.desc'),
        okText: t('memory.confirm.unbind.ok'),
      },
      async () => {
        await chatMemoryApi.unbind(teamId, id, agentId);
        setBlocks((prev) => prev.filter((b) => b.id !== id));
        if (selectedId === id) setSelectedId(null);
        feedback.notify.success(t('memory.notify.unbound'));
      },
      (e) => feedback.notify.error((e as Error)?.message || t('memory.notify.unbindFailed')),
    );
  }

  async function handleImport({
    agent_id,
    messages,
  }: {
    agent_id: string;
    messages: Array<{ role: string; content: string }>;
  }) {
    try {
      if (!activeTeamId || !agent_id) {
        feedback.notify.warning(t('memory.notify.selectAgent'));
        return;
      }
      await chatMemoryApi.import({ teamId: activeTeamId, agentId: agent_id, messages });
      feedback.notify.success(t('memory.notify.importSuccess', { count: messages.length }));
      setShowImport(false);
      fetchBlocks();
    } catch (e: unknown) {
      feedback.notify.error((e instanceof Error ? e.message : String(e)) || t('memory.notify.importFailed'));
    }
  }

  // Share/private toggle: a capability unique to the former personal tab; after the personal tab was removed it moved
  // to the asset items of the "Agent assets (fixed)" tab (owner-only, see ChatMemoryPanel rendering).
  async function handleToggleScope(block: MemoryBlock, newScope: 'team' | 'private') {
    if (block.scope === newScope) return;
    // Confirm first when switching to private: other agents that already borrowed this memory can no longer use it.
    // The note only raises awareness and doesn't list affected agents (the kernel doesn't prune actively, so no exact number is needed).
    if (newScope === 'private') {
      const ok = await feedback.confirm({
        message: t('memory.confirm.private'),
        description: t('memory.confirm.private.desc'),
        okText: t('memory.confirm.private.ok'),
      });
      if (!ok) return;
    }
    try {
      await chatMemoryApi.patchScope(block.id, newScope);
      feedback.notify.success(
        newScope === 'team' ? t('memory.notify.scopeTeam') : t('memory.notify.scopePrivate'),
      );
      fetchBlocks();
    } catch (e: unknown) {
      feedback.notify.error((e instanceof Error ? e.message : String(e)) || t('memory.notify.scopeFailed'));
    }
  }

  // Manually refresh the current layer of the selected block: invalidate the window total cache and increment the nonce,
  // triggering the main load effect to refetch the current layer and the four-layer count effect to force-refetch counts.
  const refreshLayer = useCallback(() => {
    if (!selected?.id) return;
    // Invalidate the current block's window total cache (so windowTotal falls back to the full total until the main load effect refills it)
    setWindowTotals((prev) => {
      if (!(selected.id in prev)) return prev;
      const next = { ...prev };
      delete next[selected.id];
      return next;
    });
    // On refresh, reset the time filter to "now ~ previous day": otherwise newly written L0/L1 memories would be filtered out
    // because timeRange.end stays at the page load time, which looks like "no new data after clicking refresh".
    setTimeRange(defaultTimeRange());
    setRangeTooLarge(false);
    // Increment nonce: triggers the main load effect (refetch current layer) and the four-layer count effect (force-refetch counts)
    setRefreshNonce((n) => n + 1);
  }, [selected?.id]);

  return {
    memoryScope, applyScope,
    // context
    activeTeam,
    activeTeamId,
    currentUserId,
    ownedTeamAgents,
    teamAgents,
    scopeTabLabels,
    // state
    blocks,
    blocksLoading,
    selectedId,
    setSelectedId,
    layer,
    setLayer,
    layerPages,
    layerLoading,
    layerItemLoadingId,
    l0MoreLoading,
    timeRange,
    setTimeRange,
    rangeTooLarge,
    showImport,
    setShowImport,
    showAllocate,
    setShowAllocate,
    scopeTab,
    setScopeTab,
    agentFilter,
    setAgentFilter,
    // computed
    selected,
    layerPage,
    pageSize,
    windowTotal,
    filtered,
    // handlers
    fetchBlocks,
    refreshLayer,
    handleLayerPageChange,
    handleL0LoadMore,
    handleLayerItemLoad,
    handleSaveLayerItem,
    searchLayer,
    handleDeleteBlock,
    handleImport,
    handleToggleScope,
    // helpers
    agentLabel,
    allocatableAgents,
    isSelfChatMemory,
  };
}

export type ChatMemoryStore = ReturnType<typeof useChatMemory>;
