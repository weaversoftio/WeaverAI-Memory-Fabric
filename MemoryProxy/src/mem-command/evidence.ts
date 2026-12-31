import { classifyEvidence } from "./task-draft-generator.js";
import { resolveTaskDraftConfig } from "../routes/session-task.js";
import type { MemCommandContext } from "./types.js";

const categories = {
  tests: /\b(test(s|ed)?|vitest|pytest|passed|failed)\b/i,
  blockers: /\b(blocked|blocker|waiting for|cannot)\b/i,
  next: /\b(next|todo|remaining)\b/i,
  decisions: /\b(decided|chose|decision|agreed)\b/i,
  files: /\.[a-z]{1,5}\b/i,
  branch: /\bbranch\b/i,
  commit: /\bcommit\b/i,
  pending: /\b(pending|unfinished)\b/i,
  progress: /\b(fixed|implemented|changed|added|completed|updated|removed)\b/i,
};
const sensitive = /password|secret|credential|bearer |authorization|private key|api[_-]?key|token\s*[=:]|sk-[\w-]{12,}|-----BEGIN/i;

export async function extractEvidence(ctx: MemCommandContext, scope: Record<string,string>, rows: Record<string,string>[]) {
  const evidence = rows.filter(row => Object.entries(scope).every(([k,v]) => row[k] === v)
    && row.role === "assistant" && typeof row.content === "string" && !sensitive.test(row.content))
    .flatMap(row => row.content.split(/\r?\n/).map(line => ({ id:row.id, text:line.trim().slice(0,350) })))
    .filter(item => item.text && !item.text.includes("mem:")).slice(0,40);
  const notes: Record<string,string> = {};
  if (!evidence.length) return notes;
  const cfg = resolveTaskDraftConfig({...ctx,protocol:ctx.upstreamProtocol ?? ctx.protocol});
  let hints = "";
  if ("cfg" in cfg) {
    try { hints = await classifyEvidence(cfg.cfg, evidence.map(e => e.text)); }
    catch { /* Local extraction still works without the model. */ }
  }
  const used = new Set<string>();
  for (const [field, pattern] of Object.entries(categories)) {
    const match = hints.match(new RegExp("\\b" + field + "=(\\d+)"));
    const selected = match && evidence[Number(match[1])];
    const line = selected && pattern.test(selected.text) ? selected : evidence.find(e => pattern.test(e.text));
    if (line && !used.has(line.text)) {
      notes[field] = line.text + " [L0 " + line.id + "]";
      used.add(line.text);
    }
  }
  return notes;
}
