import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../config.js";
import { createApp } from "../server.js";
import { BRIDGE_SIG_HEADER, initBridgeSecret, signBridgeSession } from "../bridge-signature.js";
import { getSessionStore, __resetSessionStoreForTests } from "../session/store.js";

function testConfig() {
  const config = structuredClone(DEFAULT_CONFIG);
  config.admin.apiKey = "knowledge-bridge-test-secret";
  config.knowledge.enabled = true;
  config.knowledge.serviceToken = "core-token";
  config.knowledge.toolsToken = "ks-token";
  config.knowledge.toolsEndpoint = "http://hub.test:8424";
  config.knowledge.serviceId = "default";
  config.upstream.url = "http://upstream.test/v1";
  return config;
}

async function seedSession(sessionId = "sess-kg", source = "codebuddy"): Promise<void> {
  await getSessionStore().set(`${source}:${sessionId}`, {
    status: "initialized",
    keyId: `${source}:${sessionId}`,
    startedAt: Date.now(),
    attemptCount: 1,
    sessionInfo: {
      session_id: sessionId,
      team_id: "team-1",
      agent_id: "agt-1",
      user_id: "user-1",
      user_key: "fixture-key",
      space_id: "default",
    },
  });
}

function signedHeaders(sessionId = "sess-kg", spaceId = "default"): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-conversation-id": sessionId,
    "x-wamf-service-id": spaceId,
    [BRIDGE_SIG_HEADER]: signBridgeSession(sessionId, spaceId),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  __resetSessionStoreForTests();
});

function grant(team = "team-1", allocated = true) {
  return Response.json({ code: 0, data: {
    agent: { agent_id: "agt-1", team_id: team, status: "active" },
    items: allocated ? [{ asset_id: "cg-p5cqar13", asset_type: "code_graph", status: "approved" }] : [],
    limit: 100, offset: 0, total: allocated ? 1 : 0,
  } });
}

describe("knowledge-bridge", () => {
  it("rejects unsigned, invalid and uninitialized sessions before contacting services", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const app = createApp(testConfig());
    for (const signature of ["", "invalid", signBridgeSession("sess-kg", "default")]) {
      const res = await app.request("/knowledge-bridge/v3/tools/list", {
        method: "POST", headers: { ...signedHeaders(), [BRIDGE_SIG_HEADER]: signature },
        body: JSON.stringify({ knowledge_id: "cg-p5cqar13" }),
      });
      expect(res.status).toBe(401);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects a different signed tenant before contacting Core or Hub", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const app = createApp(testConfig());
    await seedSession();
    const res = await app.request("/knowledge-bridge/v3/tools/list", {
      method: "POST", headers: signedHeaders("sess-kg", "other"),
      body: JSON.stringify({ knowledge_id: "cg-p5cqar13" }),
    });
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });

  it("rechecks bindings on call, denying revocation, wrong team and Core failure", async () => {
    const spy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(grant()).mockResolvedValueOnce(Response.json({ code: 0 }))
      .mockResolvedValueOnce(grant("team-1", false)).mockResolvedValueOnce(grant("other"))
      .mockRejectedValueOnce(new Error("offline"));
    const app = createApp(testConfig());
    await seedSession();
    for (const expected of [200, 403, 403, 403]) {
      const res = await app.request("/knowledge-bridge/v3/tools/call", {
        method: "POST", headers: { ...signedHeaders(), "x-wamf-team-id": "other" },
        body: JSON.stringify({ knowledge_id: "cg-p5cqar13", tool_name: "explore" }),
      });
      expect(res.status).toBe(expected);
    }
    expect(spy.mock.calls.filter(([u]) => String(u).includes("hub.test"))).toHaveLength(1);
  });

  it.each(["codebuddy", "claude-code", "codex"])("forwards %s tools/list with session tenant headers", async source => {
    initBridgeSecret("knowledge-bridge-test-secret");
    await seedSession("sess-kg", source);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(grant()).mockResolvedValue(
      new Response(JSON.stringify({ code: 0, message: "ok", data: { tools: [{ name: "explore" }] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const app = createApp(testConfig());
    const res = await app.request("http://localhost/knowledge-bridge/v3/tools/list", {
      method: "POST",
      headers: signedHeaders(),
      body: JSON.stringify({ knowledge_id: "cg-p5cqar13" }),
    });
    expect(res.status).toBe(200);
    const ksCall = fetchMock.mock.calls.find(([url]) => String(url).includes("hub.test:8424"));
    expect(ksCall).toBeDefined();
    const coreHeaders = new Headers(fetchMock.mock.calls[0][1]?.headers as HeadersInit);
    expect(coreHeaders.get("authorization")).toBe("Bearer core-token");
    expect(coreHeaders.get("x-wamf-user-key")).toBe("fixture-key");
    expect(String(ksCall![0])).toBe("http://hub.test:8424/v3/tools/list");
    const sent = new Headers(ksCall![1]?.headers as HeadersInit);
    expect(sent.get("x-wamf-service-id")).toBe("default");
    expect(sent.get("x-wamf-user-id")).toBe("user-1");
    expect(sent.get("x-wamf-team-id")).toBe("team-1");
    expect(sent.get("x-wamf-agent-id")).toBe("agt-1");
    expect(sent.get("authorization")).toBe("Bearer ks-token");
    expect(sent.has(BRIDGE_SIG_HEADER)).toBe(false);
    expect(JSON.parse(String(ksCall![1]?.body))).toEqual({ knowledge_id: "cg-p5cqar13" });
  });

  it("rejects unknown subpaths", async () => {
    initBridgeSecret("knowledge-bridge-test-secret");
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const app = createApp(testConfig());
    const res = await app.request("http://localhost/knowledge-bridge/v3/code-graph/delete", {
      method: "POST",
      headers: signedHeaders(),
      body: "{}",
    });
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 503 when toolsEndpoint is missing", async () => {
    initBridgeSecret("knowledge-bridge-test-secret");
    await seedSession();
    const config = testConfig();
    config.knowledge.toolsEndpoint = "";
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const app = createApp(config);
    const res = await app.request("http://localhost/knowledge-bridge/v3/tools/call", {
      method: "POST",
      headers: signedHeaders(),
      body: JSON.stringify({ knowledge_id: "cg-1", tool_name: "explore", params: { query: "main" } }),
    });
    expect(res.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
