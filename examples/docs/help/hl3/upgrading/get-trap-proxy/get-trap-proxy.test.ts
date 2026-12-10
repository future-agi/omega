// The upgrade pair for approval decisions read by descriptor: an approval decision, like a tool's annotations and a run's
// ids, is read through its property descriptors. before.ts returns a decision whose fields exist only
// in a Proxy's get trap, which is now refused with a reason that names the tool and the field; after.ts returns a
// plain object, and the approved call runs. A Proxy over an object that holds the fields (Vue's
// reactive(), an Immer draft) also keeps working, as the last test shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, defineTool } from "@omega/core";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";
import { opsModel } from "./ops-model.ts";

test("before.ts: a decision only a get trap answers is refused, the reason names the field, and the tool does not run", async () => {
  const { cleared, calls } = await before(opsModel(), { approved: true });
  assert.deepEqual(cleared, [], "the cache was not cleared");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.ok, false);
  // The reason names the tool the decision is for, and the field.
  assert.match(String(calls[0]!.error), /^The approval decision \(tool "clear_cache"\) is a Proxy that answers "approved" only through its get trap, .*Pass a plain object/u);
});

test("after.ts: the plain decision is honoured, approved and declined", async () => {
  assert.deepEqual((await after(opsModel(), { approved: true })).cleared, ["cache"]);
  const declined = await after(opsModel(), { approved: false });
  assert.deepEqual(declined.cleared, []);
  assert.equal(declined.calls[0]!.ok, false);
});

test("a Proxy over an object that holds the fields (a reactive-style decision) is honoured as the plain one", async () => {
  const cleared: string[] = [];
  const model = opsModel();
  const app = createOmega({
    providers: [model],
    tools: [defineTool({ name: "clear_cache", description: "Clear the shared cache.", inputSchema: { type: "object", properties: {} }, annotations: { destructive: true }, execute: async () => (cleared.push("cache"), { cleared: true }) })],
    agents: [agent({ id: "ops", name: "Ops", instructions: "Clear the cache when asked.", model: model.id, tools: ["clear_cache"] })],
    approveTool: () => new Proxy({ approved: true }, { get: (target, key, receiver) => Reflect.get(target, key, receiver) })
  });
  await app.run("ops", "Clear the cache.");
  assert.deepEqual(cleared, ["cache"]);
});
