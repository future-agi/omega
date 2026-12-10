// Tool memory: the saved tool is scored on every call, a tool that returns nothing on most real inputs
// is re-forged by improve_tool with the health issue in the writer's prompt, both versions are kept,
// a later process loads the current version without forging, and a rollback makes version 1 current.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryForgedToolStore, RuntimeToolForge, ToolHealthLedger, createImproveTool } from "@omega/core";
import { main, writer } from "./tool-memory.ts";

test("health, repair, versions, reload and rollback", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    'human_bytes(512) = {"text":"512.0 B"}',
    'human_bytes(3500000) = {"text":"3.3 MB"}',
    "human_bytes(5000000000) = null",
    "human_bytes(8000000000) = null",
    "human_bytes(2000000000000) = null",
    "health: 5 calls, 3 empty, unhealthy=true",
    'improve_tool: {"ok":true,"unhealthy":["human_bytes"],"repaired":["human_bytes"],"retired":[],"skipped":[],' +
      '"message":"improve_tool: repaired [human_bytes], retired []."}',
    'human_bytes(5e9) = {"text":"4.7 GB"}',
    "versions kept: 1, 2",
    'next process, before any forge: {"text":"4.7 GB"}',
    "after rollback to version 1: null"
  ]);
});

test("the repair asks the writer again with the measured health issue first", async () => {
  const seen: string[][] = [];
  const health = new ToolHealthLedger();
  const forge = new RuntimeToolForge({
    codegen: { generate: (gap, peers, prior) => (seen.push([...prior]), writer.generate(gap, peers, prior)) },
    store: new InMemoryForgedToolStore(),
    health,
    selfHeal: true,
    unhealthyMinCalls: 3
  });
  await forge.forge({ capability: "human_bytes", reason: "sizes", turn: 1 });
  for (const bytes of [5e9, 6e9, 7e9]) await forge.getRegisteredTool("human_bytes")!.execute({ bytes } as never, {} as never);
  assert.deepEqual(health.get("human_bytes").emptyCalls, 3);
  const pass = await forge.runHealthPass();
  assert.deepEqual(pass.repaired, ["human_bytes"]);
  assert.equal(seen.length, 2);
  assert.match(seen[1]![0]!, /UNHEALTHY in real use: 3\/3 calls returned EMPTY/);
});

test("with selfHeal off, improve_tool reports the unhealthy tool and changes nothing", async () => {
  const forge = new RuntimeToolForge({ codegen: writer, store: new InMemoryForgedToolStore(), health: new ToolHealthLedger(), unhealthyMinCalls: 3 });
  await forge.forge({ capability: "human_bytes", reason: "sizes", turn: 1 });
  for (const bytes of [5e9, 6e9, 7e9]) await forge.getRegisteredTool("human_bytes")!.execute({ bytes } as never, {} as never);
  const pass = (await createImproveTool({ forge }).execute({}, {} as never)) as { repaired: string[]; message: string };
  assert.deepEqual(pass.repaired, []);
  assert.match(pass.message, /1 unhealthy tool\(s\) \[human_bytes\] — none was repaired \(self-heal is off, or the forge has no store\); nothing changed\./);
  assert.deepEqual(forge.unhealthyTools().map((record) => record.name), ["human_bytes"]);
});
