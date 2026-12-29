import { it, expect, vi } from "vitest";
import { createL1Runner } from "./pipeline-factory.js";
import { extractL1Memories } from "../core/record/l1-extractor.js";

vi.mock("../core/record/l1-extractor.js", () => ({
  extractL1Memories: vi.fn(async () => ({ extractedCount: 1, storedCount: 1, lastSceneName: "private" })),
}));
vi.mock("./checkpoint.js", () => ({
  CheckpointManager: class {
    read() { return {}; }
    getRunnerState() { return { last_l1_cursor: 0, last_scene_name: "legacy unscoped" }; }
    markL1ExtractionComplete() {}
  },
}));
it("separates tasks, teams and taskless records even with identical timestamps", async () => {
  const rows = [["T","A"],["T","B"],["T","A"],["X","A"],["T",undefined],["T","A","other"],["T","A","U","other"]];
  const run = createL1Runner({
    pluginDataDir: ".", openclawConfig: {}, cfg: { extraction: {}, embedding: {} }, logger: console,
    vectorStore: {
      isDegraded: () => false,
      queryL0GroupedBySessionId: () => rows.map(([teamId,taskId,userId = "U",agentId = "G"], i) => ({
        teamId, taskId, sessionId: "S", userId, agentId,
        messages: [{ id: String(i), role: "user", content: String(i), timestamp: 1, recordedAtMs: 1 }],
      })),
    },
  } as unknown as Parameters<typeof createL1Runner>[0]);
  await run({sessionKey:"S"});
  const calls = vi.mocked(extractL1Memories).mock.calls.map(([x]) => x);
  expect(calls.map(x => [x.teamId,x.taskId,x.messages.map(m => m.id)])).toEqual([
    ["T","A",["0","2"]],["T","B",["1"]],["X","A",["3"]],["T",undefined,["4"]],
    ["T","A",["5"]],["T","A",["6"]],
  ]);
  for (const x of calls) expect(x.options?.previousSceneName).toBeUndefined();
});
