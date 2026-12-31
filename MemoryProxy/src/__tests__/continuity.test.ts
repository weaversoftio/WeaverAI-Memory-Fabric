import { buildSessionContextBlockWithToggles } from "../session/context-injector.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../config.js";
import { getSessionStore, __resetSessionStoreForTests } from "../session/store.js";
import { parseMemCommand, parseCommandFromText, executeMemCommand } from "../mem-command/index.js";
import { extractEvidence } from "../mem-command/evidence.js";
import { recordUsage } from "../injection/usage.js";
import { MemoryStorage } from "../storage/memory-storage.js";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsStorage } from "../storage/fs-storage.js";
import type { ProxyStorage } from "../storage/proxy-storage.js";

let storage: ProxyStorage;
vi.mock("../storage/factory.js", () => ({ getProxyStorage: () => storage }));
const task = (id: string) => ({ task_id: id, team_id: id === "X" ? "other" : "T",
  title: "Task " + id, status: "running", creator_user_id: "U" });
const updateTask = vi.fn(async (id: string) => ({ ...task(id), status: "completed" }));
vi.mock("../meta/client.js", () => ({ getMetadataClient: (_config:unknown,_space:string,user:string) => ({
  conversation: async (scope: Record<string,string>) => ({ messages: [
    {...scope,role:"assistant",content:"Fixed parser for "+scope.task_id,id:"e1"},
    {...scope,role:"assistant",content:"Tests passed for foreign",task_id:"X",id:"e2"},
  ] }),
  checkpoint: async (team:string,id:string,kind:string,write?:{payload:string}) => {

    const path = [team,user,id,kind].join("/");
    if (write) await storage.putJSON(path,write);
    return await storage.getJSON(path) ?? {revision:0};
  },
  listTasks: async () => ["A","B","X"].map(task), getTask: async (id:string) => task(id), updateTask,
}) }));
async function seed(session = "S", user = "U") {
  const key = "claude-code:" + session;
  await getSessionStore().set(key, {status:"initialized", keyId:key, startedAt:1, attemptCount:1,
    sessionInfo:{ session_id:session, team_id:"T", agent_id:"agent-"+session, user_id:user,
      task_id:"A", space_id:"demo", user_key:"fixture-"+user }});
}
function run(text:string, session = "S", userId = "U") {
  const cmd = parseCommandFromText("mem:"+text)!;
  const sessionInfo = getSessionStore().get("claude-code:"+session)!.sessionInfo!;
  return executeMemCommand(cmd,{sessionInfo,sessionKey:session,spaceId:"demo",userId,agentSource:"claude-code",
    protocol:"anthropic",stream:false,config:DEFAULT_CONFIG,apiKey:"fixture-"+userId,args:cmd.args});
}
beforeEach(async () => {
  for (const name of ["MEMORY_LLM_BASE_URL","MEMORY_LLM_API_KEY","MEMORY_LLM_MODEL","MEMORY_LLM_PROTOCOL"]) vi.stubEnv(name,undefined);
  storage = new MemoryStorage(); await seed(); });
afterEach(() => { vi.unstubAllEnvs(); __resetSessionStoreForTests(); vi.clearAllMocks(); });
it("keeps the agent, isolates diagnostics, invalidates numbered selections and restores notes",async()=>{
  recordUsage(getSessionStore().get("claude-code:S")!.sessionInfo!, new Map([["recall",120]]));
  expect((await run("context")).messageText).toContain("~30 tokens");
  const automatic = await run("handoff");
  expect(automatic.messageText).toContain("Fixed parser for A");
  expect(automatic.messageText).not.toContain("foreign");
  expect((await run('handoff {"next":"verify migration"}')).success).toBe(true);
  expect((await run("tasks")).messageText).not.toContain("Task X");
  const result = await run("switch-task 2");
  expect(result.success).toBe(true);
  expect(result.data?.controlOnly).toBe(true);
  const prompt = () => buildSessionContextBlockWithToggles(null,getSessionStore().get("claude-code:S")!.taskDetail,null,"S");
  expect(prompt()).not.toContain("verify migration");
  expect(result.messageText).not.toContain("verify migration");
  expect((await run("status")).messageText).toContain("agent-S · Task B");
  expect((await run("context")).messageText).not.toContain("recall");
  expect((await run("switch-task 1")).success).toBe(false);
  const back = await run("switch-task A");
  expect(prompt()).toContain("verify migration");
  expect(prompt()).not.toContain("Fixed parser for B");
  expect(back.messageText).toContain("verify migration");
  expect(back.messageText).toContain("Last task checkpoint");
  await seed("fresh");
  expect((await run("resume A","fresh")).messageText).toContain("verify migration");
  await seed("other","V");
  expect((await run("resume A","other","V")).messageText).not.toContain("verify migration");
});
it("rejects foreign teams, wrong users, invalid notes and failed checkpoint writes",async()=>{
  expect((await run("switch-task X")).success).toBe(false);
  expect((await run("tasks","S","V")).success).toBe(false);
  expect((await run('handoff {"unknown":"bad"}')).success).toBe(false);
  vi.spyOn(storage,"putJSON").mockRejectedValueOnce(Error("private"));
  expect((await run("switch-task B")).success).toBe(false);
  expect((await run("status")).messageText).toContain("Task A");
});
it("requires the active ID and creator for completion",async()=>{
  await seed("other","V");
  expect((await run("complete-task A","other","V")).success).toBe(false);
  expect((await run("complete-task B")).success).toBe(false);
  expect(updateTask).not.toHaveBeenCalled();
  expect((await run("complete-task A")).success).toBe(true);
  expect(updateTask).toHaveBeenCalledWith("A",{status:"completed"});
});
it("resumes after reopening filesystem storage and restores the active working state", async () => {
  const root = await mkdtemp(join(tmpdir(), "fabric-continuity-"));
  try {
    storage = new FsStorage(root);
    expect((await run("handoff finish parser")).success).toBe(true);
    __resetSessionStoreForTests();
    storage = new FsStorage(root);
    await seed("new");
    expect((await run("resume A","new")).messageText).toContain("finish parser");
    expect(getSessionStore().get("claude-code:new")?.taskDetail?.workingState).toContain("finish parser");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("uses model-selected source lines only and filters sensitive and unrelated rows before inference", async () => {
  const scope = {task_id:"A",team_id:"team",session_id:"s",agent_id:"a",user_id:"u"};
  const ctx = {protocol:"anthropic",model:"test",upstreamUrl:"http://localhost",apiKey:"fixture"} as Parameters<typeof extractEvidence>[0];
  const rows = ["Fixed first", "Fixed second", "Fixed password=hidden", "Fixed unrelated"].map((content,i) =>
    ({...scope,id:String(i),task_id:i===3?"B":"A",role:"assistant",content}));
  const event = {type:"content_block_delta",delta:{type:"text_delta",text:JSON.stringify({description:"progress=1;tests=100;approvals=1"})}};
  const request = vi.spyOn(globalThis,"fetch").mockResolvedValueOnce(
    new Response("event: content_block_delta\ndata: "+JSON.stringify(event)+"\n\n",{headers:{"content-type":"text/event-stream"}}));
  try {
    const notes = await extractEvidence(ctx,scope,rows);
    expect(notes).toEqual({progress:"Fixed second [L0 1]"});
    expect(request.mock.calls[0][1]?.body).not.toMatch(/hidden|unrelated/);
  } finally { request.mockRestore(); }
});
it("ignores an empty Claude system suffix without replaying commands from previous turns", () => {
  const command = { role:"user", content:[{type:"text",text:"mem:switch-task B"}] };
  const suffix = { role:"system", content:[] };
  const messages = [command,suffix];
  expect(parseMemCommand({messages},"claude-code")).toMatchObject({command:"switch-task",args:"B"});
  expect(parseMemCommand({messages},"codebuddy")).toBeNull();
  for (const middle of [{role:"assistant",content:"done"},{role:"system",content:"instruction"},
    {role:"user",content:[{type:"tool_result",content:"result"}]}]) {
    expect(parseMemCommand({messages:[command,middle,suffix]},"claude-code")).toBeNull();
  }
});
