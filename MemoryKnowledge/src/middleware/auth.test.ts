import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createServiceAuthMiddleware } from "./auth.js";

describe("Knowledge service access", () => {
  it.each(["/tools/list", "/tools/call", "/wiki/raw/read", "/wiki/page/read", "/code-graph/get", "/internal/llm-binding/status"])
  ("authenticates %s including when misconfigured", async path => {
    for (const [key, header, status] of [
      ["key", "Bearer scoped", path.startsWith("/tools/") ? 200 : 401],
      ["", "", 503], ["key", "", 401], ["key", "Bearer incorrect", 401], ["key", "Bearer key", 200],
    ] as const) {
      const api = new Hono();
      api.use("*", createServiceAuthMiddleware({ serviceKey: key, toolsKey: "scoped" }, "/v3"));
      api.post(path, c => c.json({ ok: true }));
      const app = new Hono().route("/v3", api);
      const res = await app.request("/v3" + path, {
        method: "POST", headers: { authorization: header, "x-wamf-service-id": "fixture" },
      });
      expect(res.status).toBe(status);
    }
  });
});
