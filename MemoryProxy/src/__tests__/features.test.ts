import { expect, it, vi, afterEach } from "vitest";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultFor, updateDefault } from "../session/default-binding.js";
import { turnSkillQuery } from "../injection/injectors/skill-injector.js";
import { tracedFetch } from "../session/model-trace.js";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("locks preferences and validates current access before reuse", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wamf-test-"));
  try {
    vi.stubEnv("WAMF_DEFAULTS_DIR", dir);
    const session = { team_id: "team", agent_id: "agent", task_id: "task", user_id: "user", user_key: "private" };
    const team = { team_id: "team", team_name: "Team", agents: [{agent_id: "agent", agent_name: "Agent"}],
      tasks: [{task_id: "task", task_name: "Task"}] };
    await updateDefault("space", "user", session, "save");
    await updateDefault("space", "user", session, "lock");
    await updateDefault("space", "user", session, "clear");
    expect(await defaultFor("space", "user", [team])).toEqual({teamId:"team", agentId:"agent", taskId:"task"});
    expect(await defaultFor("space", "user", [{...team, tasks: []}])).toBeUndefined();
    expect(await defaultFor("space", "other", [team])).toBeUndefined();
    expect(await defaultFor("other", "user", [team])).toBeUndefined();
    expect(await readFile(join(dir, (await readdir(dir))[0]), "utf8")).not.toContain("private");
    await updateDefault("space", "user", session, "unlock");
    await updateDefault("space", "user", session, "clear");
    expect(await defaultFor("space", "user", [team])).toBeUndefined();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("selects from the latest user text without tool results", () => {
  expect(turnSkillQuery([{role:"user",blocks:[{type:"text",content:"ignored"}]},
    {role:"user",blocks:[{type:"tool_result",content:"secret"},{type:"text",content:"Deploy deploy Docker"}]}]))
    .toBe("deploy docker");
});

it("forwards the original stream and never records plaintext credentials or content", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wamf-trace-"));
  try {
    vi.stubEnv("WAMF_TRACE_DIR", dir);
    vi.stubEnv("WAMF_TRACE_BODY_KEY", "ab".repeat(32));
    vi.stubGlobal("fetch", async () => new Response("private answer"));
    const response = await tracedFetch("openai", "space", "session-secret", "https://example.invalid",
      {headers: { Authorization: "private token" }, body: "private request"});
    expect(await response.text()).toBe("private answer");
    await vi.waitFor(async () => {
      const event = await readFile(join(dir, (await readdir(dir))[0]), "utf8");
      expect(JSON.parse(event).body.data).toBeTruthy();
      expect(event).not.toMatch(/private|session-secret/);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
