// The membership endpoint also updates roles. Skip existing members on every retry.
export async function addMembers(
  ids: readonly string[],
  existing: ReadonlySet<string>,
  add: (id: string) => Promise<unknown>,
) {
  const failed: string[] = [];
  const added: string[] = [];
  let skipped = 0;
  for (const id of new Set(ids)) {
    if (existing.has(id)) {
      skipped++;
      continue;
    }
    try {
      await add(id);
      added.push(id);
    } catch {
      failed.push(id);
    }
  }
  return { added, failed, skipped };
}
