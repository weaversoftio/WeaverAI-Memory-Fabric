import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteMetadataStore } from "./sqlite-adapter.js";
import { MetadataService } from "../service/metadata-service.js";
import { checkpointSchema } from "../router/v3-meta-schemas.js";

it("shares private checkpoints across Core connections, rejects stale writes and removes deleted task state", async () => {
  const root = mkdtempSync(join(tmpdir(),"checkpoint-"));
  const open = () => {
    const db = new SqliteMetadataStore(join(root,"meta.sqlite"));
    db.init();
    return db;
  };
  const a = open(), b = open();
  try {
    const owner = a.createUser({username:"alice",auth_provider:"local",external_id:"a"});
    const team = a.createTeam({name:"dev",owner_user_id:owner.user_id});
    const task = a.createTask({team_id:team.team_id,creator_user_id:owner.user_id,title:"parser"});
    const ctx = {userId:owner.user_id,token:"",isAdmin:false,isInstanceAdmin:false,isSystemAdmin:false};
    const key = {team_id:team.team_id,task_id:task.task_id,kind:"checkpoint"};
    const first = new MetadataService(a), second = new MetadataService(b);
    const save = {...key,write:{revision:0,payload:"private"}};
    expect(checkpointSchema.safeParse({...save,user_id:"other"}).success).toBe(false);
    await first.checkpoint(save,ctx);
    expect(await second.checkpoint(key,ctx)).toEqual({revision:1,payload:"private"});
    await expect(second.checkpoint(save,ctx)).rejects.toThrow();
    await expect(second.checkpoint(key,{...ctx,userId:"outside"})).rejects.toThrow();
    expect(await second.checkpoint(key,{...ctx,userId:"admin",isInstanceAdmin:true})).toEqual({revision:0});
    await second.checkpoint({...key,write:{revision:1,payload:"new"}},ctx);
    expect((await first.checkpoint(key,ctx)).revision).toBe(2);
    a.deleteTasks([key.task_id]);
    expect(b.readCheckpoint(key.team_id,ctx.userId,key.task_id,key.kind)).toBeNull();
  } finally {
    a.close(); b.close(); rmSync(root,{recursive:true,force:true});
  }
});
it.skipIf(!process.env.WAMF_TEST_MONGO_PORT)("saves a single winner under concurrent Mongo checkpoint writes", async () => {
  const { MongoClient } = await import("mongodb");
  const { MongoMetadataStore } = await import("./mongodb-adapter.js");
  const client = new MongoClient("mongodb://127.0.0.1:" + Number(process.env.WAMF_TEST_MONGO_PORT));
  const db = new MongoMetadataStore(client, "p1_test_" + Date.now());
  try {
    await db.init();
    const key = ["team","user","task","handoff"] as const;
    for (const version of [0,1]) {
      const results = await Promise.all(["left","right"].map(text => db.writeCheckpoint(...key,version,text)));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await db.readCheckpoint(...key))?.revision).toBe(version + 1);
    }
    expect(await db.readCheckpoint("team","other","task","handoff")).toBeNull();
  } finally { await client.close(); }
}, 45000);
