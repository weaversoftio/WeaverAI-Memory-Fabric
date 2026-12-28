import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../server.js";
import { DEFAULT_CONFIG } from "../config.js";
import { validateIntegrationConfig } from "../integration-config.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("protects probes, hides credentials and keeps optional failures out of readiness", async () => {
  vi.stubEnv("WAMF_DIAGNOSTICS_KEY", "probe-key");
  vi.stubEnv("WAMF_REQUIRE_SHARED_SESSIONS", "false");
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.upstream.apiKey = "private-value";
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async url => {
    if (String(url).includes("8424")) throw Error("private-value");
    return Response.json({ status: "ok" });
  });
  const app = createApp(cfg);
  expect((await app.request("/internal/diagnostics")).status).toBe(401);
  expect(spy).not.toHaveBeenCalled();
  const res = await app.request("/internal/diagnostics", { headers: { authorization: "Bearer probe-key" } });
  expect(res.status).toBe(200);
  const report = await res.json() as { checks: Array<{ name: string; state: string }> };
  expect(JSON.stringify(report)).not.toContain("private-value");
  expect(report.checks.find(c => c.name === "Knowledge Hub")?.state).toBe("failed");
  expect(spy).toHaveBeenCalledTimes(2);
  expect((await app.request("/health/ready")).status).toBe(200);
  vi.stubEnv("WAMF_REQUIRE_SHARED_SESSIONS", "true");
  expect(() => validateIntegrationConfig(cfg, false)).toThrow("Shared sessions");
  expect((await app.request("/health/ready")).status).toBe(503);
  expect((await app.request("/health/live")).status).toBe(200);
});
