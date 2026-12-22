import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { resolvePresetIdentity, type PresetIdentity } from "./preset.js";

type Binding = PresetIdentity & { locked: boolean };
const queues = new Map<string, Promise<unknown>>();

function location(space?: string, user?: string | null) {
  const dir = process.env.WAMF_DEFAULTS_DIR;
  if (!dir || !isAbsolute(dir) || !space || !user || user === "anonymous") return;
  const id = createHash("sha256").update(JSON.stringify([space, user])).digest("hex");
  return { dir, file: join(dir, id + ".json") };
}

async function read(file: string): Promise<Binding | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

export async function defaultFor(space: string | undefined, user: string | null,
  teams: Parameters<typeof resolvePresetIdentity>[0]): Promise<PresetIdentity | undefined> {
  const target = location(space, user);
  if (!target) return;
  try {
    const saved = await read(target.file);
    if (!saved) return;
    const valid = resolvePresetIdentity(teams, saved);
    if (valid.canRegister && (!saved.taskId || valid.taskId)) {
      return { teamId: valid.teamId, agentId: valid.agentId, taskId: valid.taskId };
    }
  } catch { /* Fall back to the existing picker. */ }
}

export async function updateDefault(space: string, user: string, session: Record<string, unknown>, action: string) {
  const target = location(space, user);
  if (!target) throw new Error("Default bindings are unavailable.");
  const { file, dir } = target;
  if (session.user_id !== user || (session.space_id && session.space_id !== space)) throw new Error("Invalid session.");
  const work = (queues.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const current = await read(file);
    if (current?.locked && action !== "unlock") return "Default locked. Run mem:default-unlock first.";
    if (action === "clear") {
      if (current) await unlink(file);
      return "Default cleared.";
    }
    let next: Binding;
    if (action === "save") {
      if (typeof session.team_id !== "string" || !session.team_id ||
          typeof session.agent_id !== "string" || !session.agent_id) throw new Error("Missing binding.");
      next = { teamId: session.team_id, agentId: session.agent_id, locked: false,
        taskId: typeof session.task_id === "string" ? session.task_id : undefined };
    } else {
      if (!current) return "Save a default first.";
      if (action !== "lock" && action !== "unlock") throw new Error("Invalid command.");
      next = { ...current, locked: action === "lock" };
    }
    const temp = file + "." + randomUUID();
    await writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
    try { await rename(temp, file); } finally { await unlink(temp).catch(() => {}); }
    return next.locked ? "Default locked." : "Default saved and unlocked.";
  });
  queues.set(file, work);
  try { return await work; } finally { if (queues.get(file) === work) queues.delete(file); }
}
