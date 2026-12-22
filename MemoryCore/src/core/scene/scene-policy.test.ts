import { expect, it } from "vitest";
import { conversationTime, resolveEventTime } from "../record/event-time.js";
import { checkSceneSize, processSceneBatches, SCENE_BYTES } from "./scene-policy.js";

it("uses the latest valid conversation time and falls back for legacy data", () => {
  expect(conversationTime(["2026-01-02T01:00:00+03:00", "2026-01-01T23:00:00Z"], "old"))
    .toBe("2026-01-01T23:00:00.000Z");
  expect(conversationTime(["invalid"], "old")).toBe("old");
});

it("counts UTF-8 bytes and permits oversized scenes only to shrink", () => {
  const full = "\u00e9".repeat(SCENE_BYTES / 2);
  expect(() => checkSceneSize(full)).not.toThrow();
  expect(() => checkSceneSize(full + "a")).toThrow();
  expect(() => checkSceneSize(full + "a", SCENE_BYTES + 1)).toThrow();
  expect(() => checkSceneSize(full + "a", SCENE_BYTES + 2)).not.toThrow();
});

const rows = ["03", "01", "02", "01"].map(updatedAt => ({ updatedAt, content: "text" }));

it("resumes after interruption without skipping tied timestamps", async () => {
  let cursor = "";
  const limits = { l2MaxRecordsPerRun: 1 };
  await expect(processSceneBatches(rows, limits, async batch => {
    if (batch[0].updatedAt === "02") throw new Error("interrupted");
    expect(batch).toHaveLength(2);
    return true;
  }, async value => { cursor = value; })).rejects.toThrow("interrupted");
  expect(cursor).toBe("01");
  const seen: string[] = [];
  const result = await processSceneBatches(rows.filter(r => r.updatedAt > cursor), limits, async batch => {
    seen.push(...batch.map(r => r.updatedAt));
    return true;
  });
  expect(seen).toEqual(["02", "03"]);
  expect(result.latestCursor).toBe("03");
});

it("does not checkpoint a failed batch even when a single record exceeds the character budget", async () => {
  const saved: string[] = [];
  await expect(processSceneBatches(rows, { l2MaxCharsPerRun: 2 },
    async batch => batch[0].updatedAt !== "02", async value => { saved.push(value); }
  )).rejects.toThrow("incomplete");
  expect(saved).toEqual(["01"]);
});

it("resolves dates from known messages before using the scene or batch fallback", () => {
  const times = new Map([["a", 1000], ["b", 2000], ["c", 3000]]);
  expect(resolveEventTime(["a"], ["b"], times)).toBe(new Date(1000).toISOString());
  expect(resolveEventTime(["unknown"], ["b"], times)).toBe(new Date(2000).toISOString());
  expect(resolveEventTime([], [], times)).toBe(new Date(3000).toISOString());
  expect(resolveEventTime([], [], new Map())).toBeUndefined();
});
