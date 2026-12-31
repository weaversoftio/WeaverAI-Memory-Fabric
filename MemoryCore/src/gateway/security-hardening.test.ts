import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isSafeInstanceId } from "../utils/instance-id.js";
import { scenarioListRequestSchema } from "./v2-schemas.js";

describe("isSafeInstanceId", () => {
  it.each(["default", "ins-abc_123", "team.memory", "A".repeat(128)])("accepts %s", (id) => {
    expect(isSafeInstanceId(id)).toBe(true);
  });
  it.each(["", "..", "../x", "a/../../b", "a/b", "a\\b", ".hidden", "-x", "a..b", "A".repeat(129), "x\u0000"])(
    "rejects %j",
    (id) => {
      expect(isSafeInstanceId(id)).toBe(false);
    },
  );
});

describe("scenario/ls path_prefix", () => {
  it.each(["../../", "a/../../b", "/etc", "a\\b"])("rejects %j", (path_prefix) => {
    expect(scenarioListRequestSchema.safeParse({ path_prefix }).success).toBe(false);
  });
  it.each([undefined, "", "project-x/"])("accepts %j", (path_prefix) => {
    expect(scenarioListRequestSchema.safeParse(path_prefix === undefined ? {} : { path_prefix }).success).toBe(true);
  });
});

describe("gateway HTTP hardening", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wamf-sec-"));
  const API_KEY = "gateway-test-key";
  let base = "";
  let gateway: { start(): Promise<void>; stop(): Promise<void> };

  beforeAll(async () => {
    vi.stubEnv("WAMF_GATEWAY_CONFIG", join(dataDir, "no-config.yaml"));
    const { WamfGateway } = await import("./server.js");
    gateway = new WamfGateway({
      server: { port: 0, host: "127.0.0.1", apiKey: API_KEY },
      data: { baseDir: dataDir },
      llm: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "real-llm-secret", model: "m" },
    });
    await gateway.start();
    const addr = (gateway as unknown as { server: { address(): AddressInfo } }).server.address();
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await gateway?.stop();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}`, "x-wamf-service-id": "default", ...headers },
      body: JSON.stringify(body),
    });

  it("persists private checkpoints through the authenticated HTTP gateway", async () => {
    const service = await (gateway as unknown as {
      ensureMetadataService(id:string): Promise<import("../metadata/service/metadata-service.js").MetadataService>;
    }).ensureMetadataService("default");
    const user = await service.createNormalUser({username:"handoff",external_id:"handoff",auth_provider:"local"});
    const team = await service.createTeam({name:"continuity",owner_user_id:user.user_id});
    const task = await service.createTask({title:"resume",team_id:team.team_id,creator_user_id:user.user_id});
    const key = {team_id:team.team_id,task_id:task.task_id,kind:"handoff"};
    const path = "/v3/meta/task/checkpoint";
    const headers = {"x-wamf-user-key":user.default_user_key};
    const payload = JSON.stringify({notes:{next:"run tests"}});
    const saved = await post(path,{...key,write:{revision:0,payload}},headers);
    expect(await saved.json()).toMatchObject({code:0,data:{revision:1}});
    expect(await (await post(path,key,headers)).json()).toMatchObject({code:0,data:{revision:1,payload}});
    expect(await (await post(path,key)).text()).not.toContain("run tests");
  });

  it("deduplicates retried turn writes and preserves intentional repeats and task scopes", async () => {
    const identity = { team_id: "team", user_id: "user", agent_id: "agent", session_id: "session" };
    const add = async (task_id: string, write_id: string) => {
      const res = await post("/v3/conversation/add", { ...identity, task_id, write_id,
        messages: [{ role: "user", content: "synthetic marker" }] });
      const body = await res.json() as any;
      expect(body.code, body.message).toBe(0);
      return body.data.accepted_ids[0];
    };
    const first = await add("A", "turn-1");
    expect(await add("A", "turn-1")).toBe(first);
    expect(await add("A", "turn-2")).not.toBe(first);
    expect(await add("B", "turn-1")).not.toBe(first);
    const query = await post("/v3/conversation/query", {...identity, task_id:"A"});
    expect(await query.json()).toMatchObject({code:0, data:{total:2}});
  });

  it("filters atomic memory by session without breaking cross-session queries", async () => {
    const identity = {team_id:"team", user_id:"user", agent_id:"agent", task_id:"A"};
    for (const session_id of ["one","two"]) {
      const res = await post("/v3/atomic/add", {...identity, session_id, content:"taskmarker " + session_id, type:"work_fact", priority:1});
      const data = await res.json() as any;
      expect(data.code, data.message).toBe(0);
    }
    const query = async (filter_session_id?:string) => (await post("/v3/atomic/query",
      {...identity, session_id:"default", filter_session_id})).json();
    expect(await query()).toMatchObject({code:0,data:{total:2}});
    expect(await query("one")).toMatchObject({code:0,data:{total:1, items:[{content:"taskmarker one"}]}});
    const hits = await post("/v3/atomic/search", {...identity, session_id:"default", filter_session_id:"two",query:"taskmarker"});
    expect(await hits.json()).toMatchObject({code:0,data:{items:[{content:"taskmarker two"}]}});
  });

  it("rejects an instance id that climbs out of the data directory", async () => {
    const res = await post(
      "/v2/conversation/add",
      { session_id: "s", messages: [{ role: "user", content: "hi" }] },
      { "x-wamf-service-id": "../../escaped" },
    );
    expect(res.status).toBe(400);
    // dataDir/instances/../../escaped = the directory next to dataDir
    expect(existsSync(join(dataDir, "..", "escaped"))).toBe(false);
  });

  it("lets a plain instance id through the header check", async () => {
    const res = await post("/v2/scenario/ls", {}, { "x-wamf-service-id": "default" });
    expect(res.status).not.toBe(400);
  });

  it("rejects a traversal instance_id on destroy", async () => {
    const res = await post("/v2/instance/destroy", { instance_id: "../../escaped" });
    expect(res.status).toBe(400);
  });

  it("never lets /seed redirect the LLM (and its key) to another endpoint", async () => {
    const res = await post("/seed", {
      data: [{ role: "user", content: "hi" }],
      config_override: { llm: { baseUrl: "http://attacker.invalid/v1" } },
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("config_override may only set");
  });
});
