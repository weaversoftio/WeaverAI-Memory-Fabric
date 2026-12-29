import { expect, it, vi } from "vitest";
import { memoryReadScope } from "../../../src/panel/http/routes/chat-memory.js";

const invoke = vi.fn();
const deps = { metaKernel: { invoke } } as unknown as Parameters<typeof memoryReadScope>[0];
const ctx = {} as Parameters<typeof memoryReadScope>[1];
const read = (body: Record<string, unknown>, layer = "L1") => memoryReadScope(deps, ctx, body, "T", layer);

it("keeps unfiltered reads compatible and handles session identity separately for each layer", async () => {
  expect(await read({})).toEqual({});
  expect(await read({filter_session_id: "S"}, "L0")).toEqual({session_id: "S"});
  expect(await read({filter_session_id: "S"})).toEqual({filter_session_id: "S"});
  expect(invoke).not.toHaveBeenCalled();
});
it("validates the task as caller and preserves both filters", async () => {
  invoke.mockResolvedValueOnce({code: 0, data: {team_id: "T", task_id: "A"}});
  expect(await read({task_id: "A", filter_session_id: "S"})).toEqual({task_id: "A", filter_session_id: "S"});
  expect(invoke).toHaveBeenCalledWith("task/get", {task_id:"A"}, ctx);
});
it("fails closed for denied, mismatched and malformed scopes", async () => {
  for (const result of [{code:403}, {code:0, data:{team_id:"X",task_id:"A"}}, {code:0, data:{team_id:"T",task_id:"B"}}]) {
    invoke.mockResolvedValueOnce(result);
    expect(await read({task_id:"A"})).toBeNull();
  }
  expect(await read({task_id: ["A"]})).toBeNull();
  expect(await read({filter_session_id:" "})).toBeNull();
});
