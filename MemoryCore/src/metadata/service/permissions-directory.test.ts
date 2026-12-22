import { describe, expect, it, vi } from "vitest";
import { MetadataService } from "./metadata-service.js";
import type { IMetadataStore } from "../store/interface.js";

const admin = { userId: "me", token: "", isSystemAdmin: false, isAdmin: false, isInstanceAdmin: true };
const ordinary = { ...admin, isInstanceAdmin: false };
const page = { limit: 100, offset: 0 };

function fixture() {
  const items = ["system_admin", "admin", "normal"].map((user_type, i) => ({
    user_id: ["root", "me", "other"][i], username: "account" + i, user_type, created_at: "2026-01-01", password: "private",
  }));
  const getUserById = (id: string) => items.find(u => u.user_id === id);
  const setUserType = vi.fn((id: string, user_type: string) => ({ ...getUserById(id), user_type }));
  const service = new MetadataService({
    getUserById, setUserType, listUsers: () => ({ items, total: items.length }),
  } as unknown as IMetadataStore);
  return { service, setUserType };
}

describe("Instance permissions", () => {
  it("includes the protected account only in the explicit admin directory", async () => {
    const { service } = fixture();
    const input = { include_bootstrap: true };
    await expect(service.listUsersForCaller(input, ordinary, page)).rejects.toThrow();
    expect((await service.listUsersForCaller({}, admin, page)).items).toHaveLength(2);
    const result = await service.listUsersForCaller(input, admin, page);
    expect(result.items.map(u => u.user_type)).toEqual(["system_admin", "admin", "normal"]);
    for (const user of result.items) expect(user).not.toHaveProperty("password");
  });
  it("rejects unauthorized, self and bootstrap changes", async () => {
    const { service, setUserType } = fixture();
    await expect(service.setUserTypeForCaller("other", "admin", ordinary)).rejects.toThrow();
    for (const id of ["root", "me"]) await expect(service.setUserTypeForCaller(id, "normal", admin)).rejects.toThrow();
    expect(setUserType).not.toHaveBeenCalled();
  });
  it("allows grants and revocation for other accounts", async () => {
    const { service } = fixture();
    for (const role of ["admin", "normal"] as const) {
      expect((await service.setUserTypeForCaller("other", role, admin)).user_type).toBe(role);
    }
  });
});
