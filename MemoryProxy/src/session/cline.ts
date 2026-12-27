import { createHash, randomUUID } from "node:crypto";
import { clineAdapter } from "../agent-adapters/cline.js";
import { defaultAdapter } from "../agent-adapters/default.js";

type Message = { role?: string; content?: unknown; tool_calls?: { id?: string }[] };
type Link = { id: string | null; expires: number };
const links = new Map<string, Link>();
const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

// OpenAI Compatible can omit task headers. Match a previous reply in the
// transcript, never the opening prompt alone. Keep only bounded digests.
export function clineSession(space: string, credential: string, task: string | null, messages: Message[]) {
  const scope = hash(space, credential);
  if (task?.trim()) return { id: "cline-" + hash(scope, task.trim()) };
  const first = messages.find(m => m?.role === "user");
  const prefix = hash(scope, clineAdapter.extractUserText(first?.content));
  const key = (text: unknown, toolId?: string) =>
    hash(prefix, toolId ? ["tool", toolId] : ["text", defaultAdapter.extractUserText(text)?.trim()]);
  let prior: string | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    const link = links.get(key(m.content, m.tool_calls?.[0]?.id));
    if (link && link.expires > Date.now() && link.id) {
      prior = link.id;
      break;
    }
  }
  const id = prior ?? "cline-" + randomUUID();
  return {
    id,
    remember(text: unknown, toolId?: string) {
      if (!toolId && !defaultAdapter.extractUserText(text)?.trim()) return;
      const digest = key(text, toolId);
      const old = links.get(digest);
      const ambiguous = old && old.expires > Date.now() && old.id !== id;
      links.delete(digest);
      if (links.size >= 10000) links.delete(links.keys().next().value!);
      links.set(digest, { id: ambiguous ? null : id, expires: Date.now() + 86400000 });
    },
  };
}
