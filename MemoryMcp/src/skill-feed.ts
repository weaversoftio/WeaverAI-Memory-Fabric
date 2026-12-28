/**
 * Feeds Cursor conversations to skill extraction, the way Memory Proxy does for agents whose
 * model traffic it carries (see MemoryProxy/src/skill/handler-glue.ts).
 *
 * Cursor can't be routed through the proxy, so its hooks build each round here instead: the
 * prompt (beforeSubmitPrompt), every tool call with its result (postToolUse /
 * postToolUseFailure) and the replies (afterAgentResponse). When the agent loop ends (stop) the
 * round goes to the panel's skill/conversation/add, which buffers rounds per session and
 * archives them into skill extraction once enough tool calls or text have built up.
 *
 * A round only starts in a project whose saving is on and a chat that isn't paused, so tool
 * hooks need no extra checks. Rounds live in this process's memory until they're sent, so all
 * of one chat's hooks must reach the same replica.
 */
import type { HubClient } from "./hub.js";
import type { Target } from "./identity.js";
import { redactSecrets } from "./hooks.js";

export interface SkillMessage {
  role: "user" | "assistant" | "tool_call" | "tool_result";
  content: string;
  tool_name?: string;
  tool_call_id?: string;
}

interface Round {
  at: number;
  messages: SkillMessage[];
  toolCalls: number;
}

/** Tool inputs and outputs can be whole files; the skill extractor needs the gist, not all of it. */
const MAX_TOOL_TEXT = 2000;
const MAX_TEXT = 8000;
/** Core accepts up to 500 messages per call; past this, later tool calls in the round are dropped. */
const MAX_ROUND_MESSAGES = 200;
/** A round that never got its stop hook (Cursor closed mid-turn) is forgotten after this. */
const ROUND_TTL_MS = 60 * 60 * 1000;
const MAX_ROUNDS = 5000;
const ID_MAX = 128;

const rounds = new Map<string, Round>();

function roundKey(hub: HubClient, session: string): string {
  return `${hub.serviceId}\u0000${hub.userKey}\u0000${session}`;
}

function evictStale(now: number): void {
  for (const [k, r] of rounds) if (now - r.at > ROUND_TTL_MS) rounds.delete(k);
  while (rounds.size >= MAX_ROUNDS) {
    const oldest = rounds.keys().next().value;
    if (oldest === undefined) break;
    rounds.delete(oldest);
  }
}

function clip(text: string, max: number): string {
  const clean = redactSecrets(text.trim());
  return clean.length > max ? `${clean.slice(0, max)}…[truncated ${clean.length - max} chars]` : clean;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

/** Starts a new round with the user's prompt. Returns the previous unsent round, if any. */
export function startRound(hub: HubClient, session: string, prompt: string | undefined): SkillMessage[] {
  const key = roundKey(hub, session);
  const leftover = takeRound(hub, session);
  const now = Date.now();
  evictStale(now);
  const text = clip(prompt ?? "", MAX_TEXT);
  rounds.set(key, { at: now, messages: text ? [{ role: "user", content: text }] : [], toolCalls: 0 });
  return leftover;
}

/** Adds one tool call and its result (or failure) to the open round; ignored when there is none. */
export function addToolUse(
  hub: HubClient,
  session: string,
  tool: { name?: string; input?: unknown; output?: unknown; id?: string },
): void {
  const round = rounds.get(roundKey(hub, session));
  if (!round || round.messages.length + 2 > MAX_ROUND_MESSAGES) return;
  round.toolCalls += 1;
  const id = (tool.id?.trim() || `cursor-tool-${round.toolCalls}`).slice(0, ID_MAX);
  const name = (tool.name?.trim() || "tool").slice(0, ID_MAX);
  round.messages.push(
    { role: "tool_call", content: clip(stringify(tool.input), MAX_TOOL_TEXT), tool_name: name, tool_call_id: id },
    { role: "tool_result", content: clip(stringify(tool.output), MAX_TOOL_TEXT), tool_name: name, tool_call_id: id },
  );
  round.at = Date.now();
}

/** Adds an assistant message to the open round; ignored when there is none. */
export function addReply(hub: HubClient, session: string, text: string | undefined): void {
  const round = rounds.get(roundKey(hub, session));
  const clean = clip(text ?? "", MAX_TEXT);
  if (!round || !clean || round.messages.length >= MAX_ROUND_MESSAGES) return;
  round.messages.push({ role: "assistant", content: clean });
  round.at = Date.now();
}

/** Removes and returns the open round's messages. */
export function takeRound(hub: HubClient, session: string): SkillMessage[] {
  const key = roundKey(hub, session);
  const round = rounds.get(key);
  rounds.delete(key);
  return round?.messages ?? [];
}

/** Drops the open round without sending it (#nomemory). */
export function dropRound(hub: HubClient, session: string): void {
  rounds.delete(roundKey(hub, session));
}

/** Sends one finished round to skill extraction. A prompt with no reply or tool use carries nothing. */
export async function sendRound(hub: HubClient, t: Target, session: string, messages: SkillMessage[]) {
  if (!messages.some((m) => m.role !== "user")) return;
  return hub.post<{ status: string; archived?: { task_id: string } }>("skill/conversation/add", {
    session_id: session,
    user_id: t.userId,
    team_id: t.teamId,
    agent_id: t.agentId,
    messages,
  });
}

/** Test hook. */
export function clearRounds(): void {
  rounds.clear();
}
