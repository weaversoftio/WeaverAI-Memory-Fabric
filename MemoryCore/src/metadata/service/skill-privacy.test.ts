import { expect, it } from "vitest";
import { MetadataService } from "./metadata-service.js";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";

it("protects learned skills without privatizing attached team assets or republishing private skills", async () => {
  const store = new SqliteMetadataStore(":memory:");
  store.init();
  try {
    const svc = new MetadataService(store);
    const owner = await store.createUser({ auth_provider: "local", external_id: "ext", username: "owner" });
    const team = await store.createTeam({ owner_user_id: owner.user_id, name: "team" });
    const base = { team_id: team.team_id, owner_user_id: owner.user_id };
    const a = await store.createAgent({ ...base, name: "one", visibility: "private" });
    const b = await store.createAgent({ ...base, name: "two", visibility: "team" });
    const learn = (agent_id: string, skill_id: string) =>
      svc.ensureSkillAsset({ team_id: team.team_id, agent_id, skill_id, name: skill_id });
    expect((await learn(a.agent_id, "skl-one")).visibility).toBe("private");
    await expect(svc.updateAsset("skl-one", { visibility: "team" })).rejects.toThrow("must remain private");
    expect((await learn(b.agent_id, "skl-two")).visibility).toBe("team");
    await store.addAgentFixedAsset(a.agent_id, { asset_id: "skl-two", asset_type: "skill", created_by: owner.user_id });
    await store.createAsset({ ...base, asset_id: "legacy", asset_type: "skill", name: "old", source_type: "extracted", visibility: "team" });
    svc.resolveSkillOwner = async () => a.agent_id;
    expect((await svc.getAssetById("legacy"))?.visibility).toBe("private");
    await svc.updateAgent(a.agent_id, { visibility: "team" });
    expect((await learn(a.agent_id, "skl-one")).visibility).toBe("private");
    const viewer = { userId: "other", token: "", isAdmin: false, isSystemAdmin: false, isInstanceAdmin: false };
    const bindings = await svc.listAgentFixedAssetsWithDetail({ agent_id: a.agent_id }, viewer);
    expect(bindings.items.map(item => item.asset_id)).toEqual(["skl-two"]);
    expect((await learn(a.agent_id, "skl-three")).visibility).toBe("team");
    await svc.updateAgent(a.agent_id, { visibility: "private" });
    expect((await store.getAssetById("skl-three"))?.visibility).toBe("private");
    expect((await store.getAssetById("skl-two"))?.visibility).toBe("team");
  } finally {
    store.close();
  }
});
