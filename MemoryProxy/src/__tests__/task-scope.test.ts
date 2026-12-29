import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../config.js";
import { getSessionStore, __resetSessionStoreForTests } from "../session/store.js";
import { createTaskFromSession, updateTaskFromSession, confirmPendingTaskAction, cancelPendingTaskAction } from "../routes/session-task.js";
import { createMemoryBridgeHandler } from "../memory/memory-bridge.js";
import { BRIDGE_SIG_HEADER, initBridgeSecret, signBridgeSession } from "../bridge-signature.js";
import { withL0Retry } from "../wamf/pending-writes.js";
import { Hono } from "hono";

const task = { team_id: "T", task_id: "A", title: "Alpha", description: "old", creator_user_id: "U" };
const meta = {
  getTask: vi.fn(async () => task),
  createTask: vi.fn(async () => ({ ...task, task_id: "B", title: "Beta", description: "new" })),
  updateTask: vi.fn(async () => ({ ...task, description: "revised" })),
};
vi.mock("../meta/client.js", () => ({ getMetadataClient: () => meta }));
vi.mock("../mem-command/task-draft-generator.js", () => ({
  generateTaskDraft: async () => ({ ok: true, title: "Beta", description: "new" }),
}));
const input = { sessionKey: "S", agentSource: "claude-code", config: DEFAULT_CONFIG, spaceId: "demo",
  recentMessages: [], model: "test", upstreamUrl: "http://local.test", apiKey: "fixture" };
const key = "claude-code:S";
async function seed(id = "A") {
  await getSessionStore().set(key, {
    status: "initialized", keyId: key, startedAt: 1, attemptCount: 1,
    sessionInfo: { user_id: "U", agent_id: "agent", team_id: "T", task_id: id, session_id: "S", space_id: "demo" },
    taskDetail: { id, name: "Alpha", description: "old" },
  });
}
afterEach(() => { __resetSessionStoreForTests(); vi.clearAllMocks(); });
describe("task transitions", () => {
  it("drops stale details even when supplied by an older client", async () => {
    await seed();
    const state = getSessionStore().get(key)!;
    await getSessionStore().set(key, { ...state, taskDetail: {id:"B", name:"Beta"} });
    expect(getSessionStore().get(key)?.taskDetail).toBeNull();
  });
  it("reuses a write ID on retry but generates a new one for a new turn", async () => {
    const ids: string[] = [];
    await withL0Retry(async id => {
      ids.push(id);
      if (ids.length === 1) throw new Error("network timeout");
    }, { baseMs: 1 });
    expect(ids[0]).toBe(ids[1]);
    expect(await withL0Retry(async id => id)).not.toBe(ids[0]);
  });
  it("replaces cached details and identity together after confirmation", async () => {
    await seed();
    expect((await createTaskFromSession(input)).pending).toBeTruthy();
    expect((await confirmPendingTaskAction(input)).success).toBe(true);
    expect(getSessionStore().get(key)).toMatchObject({ sessionInfo: {task_id: "B"},
      taskDetail: {id: "B", name: "Beta", description: "new"} });
  });
  it("keeps the old detail on cancellation and refreshes on confirmed edit", async () => {
    await seed();
    const change = { ...input, directDescription: "revised" };
    await updateTaskFromSession(change);
    await cancelPendingTaskAction(input);
    expect(getSessionStore().get(key)?.taskDetail?.description).toBe("old");
    await updateTaskFromSession(change);
    await confirmPendingTaskAction(input);
    expect(getSessionStore().get(key)?.taskDetail?.description).toBe("revised");
  });
  it("rejects a pending edit after a task change", async () => {
    await seed();
    await updateTaskFromSession({ ...input, directDescription: "revised" });
    await seed("B");
    expect((await confirmPendingTaskAction(input)).noPending).toBe(true);
    expect(meta.updateTask).not.toHaveBeenCalled();
  });
  it("rejects foreign service and task overrides before calling Core", async () => {
    await seed();
    initBridgeSecret("test-memory-bridge-secret");
    const fetcher = vi.fn(async () => Response.json({ code: 0, data: {items: []} }));
    const app = new Hono();
    app.post("/memory-bridge/*", createMemoryBridgeHandler(DEFAULT_CONFIG, {fetcher}));
    const post = (service: string, taskId?: string) => app.request("/memory-bridge/v3/atomic/search", {
      method: "POST", headers: {"content-type":"application/json","x-conversation-id":"S",
        "x-wamf-service-id":service,[BRIDGE_SIG_HEADER]:signBridgeSession("S", service)},
      body: JSON.stringify({query: "test", task_id: taskId}),
    });
    expect((await post("demo", "B")).status).toBe(403);
    expect((await post("other")).status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await post("demo")).status).toBe(200);
    expect(fetcher).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({body: expect.stringContaining('"task_id":"A"')}));
  });
});
