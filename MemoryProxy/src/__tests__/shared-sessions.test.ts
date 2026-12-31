import { expect, it, vi } from "vitest";
import Redis from "ioredis";
import { randomUUID } from "node:crypto";
import { RedisBindingRepo } from "../db/binding-repo.js";
import { RedisSessionRepo } from "../db/redis-session-repo.js";
import { RedisHookCacheRepo } from "../db/redis-hook-cache-repo.js";
import { DEFAULT_CONFIG } from "../config.js";
import { createApp } from "../server.js";
import { getSessionStore } from "../session/store.js";
import { BRIDGE_SIG_HEADER, signBridgeSession } from "../bridge-signature.js";

it.skipIf(!process.env.WAMF_TEST_REDIS_PORT)("shares state, agent hooks and signed bindings across clients", async () => {
  const port = Number(process.env.WAMF_TEST_REDIS_PORT);
  const first = new Redis({ port, host: "127.0.0.1", password: process.env.WAMF_TEST_REDIS_PASSWORD, maxRetriesPerRequest: 1, commandTimeout: 3000 });
  const second = new Redis({ port, host: "127.0.0.1", password: process.env.WAMF_TEST_REDIS_PASSWORD, maxRetriesPerRequest: 1, commandTimeout: 3000 });
  const id = randomUUID();
  const key = ["default", "user", "codex", id] as const;
  try {
    expect(await first.ping()).toBe("PONG");
    await new RedisSessionRepo(first).upsert(...key, {
      keyId: id, status: "initialized", startedAt: Date.now(), attemptCount: 1,
    });
    expect((await new RedisSessionRepo(second).getBySessionId(...key))?.status).toBe("initialized");
    await new RedisHookCacheRepo(first).put(...key, "test", []);
    expect(await new RedisHookCacheRepo(second).get(...key, "test")).toEqual([]);
    const writer = new RedisBindingRepo(first, undefined, "default");
    const reader = new RedisBindingRepo(second);
    await writer.putBinding("", id, { outcome: "initialized", userId: "user", agentId: "agent",
      teamId: "team", agentSource: "codex", userKey: "fixture" });
    expect(await reader.getBinding("other", id)).toBeNull();
    vi.stubEnv("WAMF_REQUIRE_SHARED_SESSIONS", "true");
    vi.stubEnv("WAMF_BRIDGE_SIGNING_KEY", "fixture-signing-key");
    const config = structuredClone(DEFAULT_CONFIG);
    Object.assign(config.knowledge, { enabled: true, serviceToken: "core", toolsToken: "hub", serviceId: "default" });
    const spy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ code: 0, data: {
        agent: { agent_id: "agent", team_id: "team", status: "active" }, limit: 100, offset: 0, total: 1,
        items: [{ asset_id: "cg-12345678", asset_type: "code_graph", status: "approved" }],
      } })).mockResolvedValueOnce(Response.json({ code: 0 }));
    const app = createApp(config);
    getSessionStore().setBindingRepo(reader);
    const call = () => app.request("/knowledge-bridge/v3/tools/list", {
      method: "POST", headers: { "content-type": "application/json", [BRIDGE_SIG_HEADER]: signBridgeSession(id, "default") },
      body: JSON.stringify({ knowledge_id: "cg-12345678" }),
    });
    expect((await call()).status).toBe(200);
    const scope = (key:string) => app.request("/v3/session/memory-scope", {method:"POST",
      headers:{"x-memory-service-id":"default","x-memory-session-id":id,"x-memory-user-key":key}});
    for (const taskId of ["A","B","A"]) {
      await writer.putBinding("",id,{outcome:"initialized",userId:"user",teamId:"team",agentId:"agent",
        taskId,agentSource:"claude-code",userKey:"fixture"});
      expect(await (await scope("fixture")).json()).toEqual({agentId:"agent",teamId:"team",taskId,sessionId:id});
      expect((await scope("invalid")).status).toBe(403);
    }
    await writer.putBinding("", id, { outcome: "bypassed" });
    expect((await scope("fixture")).status).toBe(403);
    expect((await reader.getBinding("default", id))?.userKey).toBeUndefined();
    expect((await call()).status).toBe(401);
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    first.disconnect();
    second.disconnect();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
}, 15000);
