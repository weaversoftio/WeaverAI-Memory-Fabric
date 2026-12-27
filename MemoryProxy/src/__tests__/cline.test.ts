import { describe, expect, it, vi } from "vitest";
import { clineSession } from "../session/cline.js";
import { DEFAULT_CONFIG } from "../config.js";
import { createApp } from "../server.js";


vi.mock("../auth.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../auth.js")>()),
  verifyUserKey: async () => ({ userId: "user1", rejected: false }),
}));
vi.mock("../meta/client.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../meta/client.js")>()),
  getMetadataClient: () => ({
    listTeams: async () => [{ team_id: "team1", name: "team" }],
    listAgents: async () => [{ agent_id: "agent1", name: "builder" }],
    getAgentFixedAssets: async () => ({ agent: { agent_id: "agent1", team_id: "team1" }, items: [] }),
    listTasks: async () => [],
    getAgent: async () => ({ agent_id: "agent1", name: "builder" }),
  }),
}));
vi.mock("../wamf/capabilities.js", () => ({ fetchAssetCapabilities: async () => ({ chat_memory: true }) }));

describe("Cline OpenAI Compatible", () => {
  it("isolates identical openings, keys and instances and follows tool IDs", () => {
    const first = { role: "user", content: "hello" };
    const a = clineSession("one", "a", null, [first]);
    const b = clineSession("one", "a", null, [first]);
    expect(a.id).not.toBe(b.id);
    a.remember?.("", "call1");
    const history = [first, { role: "assistant", tool_calls: [{ id: "call1" }] }];
    expect(clineSession("one", "a", null, history).id).toBe(a.id);
    expect(clineSession("two", "a", null, history).id).not.toBe(a.id);
    expect(clineSession("one", "b", null, history).id).not.toBe(a.id);
    a.remember?.("same");
    b.remember?.("same");
    expect([a.id, b.id]).not.toContain(clineSession("one", "a", null,
      [first, { role: "assistant", content: "same" }]).id);
  });

  it.each([false, true])("injects profile memory and saves headerless turns (stream=%s)", async (stream) => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.upstream.url = "http://model.test/v1";
    Object.assign(config.sessionInit, { enabled: true, skipAssetConfirm: true });
    Object.assign(config.injection, { enabled: true, injectors: ["wamf-memory"] });
    Object.assign(config.wamf, { enabled: true, endpoint: "http://memory.test" });
    Object.assign(config.wamf.memory, { enabled: true, inject: true, recallL1: true, injectL2L3: true, writeL0: true });
    const writes: Array<{agent_id: string; user_id: string; team_id: string; session_id: string; messages: {content: string}[]}> = [];
    const prompts: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/v3/atomic/search")) {
        return Response.json({ code: 0, data: { items: [{ id: "m1", content: "remembered-fact" }] } });
      }
      if (String(url).endsWith("/v3/core/read")) return Response.json({ code: 0, data: { content: "offline-profile-42" } });
      if (String(url).endsWith("/v3/conversation/add")) writes.push(JSON.parse(String(init?.body)));
      if (!String(url).startsWith("http://model.test/")) return Response.json({ code: 0, data: {} });
      prompts.push(String(init?.body));
      if (stream) return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"answer"},"finish_reason":null}]}\n\n' +
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "Content-Type": "text/event-stream" } },
      );
      return Response.json({ choices: [{ message: { role: "assistant", content: "answer" }, finish_reason: "stop" }] });
    });
    try {
      const app = createApp(config);
      const messages = [{ role: "user", content: `<task>hello world ${stream}</task>` }];
      for (let i = 0; i < 2; i++) {
        const response = await app.request("http://localhost/cline/default/v1/chat/completions", {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer sk-mem-example" },
          body: JSON.stringify({ model: "local", messages, stream }),
        });
        expect(response.status).toBe(200);
        await response.text();
        await vi.waitFor(() => expect(writes).toHaveLength(i + 1));
        messages.push({ role: "assistant", content: "answer" }, { role: "user", content: "more" });
      }
      expect(prompts[1]).toContain("remembered-fact");
      expect(prompts[0]).toContain("offline-profile-42");
      expect(writes[0]).toMatchObject({ agent_id: "agent1", user_id: "user1", team_id: "team1" });
      expect(writes[0].session_id).toMatch(/^cline-/);
      expect(writes[0].session_id).toBe(writes[1].session_id);
      expect(writes[0].messages.map(m => m.content)).toEqual([`hello world ${stream}`, "answer"]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
