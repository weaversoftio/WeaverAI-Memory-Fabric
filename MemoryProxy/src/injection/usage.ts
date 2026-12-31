type Session = Record<string, unknown>;
export function cacheSession(s: Session): string {
  if (typeof s.session_id !== "string" || !s.session_id) return "";
  return s.bindingRevision ? s.session_id + "." + s.bindingRevision : s.session_id;
}

const recent = new Map<string, string>();
function key(s: Session) {
  return JSON.stringify([s.space_id, s.user_id, s.team_id, s.agent_id, s.task_id, cacheSession(s)]);
}

export function recordUsage(s: Session, sizes: Map<string, number>, details: string[] = []) {
  if (!cacheSession(s)) return;
  const total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  const lines = [...sizes].map(([hook, size]) => hook + " — " + size + " UTF-16 units (~" + Math.ceil(size/4) + " tokens)");
  recent.delete(key(s));
  recent.set(key(s), [
    "Last recorded context assembly (" + new Date().toISOString() + ")",
    ...lines, ...details, "Measured content total " + total + " UTF-16 units (~" + Math.ceil(total / 4) +
    " tokens at 4 units/token, rough estimate only). Excludes conversation, other prompt sections and protocol overhead.",
  ].join("\n"));
  if (recent.size > 1000) recent.delete(recent.keys().next().value!);
}

export function usage(s: Session) {
  return recent.get(key(s)) ?? "No injection sample for this binding on this proxy yet.";
}
