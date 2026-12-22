export const SCENE_BYTES = 256 * 1024;

export function checkSceneSize(next: string, previousBytes = 0): void {
  const bytes = Buffer.byteLength(next);
  if (bytes > SCENE_BYTES && bytes >= previousBytes) {
    throw new Error("Scene exceeds 256 KiB. Reduce its size or split the content.");
  }
}

type SceneInput = { content: string; updatedAt: string };
type Limits = { l2MaxRecordsPerRun?: number; l2MaxCharsPerRun?: number };

export async function processSceneBatches<T extends SceneInput>(
  records: T[],
  limits: Limits,
  processBatch: (batch: T[]) => Promise<boolean>,
  saveProgress?: (cursor: string) => Promise<void>,
) {
  const { l2MaxRecordsPerRun = 200, l2MaxCharsPerRun = 60_000 } = limits;
  const sorted = [...records].sort((a, b) => a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0);
  let latestCursor: string | undefined;
  for (let start = 0; start < sorted.length;) {
    let end = start;
    let chars = 0;
    // Both backends use a strict greater-than cursor. Never split equal timestamps.
    while (end < sorted.length) {
      const next = sorted[end];
      const full = end - start >= l2MaxRecordsPerRun || chars + next.content.length > l2MaxCharsPerRun;
      if (full && end > start && sorted[end - 1].updatedAt !== next.updatedAt) break;
      chars += next.content.length;
      end++;
    }
    if (!await processBatch(sorted.slice(start, end))) {
      if (start === 0 && end === sorted.length) return { skipped: true };
      throw new Error("L2 batch incomplete. Retaining the last successful cursor.");
    }
    latestCursor = sorted[end - 1].updatedAt || undefined;
    if (latestCursor && end < sorted.length) await saveProgress?.(latestCursor);
    start = end;
  }
  return { latestCursor };
}
