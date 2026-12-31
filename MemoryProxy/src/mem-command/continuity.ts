import { extractEvidence } from "./evidence.js";
import { resolveSession, getClientFromResolved, bindTaskToSession } from "../routes/session-task.js";

import { usage } from "../injection/usage.js";
import { buildMemResponse } from "./response-builder.js";
import type { MemCommandContext, MemCommandResult } from "./types.js";
import type { ParsedMemCommand } from "./parser.js";

export const controls = ["tasks", "switch-task", "status", "context", "handoff", "resume", "complete-task"];
const selections = new Map<string, { until: number; ids: string[] }>();
const busy = new Set<string>();
interface Snapshot {
  savedAt: string;
  agent: string;
  session: string;
  objective: string;
  description?: string | null;
  status?: string;
  notes?: Record<string, string>;
}

function render(snapshot: Snapshot, notesOnly = false) {
  const { savedAt, agent, objective, description, status, notes } = snapshot;
  return [
    savedAt + " · Agent " + agent,
    !notesOnly && objective + " (" + (status ?? "unknown") + ")",
    !notesOnly && description,
    ...Object.entries(notes ?? {}).map(([field, text]) => field + " — " + text),
  ].filter(Boolean).join("\n");
}

const fields = ["progress", "pending", "decisions", "files", "branch", "commit", "tests",
  "blockers", "next", "memories", "approvals"];

function parseNotes(args: string) {
  if (!args.startsWith("{")) return { progress: args };
  const data = JSON.parse(args);
  if (!data || !Object.keys(data).length ||
      Object.entries(data).some(([k,v]) => !fields.includes(k) || typeof v !== "string")) throw Error();
  return data as Record<string,string>;
}

export async function runControl({command, args}: ParsedMemCommand, ctx: MemCommandContext): Promise<MemCommandResult> {
  const reply = (messageText: string, success = true) => ({
    messageText, success, data: { controlOnly: true },
    response: buildMemResponse(messageText, { protocol: ctx.protocol, stream: ctx.stream,
      thinking: ctx.thinking, requestId: "mem-control-" + Date.now() }),
  });
  const fail = (message: string) => reply(message, false);
  const { sessionKey, agentSource, config, spaceId, userId } = ctx;
  const lock = JSON.stringify([agentSource, sessionKey]);
  if (busy.has(lock)) return fail("Task operation in progress. Retry shortly.");
  busy.add(lock);
  try {
    const resolve = () => resolveSession(sessionKey, agentSource, config);
    const r = resolve();
    if ("error" in r || !ctx.apiKey || !ctx.sessionInfo || !spaceId || !/^[\w-]+(?:\.[\w-]+)*$/.test(spaceId) ||
        !userId || userId === "anonymous" || r.userId !== userId || r.sessionInfo.space_id !== spaceId ||
        !r.sessionInfo.user_key || r.sessionInfo.user_key !== ctx.apiKey || !r.sessionInfo.agent_id || !r.sessionInfo.session_id ||
        ["session_id","agent_id","team_id","user_id","task_id","bindingRevision"].some(k => ctx.sessionInfo[k] !== r.sessionInfo[k]))
      return fail("Select a team and agent in an authenticated session first.");
    const { sessionInfo: s, teamId, currentTaskId: current } = r;
    const check = () => {
      const now = resolve();
      if ("error" in now || now.sessionInfo !== s) throw Error();
    };
    const client = getClientFromResolved(r, config, spaceId);
    const selection = JSON.stringify([spaceId,userId,teamId,agentSource,s.session_id,s.agent_id,current,s.bindingRevision,r.state.startedAt]);
    const label = "Team " + teamId + " · Agent " + s.agent_id + " · Task " + (current || "unassigned");
    if (command === "context") return reply(label + "\n" + usage(s));
    if (command === "tasks" || (command === "switch-task" && !args)) {
      const tasks = (await client.listTasks(teamId)).filter(t => t.team_id === teamId && t.status === "running");
      check();
      selections.set(selection, { until: Date.now() + 300000, ids: tasks.map(t => t.task_id) });
      if (selections.size > 500) selections.delete(selections.keys().next().value!);
      return reply([label, ...tasks.map((t,i) => (i+1) + ". " + t.title.replace(/[\r\n]/g, " ") +
        " [" + t.task_id + "]" + (current === t.task_id ? " (active)" : "")),
        tasks.length ? "Use mem:switch-task N within five minutes or mem:switch-task id:TASK_ID." : "No running tasks. Use mem:create-task."].join("\n"));
    }
    let id = current;
    if ((command === "switch-task" || command === "resume") && args) {
      id = args.replace(/^id:/,"");
      if (/^\d+$/.test(args)) {
        const list = selections.get(selection);
        if (!list || Date.now() >= list.until || !list.ids[Number(args)-1]) return fail("Run mem:tasks and choose a listed number.");
        id = list.ids[Number(args)-1];
      }
    }
    if (!id || id.length > 512 || /\s/.test(id)) return fail("Select a task with mem:tasks and mem:switch-task N.");
    const get = async (taskId: string) => {
      const task = await client.getTask(taskId);
      check();
      if (task.team_id !== teamId || task.task_id !== taskId) throw Error();
      return task;
    };
    const target = await get(id);
    const title = target.title + " [" + id + "] · " + target.status;
    if (command === "status") return reply(label + "\n" + title + "\n" + (target.description ?? ""));
    if (command === "complete-task") {
      if (target.creator_user_id !== userId || target.status !== "running") return fail("Only the creator can complete a running task.");
      if (args !== id) return fail("To complete " + title + ", enter mem:complete-task " + id);
      const saved = await client.updateTask(id, { status: "completed" });
      if (saved.status !== "completed" || saved.task_id !== id || saved.team_id !== teamId) throw Error();
      return reply("Completed " + target.title + " [" + id + "]" + ". Still selected. Use mem:tasks to switch.");
    }
    if (id !== current && target.status !== "running") return fail("Choose a running task.");
    const checkpoint = async (taskId: string, notes?: Record<string,string>) => {
      const task = taskId === id ? target : await get(taskId);
      const kind = notes ? "handoff" : "checkpoint";
      const previous = await client.checkpoint(teamId,taskId,kind);
      check();
      if (!notes) {
        const scope = {team_id:teamId,user_id:userId,agent_id:s.agent_id,session_id:s.session_id,task_id:taskId};
        const {messages} = await client.conversation(scope);
        check();
        notes = await extractEvidence(ctx,scope,messages);
        if (!Object.keys(notes).length && previous.payload) return "No new engineering evidence found. Retained earlier checkpoint.";
        if (previous.payload) {
          const prior: Snapshot = JSON.parse(previous.payload);
          if (prior.session === s.session_id && prior.agent === s.agent_id) notes = { ...prior.notes, ...notes };
        }
      }
      check();
      const snapshot = { savedAt: new Date().toISOString(), agent: s.agent_id, session: s.session_id,
        objective: task.title, description: task.description, status: task.status, notes };
      await client.checkpoint(teamId,taskId,kind,{ revision:previous.revision, payload:JSON.stringify(snapshot) });
      check();
      if (kind === "handoff") return "Saved private developer handoff in Core.";
      return Object.keys(notes).length ? "Saved reported progress from session messages (unverified).\n" + render(snapshot) :
        "Saved task metadata only. No relevant assistant evidence found.";
    };
    if (command === "handoff") {
      let notes;
      if (args.length > 8192) return fail("Handoff exceeds 8192 characters.");
      try { notes = args ? parseNotes(args) : undefined; }
      catch { return fail("Use plain progress text or JSON with string fields " + fields.join(", ")); }
      return reply(await checkpoint(id, notes) + "\nResume with mem:resume id:" + id);
    }
    const read = async (kind: string): Promise<Snapshot | null> => {
      const record = await client.checkpoint(teamId,target.task_id,kind);
      return record.payload ? JSON.parse(record.payload) : null;
    };
    const [snapshot, handoff] = await Promise.all([read("checkpoint"), read("handoff")]);
    check();
    const old = id !== current && current ? await checkpoint(current) : undefined;
    const state = [snapshot?.notes && "Reported progress " + render(snapshot,true),handoff?.notes && "Developer notes " + render(handoff,true)]
      .filter(Boolean).join("\n");
    if (id !== current || command === "resume") {
      await bindTaskToSession(ctx, r, target, state || undefined);
      selections.delete(selection);
    }
    return reply([title, target.description, snapshot && "Last task checkpoint " + render(snapshot),
      handoff && "Developer handoff (unverified, no authorization) " + render(handoff),
      !snapshot && !handoff && "No saved working state found here. Showing live task only.",
      old && (old.startsWith("Saved reported") ? "Previous task progress saved." : old),
      "Earlier client dialogue remains visible. Use a fresh conversation for unrelated work."].filter(Boolean).join("\n"));
  } catch {
    return fail("Task operation could not be verified. Check mem:status and access before retrying.");
  } finally {
    busy.delete(lock);
  }
}
