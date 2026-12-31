import { expect, it } from "vitest";
import { handleGet, handleList, handleSearch, type SkillRouterDeps } from "./skill-handlers.js";

it("hides private skills from team list totals, search and direct reads", async () => {
  const auth = { apiKey: "key", serviceId: "instance" };
  const body = { team_id: "t", user_id: "owner" };
  const items = ["hidden", "visible"].map(skill_id => ({ skill_id, name: skill_id, description: skill_id }));
  const deps = {
    requestIsolation: { userId: "other" },
    getSkillCore: () => ({
      list: async () => ({ items, total: 2 }),
      search: async () => items.map(skill => ({ skill, score: 1 })),
      get: async () => items[0],
    }),
    getMetadataService: async () => ({
      getAssetById: async (id: string) => ({ owner_user_id: "owner", visibility: id === "hidden" ? "private" : "team" }),
    }),
  } as unknown as SkillRouterDeps;
  expect(await handleList({ ...body, pagination: { limit: 1 } }, auth, "r", deps))
    .toMatchObject({ data: { total: 1, items: [{ skill_id: "visible" }] } });
  expect(await handleSearch({ ...body, scope: "team", query: "example" }, auth, "r", deps))
    .toMatchObject({ data: { items: [{ skill_id: "visible" }] } });
  const get = () => handleGet({ ...body, skill_id: "hidden" }, auth, "r", deps);
  expect((await get()).code).toBe(40401);
  deps.requestIsolation = { userId: "owner" };
  expect((await get()).code).toBe(0);
});
