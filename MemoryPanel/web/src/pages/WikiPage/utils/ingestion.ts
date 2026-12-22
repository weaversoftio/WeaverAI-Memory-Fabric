import type { WikiDetail } from '../../../lib/api/knowledge-api';

export const running = (wiki: Pick<WikiDetail, 'status'>) =>
  wiki.status === 'processing' || wiki.status === 'pending';

export function sourceCounts(files: { status?: string }[]) {
  return {
    total: files.length,
    ingested: files.filter(file => file.status === 'ingested').length,
    failed: files.filter(file => file.status === 'failed').length,
  };
}

export function failureHint(reason: unknown) {
  const text = String(reason instanceof Error ? reason.message : reason);
  if (/WIKI_EMPTY_NO_SOURCES|no source files/i.test(text)) return 'Add a document and wait for upload to finish before starting extraction.';
  if (/api[ _-]?key|401|unauthorized/i.test(text)) return 'Authentication failed. Check your session and the configured model credentials before retrying.';
  if (/403|forbidden/i.test(text)) return 'Access denied. Check your permissions for this Wiki.';
  if (/429|quota|rate limit/i.test(text)) return 'The model provider returned a usage limit. Check the quota or try again later.';
  if (/timeout|timed out/i.test(text)) return 'The request timed out. Check the current status before retrying.';
  if (/context length|too large|token limit/i.test(text)) return 'The document exceeds the model limit. Split it into smaller files and retry.';
  return 'Could not finish extraction. Check the source documents and model service, then try again.';
}

type Api = {
  get(id: string): Promise<Pick<WikiDetail, 'status'>>;
  rawList(id: string): Promise<{ files: { size: number }[] }>;
  ingest(id: string): Promise<void>;
};

export async function startIngestion(api: Api, id: string, current: () => boolean) {
  const state = await api.get(id);
  if (!current() || running(state)) return;
  const { files } = await api.rawList(id);
  if (!current()) return;
  if (!files.some(f => f.size > 0)) throw new Error('WIKI_EMPTY_NO_SOURCES');
  try {
    await api.ingest(id);
  } catch (error) {
    // A second tab or a lost response may leave the original job running.
    if (!current() || !running(await api.get(id))) throw error;
  }
}

export function elapsed(start: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
