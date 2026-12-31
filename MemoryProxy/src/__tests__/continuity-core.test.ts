import { it, vi, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_CONFIG } from "../config.js";
import { getSessionStore, __resetSessionStoreForTests } from "../session/store.js";
import { createApp } from "../server.js";
import { buildSessionContextBlockWithToggles } from "../session/context-injector.js";

it.skipIf(!process.env.WAMF_TEST_CORE)("checks A → B → A and fresh resume through Core HTTP", async () => {
  const dir = mkdtempSync(join(tmpdir(),"continuity-test-"));
  vi.stubEnv("WAMF_GATEWAY_CONFIG", join(dir,"no-config.yaml"));
  const serviceToken = "synthetic-test-token";
  const source = resolve("../MemoryCore/src/gateway/server.ts").replaceAll("\\","/");
  const { WamfGateway } = await import(/* @vite-ignore */ source);
  const gateway = new WamfGateway({ server:{host:"127.0.0.1",port:0,apiKey:serviceToken},
    data:{baseDir:dir},llm:{baseUrl:"http://127.0.0.1:9/v1",model:"test",apiKey:"fixture"} });
  try {
    await gateway.start();
    const endpoint = "http://127.0.0.1:" + gateway.server.address().port;
    const config = {...DEFAULT_CONFIG, coreSkill:{...DEFAULT_CONFIG.coreSkill, endpoint, serviceToken}};
    // Keep inference local even if the developer has configured an external draft provider.
    vi.stubEnv("MEMORY_LLM_BASE_URL","http://127.0.0.1:9");
    vi.stubEnv("MEMORY_LLM_API_KEY","fixture");
    const service = await gateway.ensureMetadataService("default");
    const {user_id,default_user_key} = await service.createNormalUser({username:"reader",auth_provider:"local",external_id:"reader"});
    const {team_id} = await service.createTeam({name:"Test",owner_user_id:user_id});
    const {agent_id} = await service.createAgent({team_id,owner_user_id:user_id,name:"test"});
    const task = async (title:string) => (await service.createTask({team_id,title,creator_user_id:user_id})).task_id;
    const a = await task("Parser"), b = await task("Storage");
    let sessionKey = "s1";
    const key = () => "claude-code:" + sessionKey;
    const init = () => getSessionStore().set(key(),{status:"initialized",keyId:key(),attemptCount:1,startedAt:Date.now(),
      sessionInfo:{team_id,user_id,agent_id,task_id:a,session_id:sessionKey,user_key:default_user_key,space_id:"default"}});
    const app = createApp({...config,sessionInit:{...config.sessionInit!,enabled:true},
      ccRequestRouting:{enabled:false},upstream:{...config.upstream,url:"http://127.0.0.1:9/v1/messages"}});
    const run = async (text:string) => {
      const response = await app.request("/claude-code/default/v1/messages", {
        method:"POST",headers:{"x-api-key":default_user_key,"x-user-id":user_id,"content-type":"application/json",
          "x-claude-code-session-id":sessionKey},
        body:JSON.stringify({model:"synthetic",max_tokens:256,messages:[{role:"user",content:"mem:"+text}]})
      });
      expect(response.status).toBe(200);
      const data = await response.json() as {content:{text:string}[]};
      const answer = data.content[0].text;
      expect(answer).not.toContain("could not be verified");
      return answer;
    };
    const prompt = () => buildSessionContextBlockWithToggles(null,getSessionStore().get(key())!.taskDetail,null,key());
    const record = async (task_id:string,content:string) => {
      const res = await fetch(endpoint+"/v3/conversation/add",{method:"POST",headers:{
        authorization:"Bearer "+serviceToken,"content-type":"application/json","x-wamf-service-id":"default"},
        body:JSON.stringify({team_id,user_id,agent_id,task_id,session_id:sessionKey,messages:[{role:"assistant",content}]})});
      expect(await res.json()).toMatchObject({code:0});
    };
    await init();
    await record(a,"Fixed parser edge case");
    expect(await run("tasks")).toContain(b);
    await run("switch-task "+b);
    expect(prompt()).not.toContain("parser edge case");
    await record(b,"Fixed storage retry");
    await run("switch-task "+a);
    expect(prompt()).toContain("Fixed parser edge case");
    expect(prompt()).not.toContain("storage retry");
    await run('handoff {"next":"run parser suite"}');
    __resetSessionStoreForTests();
    sessionKey = "s2";
    await init();
    await run("resume "+a);
    expect(prompt()).toContain("run parser suite");
    expect(prompt()).toContain("Fixed parser edge case");
  } finally {
    __resetSessionStoreForTests();
    await gateway.stop();
    vi.unstubAllEnvs();
    rmSync(dir,{recursive:true,force:true});
  }
},45000);
