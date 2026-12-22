// Conversation time controls fact ordering. Only update time controls replay.
export function conversationTime(times: string[] | undefined, fallback: string): string {
  let latest = -Infinity;
  for (const value of times ?? []) {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d/.test(value)) continue;
    const timestamp = Date.parse(value);
    if (Number.isFinite(timestamp)) latest = Math.max(latest, timestamp);
  }
  return Number.isFinite(latest) ? new Date(latest).toISOString() : fallback;
}

/** Resolve only IDs from this extraction's messages. Ignore model-supplied dates. */
export function resolveEventTime(source: string[], scene: string[], times: ReadonlyMap<string, number>) {
  function latest(ids: Iterable<string>) {
    let max = 0;
    for (const id of ids) {
      const ms = times.get(id);
      if (ms !== undefined && Number.isFinite(ms) && ms > max && ms <= 8.64e15) max = ms;
    }
    return max;
  }
  const ms = latest(source) || latest(scene) || latest(times.keys());
  return ms ? new Date(ms).toISOString() : undefined;
}
