import { failureHint, running, sourceCounts, startIngestion } from '../utils/ingestion';
import { wikiFilename, wikiText } from '@/lib/wiki-document';
/**
 * useWikiSources -- all state and data logic for the Wiki assets page.
 * The component layer keeps only JSX rendering; state / data logic lives here.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { knowledgeApi, wikiStageLabel, type GraphData, type WikiDetail, type WikiPage } from '@/lib/api/knowledge-api';
import { useTeams, useAgents } from '@/services';
import { readAuth } from '@/components/LoginGate';
import { feedback, confirmThenRun } from '@/lib/feedback';
import { findExistingRawFilenames, formatOverwriteFilenames } from '../utils/wiki-upload-utils';
import { type DetailTab, type SearchResult, type StatusFilter, type SubView, type ViewMode, type WikiScopeTab } from '../constants/wiki-constants';

export function useWikiSources() {
  const { t } = useTranslation();
  const [sources, setSources] = useState<WikiDetail[]>([]);
  const [loading, setLoading] = useState(false);
  // Open on Team assets: what the whole team shares is the most useful starting point.
  const [scopeTab, setScopeTab] = useState<WikiScopeTab>('team');
  const [keyword, setKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [viewMode, setViewMode] = useState<ViewMode>('card');
  const [subView, setSubView] = useState<SubView>('list');
  const [selectedWikiId, setSelectedWikiId] = useState('');

  // Create wiki
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const uploadInFlightRef = useRef(false);

  // Allocate-to-agent
  const [allocateTarget, setAllocateTarget] = useState<{ wiki_id: string; name: string } | null>(
    null,
  );
  const [fixedBoundIds, setFixedBoundIds] = useState<Set<string>>(new Set());
  const { activeTeamId, activeTeam } = useTeams();
  // The "Configurable scope" tab needs the current user's identity; use the team role instead.
  const auth = readAuth();
  const currentUser = auth?.user_id ?? '';
  // The fixed assets tab lists only agents owned by the user (consistent with the ChatMemory / Skills panels,
  // and with the doc §4.2 permission rule: agent-fixed only allows viewing agents the caller owns).
  // Previously readActiveTeamAgents returned all team agents, letting users see other people's agents.
  const { agents: allAgents } = useAgents(activeTeamId);
  const teamAgents = useMemo(
    () =>
      allAgents
        .filter((a) => a.owner_user_id === currentUser)
        .map((a) => ({ id: a.agent_id, name: a.name })),
    [allAgents, currentUser],
  );
  // agent_id selected under the fixed tab
  const [agentFilter, setAgentFilter] = useState<string>('');

  useEffect(() => {
    if (teamAgents.length === 0) {
      setAgentFilter('');
      return;
    }
    if (!agentFilter || !teamAgents.some((a) => a.id === agentFilter)) {
      setAgentFilter(teamAgents[0].id);
    }
  }, [teamAgents, agentFilter]);

  const fetchFixedBindings = useCallback(async () => {
    if (!agentFilter) {
      setFixedBoundIds(new Set());
      return;
    }
    try {
      const items = await knowledgeApi.wiki.agentFixed(agentFilter);
      setFixedBoundIds(new Set(items.map((it) => it.knowledge_id)));
    } catch (e: unknown) {
      feedback.notify.error((e instanceof Error ? e.message : String(e)) || t('wiki.notify.loadFixedFailed'));
      setFixedBoundIds(new Set());
    }
  }, [agentFilter]);

  useEffect(() => {
    if (scopeTab === 'fixed') void fetchFixedBindings();
  }, [scopeTab, fetchFixedBindings]);

  // Filter by owning tab
  const scopeSources = useMemo(() => {
    if (scopeTab === 'team') return sources;
    if (scopeTab === 'fixed') {
      if (!agentFilter) return [];
      return sources.filter((source) => source.wiki_id && fixedBoundIds.has(source.wiki_id));
    }
    return sources;
  }, [sources, scopeTab, agentFilter, fixedBoundIds]);

  // Stats are affected only by the asset scope, so search or status filters don't distort the overview data.
  const stats = useMemo(
    () => ({
      total: scopeSources.length,
      ready: scopeSources.filter((source) => source.status === 'ready').length,
      processing: scopeSources.filter(
        (source) => source.status === 'pending' || source.status === 'processing',
      ).length,
      totalPages: scopeSources.reduce((sum, source) => sum + (source.page_count ?? 0), 0),
    }),
    [scopeSources],
  );

  const filteredSources = useMemo(() => {
    const normalizedKeyword = keyword.trim().toLowerCase();
    return scopeSources.filter((source) => {
      const isProcessing = source.status === 'pending' || source.status === 'processing';
      if (statusFilter === 'ready' && source.status !== 'ready') return false;
      if (statusFilter === 'processing' && !isProcessing) return false;
      if (!normalizedKeyword) return true;
      return (
        source.name.toLowerCase().includes(normalizedKeyword) ||
        source.wiki_id.toLowerCase().includes(normalizedKeyword) ||
        (source.owner_user_id ?? '').toLowerCase().includes(normalizedKeyword)
      );
    });
  }, [scopeSources, keyword, statusFilter]);

  // Detail view state (Wiki details: graph / pages / search tabs)
  const [activeTab, setActiveTab] = useState<DetailTab>('overview');
  const [pages, setPages] = useState<WikiPage[]>([]);
  const [graphData, setGraphData] = useState<GraphData | null>(null);
  const [graphLoading, setGraphLoading] = useState(false);
  const [selectedPage, setSelectedPage] = useState<WikiPage | null>(null);
  const [readContent, setReadContent] = useState('');
  const [readLoading, setReadLoading] = useState(false);
  const [pageTypeFilter, setPageTypeFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);

  // Add doc (add documents: file / pasted markdown)
  const [showAddDoc, setShowAddDoc] = useState(false);
  const [addDocTab, setAddDocTab] = useState<'file' | 'markdown'>('file');
  // Batch markdown: each item { filename, content }, can be added or removed
  const [mdDocs, setMdDocs] = useState<Array<{ filename: string; content: string }>>([
    { filename: '', content: '' },
  ]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // --- Fetch ---
  // Request sequence number guards against races: when switching tabs quickly, an earlier request may return later,
  // and the old tab's data would overwrite the new tab's data. Each fetch increments the sequence;
  // when a response arrives, check that the sequence is still the latest, and discard it if not.
  const fetchSeqRef = useRef(0);

  const fetchSources = useCallback(async () => {
    if (!activeTeamId) {
      setSources([]);
      setLoading(false);
      return;
    }
    const seq = ++fetchSeqRef.current;
    // On team switch, refresh silently (keep the old list until new data arrives), no empty flash or skeleton;
    // tab switch still clears + loading (so the previous tab's list is not seen).
    const teamChanged = prevTeamIdRef.current !== activeTeamId;
    if (!teamChanged) {
      setLoading(true);
      // Clear old data immediately -- otherwise switching tabs first shows the previous tab's list,
      // then suddenly replaces it when new data arrives, which looks like a "flash".
      setSources([]);
    }
    try {
      // Assets are unified at team level (visibility=team); there is no private / "my assets" concept.
      // The fixed tab also fetches all team assets, then filters by fixedBoundIds.
      const d = await knowledgeApi.wiki.teamAssets(activeTeamId);
      if (seq !== fetchSeqRef.current) return; // superseded by a later request
      setSources(Array.isArray(d) ? d : []);
    } catch (e: unknown) {
      if (seq !== fetchSeqRef.current) return;
      feedback.notify.error(e);
      setSources([]);
    } finally {
      if (seq === fetchSeqRef.current) setLoading(false);
    }
  }, [activeTeamId, scopeTab]);

  // Trigger fetchSources: depends on raw params + fetchSources, deduped by key to avoid repeated triggers in a short time.
  const fetchKeyRef = useRef<string>('');
  useEffect(() => {
    const key = `${activeTeamId}|${scopeTab}`;
    if (fetchKeyRef.current === key) return;
    fetchKeyRef.current = key;
    void fetchSources();
  }, [activeTeamId, scopeTab, fetchSources]);

  // On team switch, leave the details and clear the old wiki's local state, so the previous team's pages/graph/content is not still shown.
  const detailRequest = useRef(0);
  const prevTeamIdRef = useRef(activeTeamId);
  useEffect(() => {
    if (prevTeamIdRef.current === activeTeamId) return;
    detailRequest.current++;
    setSources([]);
    prevTeamIdRef.current = activeTeamId;
    setSubView('list');
    setSelectedWikiId('');
    setActiveTab('overview');
    setSelectedPage(null);
    setSearchQuery('');
    setSearchResults([]);
    setPageTypeFilter('all');
    setPages([]);
    setGraphData(null);
    setReadContent('');
    setShowAddDoc(false);
  }, [activeTeamId]);


  const fetchDetail = useCallback(async (wikiId: string) => {
    const seq = ++detailRequest.current;
    setGraphLoading(true);
    // The two sub-requests each have their own fallback, which the outer catch cannot see; use a flag to detect any failure and show one hint,
    // so the detail page does not silently go blank on load failure leaving the user unable to tell.
    let hadError = false;
    try {
      const [g, p] = await Promise.all([
        knowledgeApi.wiki.graph(wikiId).catch(() => {
          hadError = true;
          return null;
        }),
        knowledgeApi.wiki.pages(wikiId).catch(() => {
          hadError = true;
          return [];
        }),
      ]);
      if (seq !== detailRequest.current) return;
      setGraphData(g);
      setPages(Array.isArray(p) ? p : (p as { pages?: WikiPage[] } | null)?.pages || []);
    } finally {
      if (seq === detailRequest.current) setGraphLoading(false);
    }
    if (hadError) feedback.notify.error(t('wiki.notify.loadDetailFailed'));
  }, []);

  async function handleUnbindWiki(wikiId: string) {
    if (!agentFilter) return;
    await confirmThenRun(
      {
        message: t('wiki.confirm.unbind'),
        description: t('wiki.confirm.unbind.desc'),
        okText: t('wiki.confirm.unbind.ok'),
      },
      async () => {
        await knowledgeApi.wiki.unbind(wikiId, agentFilter);
        feedback.notify.success(t('wiki.notify.unbound'));
        if (selectedWikiId === wikiId) setSelectedWikiId('');
        await fetchFixedBindings();
        await fetchSources();
      },
      (e) => feedback.notify.error((e as Error)?.message || t('wiki.notify.unbindFailed')),
    );
  }

  // --- Handlers ---
  const handleCreate = async () => {
    if (!newName.trim() || !activeTeamId) return;
    setSubmitting(true);
    try {
      await knowledgeApi.wiki.create(activeTeamId, newName.trim());
      feedback.notify.success(t('wiki.notify.created', { name: newName.trim() }));
      setShowCreate(false);
      setNewName('');
      fetchSources();
    } catch (e: unknown) {
      feedback.notify.error(e);
    } finally {
      setSubmitting(false);
    }
  };

  const [starting, setStarting] = useState('');
  const lock = useRef(false);
  const [problem, setProblem] = useState({ id: '', message: '' });
  const [progress, setProgress] = useState<Record<string, {
    started: number;
    counts?: ReturnType<typeof sourceCounts>;
    pageCount?: number;
    interrupted?: boolean;
  }>>({});
  const [paused, setPaused] = useState(false);
  const runningWikiIds = useMemo(() => new Set(sources.filter(running).map(s => s.wiki_id)), [sources]);
  const runningWikiKey = JSON.stringify([...runningWikiIds].sort());
  const ingestBusy = !!starting || submitting || runningWikiIds.size > 0;
  const currentWiki = sources.find(s => s.wiki_id === selectedWikiId);
  const watch = progress[selectedWikiId];
  const displayIngestState = {
    active: !!selectedWikiId && (starting === selectedWikiId || runningWikiIds.has(selectedWikiId)),
    stage: starting === selectedWikiId ? 'Checking documents' :
      currentWiki ? wikiStageLabel(currentWiki.status, currentWiki.internal_status) : '',
    ...watch,
    error: problem.id === selectedWikiId ? problem.message :
      currentWiki?.status === 'failed' ? failureHint(currentWiki.sync_error) : '',
  };

  useEffect(() => {
    setPaused(false);
    setStarting('');
    lock.current = false;
    setProblem({ id: '', message: '' });
    setProgress({});
  }, [activeTeamId]);

  useEffect(() => {
    const ids = JSON.parse(runningWikiKey) as string[];
    if (!ids.length || paused || !activeTeamId) return;
    let cancelled = false;
    let timer: number | undefined;
    let checks = 0;
    const failures = new Map<string, number>();
    const poll = async () => {
      checks++;
      await Promise.all(ids.map(async id => {
        let detail: WikiDetail;
        try {
          detail = await knowledgeApi.wiki.get(id);
          failures.delete(id);
        } catch {
          if (cancelled) return;
          const attempts = (failures.get(id) ?? 0) + 1;
          failures.set(id, attempts);
          setProgress(prev => ({ ...prev, [id]: { ...prev[id], started: prev[id]?.started ?? Date.now(), interrupted: true } }));
          return;
        }
        if (cancelled) return;
        const active = running(detail);
        if (active && id === selectedWikiId && checks % 2 === 1) {
          const [raw, pagesNow] = await Promise.all([
            knowledgeApi.wiki.rawList(id).catch(() => null),
            knowledgeApi.wiki.pages(id).catch(() => null),
          ]);
          if (cancelled) return;
          setProgress(prev => ({ ...prev, [id]: {
            started: prev[id]?.started ?? Date.now(),
            counts: raw ? sourceCounts(raw.files) : prev[id]?.counts,
            pageCount: pagesNow?.length ?? prev[id]?.pageCount,
          } }));
        } else if (active) {
          setProgress(prev => ({ ...prev, [id]: { ...prev[id], started: prev[id]?.started ?? Date.now(), interrupted: false } }));
        }
        setSources(prev => prev.map(s => s.wiki_id === id ? { ...s, ...detail } : s));
        if (active) return;
        if (id === selectedWikiId) {
          setRawRefreshKey(k => k + 1);
          void fetchDetail(id);
        }
        if (detail.status === 'ready') {
          feedback.notify.success(t('wiki.notify.ingestComplete', { count: detail.page_count ?? 0 }));
        } else {
          const message = failureHint(detail.sync_error);
          setProblem({ id, message });
          feedback.notify.error(message);
        }
      }));
      if (cancelled) return;
      if (checks >= 300 || ids.every(id => (failures.get(id) ?? 0) >= 3)) setPaused(true);
      else timer = window.setTimeout(poll, 2000);
    };
    void poll();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [runningWikiKey, selectedWikiId, activeTeamId, fetchDetail, paused, t]);

  const handleIngest = async (wikiId: string) => {
    if (lock.current || uploadInFlightRef.current || ingestBusy || !activeTeamId ||
        prevTeamIdRef.current !== activeTeamId) return;
    lock.current = true;
    setStarting(wikiId);
    setPaused(false);
    setProblem({ id: '', message: '' });
    const current = () => prevTeamIdRef.current === activeTeamId;
    setProgress(prev => ({ ...prev, [wikiId]: { started: Date.now() } }));
    try {
      await startIngestion(knowledgeApi.wiki, wikiId, current);
      if (current()) setSources(prev => prev.map(s => s.wiki_id === wikiId
        ? { ...s, status: 'pending', internal_status: null, sync_error: null } : s));
    } catch (error) {
      if (!current()) return;
      const message = failureHint(error);
      setProblem({ id: wikiId, message });
      feedback.notify.error(message);
    } finally {
      if (current()) { lock.current = false; setStarting(''); }
    }
  };

  const handleDelete = async (wikiId: string, name: string) => {
    await confirmThenRun(
      {
        message: t('wiki.confirm.delete', { name }),
        okText: t('common.delete'),
      },
      async () => {
        await knowledgeApi.wiki.delete(wikiId);
        if (selectedWikiId === wikiId) setSubView('list');
        fetchSources();
      },
    );
  };

  const openDetail = (wikiId: string) => {
    setSelectedWikiId(wikiId);
    setActiveTab('overview');
    setSelectedPage(null);
    setSearchQuery('');
    setSearchResults([]);
    setPageTypeFilter('all');
    // When switching to another wiki's details, the previous wiki's detail-level data (page list / graph / read content) must be cleared.
    // Otherwise, before the new wiki's fetchDetail returns, the overview/graph/pages tabs flash the previous wiki's content.
    setPages([]);
    setGraphData(null);
    setReadContent('');
    setSubView('detail');
    fetchDetail(wikiId);
  };

  const handleReadPage = async (page: WikiPage) => {
    if (!selectedWikiId) return;
    // When switching pages, clear the old content first and then enter loading -- otherwise derived metadata (from readContent)
    // would keep the previous document's labels before the new content returns, looking like a "flash of the old document".
    setSelectedPage(page);
    setReadContent('');
    setReadLoading(true);
    try {
      const r = await knowledgeApi.wiki.read(
        selectedWikiId,
        (page as { id?: string }).id || page.path,
      );
      setReadContent(r?.content || '');
    } catch (e: unknown) {
      setReadContent('');
      feedback.notify.error((e instanceof Error ? e.message : String(e)) || t('wiki.notify.readPageFailed'));
    } finally {
      setReadLoading(false);
    }
  };

  const handleDeletePage = async (page: WikiPage) => {
    if (!selectedWikiId) return;
    const ref = (page as { id?: string }).id || page.path;
    await confirmThenRun(
      {
        message: t('wiki.confirm.deletePage', { name: page.title || ref }),
        description: t('wiki.confirm.deletePage.desc'),
        okText: t('common.delete'),
      },
      async () => {
        await knowledgeApi.wiki.pageDelete(selectedWikiId, [ref]);
        feedback.notify.success(t('wiki.notify.pageDeleted'));
        if (selectedPage && ((selectedPage as { id?: string }).id || selectedPage.path) === ref) {
          setSelectedPage(null);
          setReadContent('');
        }
        await fetchDetail(selectedWikiId);
      },
      (e) => feedback.notify.error((e as Error)?.message || t('wiki.notify.pageDeleteFailed')),
    );
  };

  const handleDeleteRaw = async (filename: string) => {
    if (!selectedWikiId) return;
    await confirmThenRun(
      {
        message: t('wiki.confirm.deleteRaw', { name: filename }),
        description: t('wiki.confirm.deleteRaw.desc'),
        okText: t('common.delete'),
      },
      async () => {
        await knowledgeApi.wiki.rawDelete(selectedWikiId, [filename]);
        feedback.notify.success(t('wiki.notify.rawDeleted'));
        if (selectedPage?.path === `raw/${filename}`) {
          setSelectedPage(null);
          setReadContent('');
        }
        await fetchDetail(selectedWikiId);
      },
      (e) => feedback.notify.error((e as Error)?.message || t('wiki.notify.rawDeleteFailed')),
    );
  };

  const handleSearch = async () => {
    if (!searchQuery.trim() || !selectedWikiId) return;
    setSearching(true);
    try {
      const r = await knowledgeApi.wiki.search(selectedWikiId, searchQuery, 20);
      setSearchResults((r as { results?: SearchResult[] }).results || []);
    } catch (e: unknown) {
      feedback.notify.error(e);
    } finally {
      setSearching(false);
    }
  };

  // Raw document list refresh signal: RawFilesSection keeps its own independent state and reloads only when wikiId changes;
  // after a successful upload, fetchDetail refreshes only pages/graph and does not make it re-fetch. Incrementing this key forces a reload.
  const [rawRefreshKey, setRawRefreshKey] = useState(0);

  const confirmOverwrite = async (filenames: readonly string[]): Promise<boolean> => {
    try {
      const { files } = await knowledgeApi.wiki.rawList(selectedWikiId);
      const existing = findExistingRawFilenames(
        filenames,
        files.map((file) => file.filename),
      );
      if (existing.length === 0) return true;

      return feedback.confirm({
        message: t('wiki.detail.overwrite.title', { count: existing.length }),
        description: t('wiki.detail.overwrite.desc', { files: formatOverwriteFilenames(existing) }),
        okText: t('wiki.detail.overwrite.ok'),
        cancelText: t('common.cancel'),
      });
    } catch (e: unknown) {
      feedback.notify.error(e instanceof Error ? e : t('wiki.notify.uploadCancelled'));
      return false;
    }
  };

  /**
   * Upload only writes raw documents and does not trigger knowledge extraction automatically; on success, give a clear next step immediately,
   * so users know they still need to click "Start extraction".
   */
  const offerIngestAfterUpload = async (wikiId: string, uploadedCount: number) => {
    const shouldIngest = await feedback.confirm({
      message: t('wiki.detail.uploaded', { count: uploadedCount }),
      description: t('wiki.detail.uploaded.desc'),
      okText: t('wiki.detail.uploaded.ok'),
      cancelText: t('wiki.detail.uploaded.cancel'),
    });
    if (activeTeamId !== prevTeamIdRef.current) return;
    if (shouldIngest) {
      void handleIngest(wikiId);
    } else {
      feedback.notify.info(t('wiki.detail.uploaded.later'));
    }
  };

  const handleUploadMdBatch = async () => {
    if (!activeTeamId || !selectedWikiId) return;
    if (lock.current || runningWikiIds.has(selectedWikiId)) return;
    const valid = mdDocs.filter((d) => d.filename.trim() && d.content.trim());
    if (valid.length === 0) return;
    if (uploadInFlightRef.current) return;
    uploadInFlightRef.current = true;
    setSubmitting(true);
    if (!(await confirmOverwrite(valid.map((doc) => doc.filename.trim())))) {
      uploadInFlightRef.current = false;
      setSubmitting(false);
      return;
    }
    const failures: Array<{ filename: string; error: string }> = [];
    for (const doc of valid) {
      const filename = doc.filename.trim();
      try {
        await knowledgeApi.wiki.upload({ teamId: activeTeamId, wikiId: selectedWikiId, filename, content: doc.content });
      } catch (e: unknown) {
        failures.push({ filename, error: e instanceof Error ? e.message : String(e) });
      }
    }
    uploadInFlightRef.current = false;
    setSubmitting(false);
    if (failures.length === 0) {
      feedback.notify.success(t('wiki.detail.upload.success', { count: valid.length }));
      setMdDocs([{ filename: '', content: '' }]);
      setShowAddDoc(false);
      fetchDetail(selectedWikiId);
      setRawRefreshKey((k) => k + 1);
      await offerIngestAfterUpload(selectedWikiId, valid.length);
    } else {
      const okCount = valid.length - failures.length;
      // List the reason for each failed file, showing at most 3, the rest collapsed
      const shown = failures
        .slice(0, 3)
        .map((f) => `${f.filename}: ${f.error}`)
        .join('\n');
      const more = failures.length > 3 ? t('wiki.detail.upload.more', { count: failures.length - 3 }) : '';
      feedback.notify.error(t('wiki.detail.upload.partialFail', { ok: okCount, fail: failures.length, detail: `${shown}${more}` }));
      fetchDetail(selectedWikiId);
      setRawRefreshKey((k) => k + 1);
      if (okCount > 0) await offerIngestAfterUpload(selectedWikiId, okCount);
    }
  };

  // Batch file upload: supports multi-select + drag-and-drop, concurrent uploads
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [uploadProgress, setUploadProgress] = useState<
    Record<string, 'pending' | 'done' | 'error'>
  >({});

  const handleBatchUpload = async () => {
    if (!activeTeamId || !selectedWikiId || pendingFiles.length === 0 || lock.current || runningWikiIds.has(selectedWikiId)) return;
    if (uploadInFlightRef.current) return;
    uploadInFlightRef.current = true;
    setSubmitting(true);
    if (new Set(pendingFiles.map(file => wikiFilename(file).toLowerCase())).size !== pendingFiles.length) {
      feedback.notify.error('Remove duplicate document names before uploading.');
      uploadInFlightRef.current = false;
      setSubmitting(false);
      return;
    }
    if (!(await confirmOverwrite(pendingFiles.map(wikiFilename)))) {
      uploadInFlightRef.current = false;
      setSubmitting(false);
      return;
    }
    setUploadProgress(Object.fromEntries(pendingFiles.map((f) => [f.name, 'pending'])));
    // Parse one document at a time to bound memory usage.
    const results: PromiseSettledResult<void>[] = [];
    for (const f of pendingFiles) {
      try {
        const content = await wikiText(f);
        await knowledgeApi.wiki.upload({ teamId: activeTeamId, wikiId: selectedWikiId, filename: wikiFilename(f), content });
        setUploadProgress((prev) => ({ ...prev, [f.name]: 'done' }));
        results.push({ status: 'fulfilled', value: undefined });
      } catch (reason) { results.push({ status: 'rejected', reason }); }
    }
    uploadInFlightRef.current = false;
    setSubmitting(false);
    const failed = results.filter((r) => r.status === 'rejected').length;
    const succeeded = results.length - failed;
    if (failed === 0) {
      feedback.notify.success(t('wiki.detail.upload.successFiles', { count: succeeded }));
      setPendingFiles([]);
      setUploadProgress({});
      setShowAddDoc(false);
      fetchDetail(selectedWikiId);
      setRawRefreshKey((k) => k + 1);
      // The file upload entry previously missed this step, so users didn't know they still had to extract manually after uploading.
      await offerIngestAfterUpload(selectedWikiId, succeeded);
    } else {
      results.forEach((r, i) => {
        if (r.status === 'rejected')
          setUploadProgress((prev) => ({ ...prev, [pendingFiles[i].name]: 'error' }));
      });
      feedback.notify.error(t('wiki.detail.upload.fail', { ok: succeeded, fail: failed }));
      fetchDetail(selectedWikiId);
      setRawRefreshKey((k) => k + 1);
      if (succeeded > 0) await offerIngestAfterUpload(selectedWikiId, succeeded);
    }
  };

  // --- Computed ---
  const typeCounts = useMemo(
    () =>
      pages.reduce<Record<string, number>>((a, p) => {
        a[p.type] = (a[p.type] || 0) + 1;
        return a;
      }, {}),
    [pages],
  );
  const types = useMemo(() => Object.keys(typeCounts).sort(), [typeCounts]);
  const filteredPages = useMemo(
    () => (pageTypeFilter === 'all' ? pages : pages.filter((p) => p.type === pageTypeFilter)),
    [pages, pageTypeFilter],
  );
  const edgeCount = graphData?.edges?.length || 0;

  const { displayContent, metadata } = useMemo(() => {
    const text = readContent;
    // Case 1: standard --- fenced frontmatter
    const fenced = text.match(/^---\n([\s\S]*?)\n---\n*/);
    if (fenced) {
      const body = text.slice(fenced[0].length);
      const meta: Record<string, string> = {};
      fenced[1].split('\n').forEach((l) => {
        const [k, ...v] = l.split(':');
        if (k?.trim() && v.length) meta[k.trim()] = v.join(':').trim();
      });
      return { displayContent: body, metadata: Object.keys(meta).length > 0 ? meta : null };
    }
    // Case 2: unfenced frontmatter (type: xxx\ntitle: xxx\n... at the start)
    const lines = text.split('\n');
    const fmLines: string[] = [];
    let i = 0;
    // skip leading blank lines
    while (i < lines.length && !lines[i].trim()) i++;
    // collect key: value lines (must have key at start, no leading whitespace, colon present)
    while (i < lines.length) {
      const line = lines[i];
      if (/^[a-zA-Z_][\w-]*\s*:/.test(line)) {
        fmLines.push(line);
        i++;
      } else {
        break;
      }
    }
    if (fmLines.length >= 2) {
      const meta: Record<string, string> = {};
      fmLines.forEach((l) => {
        const [k, ...v] = l.split(':');
        if (k?.trim() && v.length) meta[k.trim()] = v.join(':').trim();
      });
      // skip blank lines after frontmatter
      while (i < lines.length && !lines[i].trim()) i++;
      return {
        displayContent: lines.slice(i).join('\n'),
        metadata: Object.keys(meta).length > 0 ? meta : null,
      };
    }
    return { displayContent: text, metadata: null };
  }, [readContent]);

  return {
    // context
    activeTeam,
    activeTeamId,
    currentUser,
    teamAgents,
    // list view
    sources,
    loading,
    scopeTab,
    setScopeTab,
    keyword,
    setKeyword,
    statusFilter,
    setStatusFilter,
    viewMode,
    setViewMode,
    subView,
    setSubView,
    selectedWikiId,
    setSelectedWikiId,
    // create
    showCreate,
    setShowCreate,
    newName,
    setNewName,
    submitting,
    setSubmitting,
    // allocate
    allocateTarget,
    setAllocateTarget,
    fixedBoundIds,
    agentFilter,
    setAgentFilter,
    // detail
    activeTab,
    setActiveTab,
    pages,
    setPages,
    graphData,
    setGraphData,
    graphLoading,
    setGraphLoading,
    paused,
    resumeChecks: () => setPaused(false),
    selectedPage,
    setSelectedPage,
    readContent,
    setReadContent,
    readLoading,
    setReadLoading,
    pageTypeFilter,
    setPageTypeFilter,
    searchQuery,
    setSearchQuery,
    searchResults,
    setSearchResults,
    searching,
    setSearching,
    // add doc
    showAddDoc,
    setShowAddDoc,
    addDocTab,
    setAddDocTab,
    mdDocs,
    setMdDocs,
    pendingFiles,
    setPendingFiles,
    uploadProgress,
    setUploadProgress,
    rawRefreshKey,
    setRawRefreshKey,
    fileInputRef,
    // fetch & handlers
    fetchSources,
    fetchFixedBindings,
    fetchDetail,
    handleUnbindWiki,
    handleCreate,
    handleIngest,
    handleDelete,
    openDetail,
    handleReadPage,
    handleDeletePage,
    handleDeleteRaw,
    handleSearch,
    handleUploadMdBatch,
    handleBatchUpload,
    // computed
    scopeSources,
    stats,
    filteredSources,
    typeCounts,
    types,
    filteredPages,
    edgeCount,
    runningWikiIds,
    displayIngestState,
    ingestBusy,
    displayContent,
    metadata,
  };
}

export type WikiSourcesStore = ReturnType<typeof useWikiSources>;
