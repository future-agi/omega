// RuntimeToolForgeOptions: diagnose patches a failing round, maxIterations caps the rounds,
// maxForgesPerRun caps the forges, store keeps an adopted tool for the next run with `now` as its
// time, health records each call, selfHeal repairs a tool that fails in use and retires it once
// maxRepairAttempts is spent, embedder primes the code writer, a sandbox tool needs `sandbox`, and
// governedAdmission without a store adopts nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryForgedToolStore, RuntimeToolForge, ToolHealthLedger, type IterativeCodegenPort } from "@omega/core";
import { codegen, main } from "./tool-forge.ts";

const gap = { capability: "add_numbers", reason: "no tool adds numbers", turn: 1 };
const rounds = (result: { result: unknown }) => (result.result as { rounds: unknown[] }).rounds.length;

test("budget, rounds, store and health", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines } = await main();
  assert.deepEqual(lines, [
    "first forge:  adopted true in round 2, 1 of 1 forge used",
    'second forge: adopted false, {"abandonedReason":"forge-budget-exhausted","budget":1}',
    'the tool:     add_numbers(20, 22) = 42; health {"name":"add_numbers","calls":1,"emptyCalls":0,"errorCalls":0,"emptyConsumedTrips":0,"repairAttempts":0}',
    "saved:        add_numbers v1 at 2026-09-01T00:00:00.000Z",
    "next run:     add_numbers registered before any forge"
  ]);
});

test("without diagnose the same code is re-run until maxIterations", async () => {
  const forge = new RuntimeToolForge({ codegen, maxIterations: 2 });
  const result = await forge.forge(gap);
  assert.equal(result.adopted, false);
  assert.equal(rounds(result), 2);
  assert.equal(rounds(await new RuntimeToolForge({ codegen }).forge(gap)), 4, "default maxIterations is 4");
});

test("selfHeal repairs a tool that fails in use, then retires it", async () => {
  const passing: IterativeCodegenPort = {
    generate: () => ({
      code: "function add_numbers(input) { return input.a + input.b; }",
      description: "Adds two numbers",
      tests: [{ name: "adds", input: { a: 2, b: 3 }, assertion: "equals", expected: 5 }],
      inputSchema: { a: { type: "number" }, b: { type: "number" } }
    })
  };
  const store = new InMemoryForgedToolStore();
  const health = new ToolHealthLedger();
  const forge = new RuntimeToolForge({ codegen: passing, store, health, selfHeal: true, unhealthyMinCalls: 2, maxRepairAttempts: 1 });
  assert.equal((await forge.forge(gap)).adopted, true);
  health.recordCall("add_numbers", "error");
  assert.deepEqual(await forge.runHealthPass(), { repaired: [], retired: [], skipped: [], failed: [] }, "one call is below unhealthyMinCalls");
  health.recordCall("add_numbers", "error");
  assert.deepEqual((await forge.runHealthPass()).repaired, ["add_numbers"]);
  assert.match(store.load()[0]!.description, /UNHEALTHY in real use: 0\/2 calls returned EMPTY/, "the repair is saved over the old record");
  assert.equal(store.load()[0]!.version, 1, "the same code again: the version stays");
  assert.deepEqual((await forge.runHealthPass()).retired, ["add_numbers"], "still unhealthy, repairs spent");
  assert.equal(store.load()[0]!.retired, true);
  assert.equal(new RuntimeToolForge({ codegen: passing, store }).getRegisteredTool("add_numbers"), undefined, "a retired tool is not registered");
  const off = new RuntimeToolForge({ codegen: passing, store: new InMemoryForgedToolStore(), health });
  assert.deepEqual(await off.runHealthPass(), { repaired: [], retired: [], skipped: [], failed: [] }, "selfHeal defaults to false");
});

test("the embedder is used, a sandbox tool needs a sandbox, governed admission needs a store", async () => {
  const embedded: string[] = [];
  const forge = new RuntimeToolForge({
    codegen,
    diagnose: () => ({ kind: "fix-tool", explanation: "", patchedCode: "function add_numbers(input) { return input.a + input.b; }" }),
    embedder: { id: "spy", dimensions: 3, embed: async (text: string) => (embedded.push(text), [1, 0, 0]) } as never
  });
  assert.equal((await forge.forge(gap)).adopted, true);
  assert.ok(embedded.length > 0, "the injected embedder indexed or searched the skill library");

  const sandboxCodegen: IterativeCodegenPort = { generate: async () => ({ ...(await codegen.generate(gap, [], [])), runtime: "sandbox", language: "node" }) };
  assert.equal((await new RuntimeToolForge({ codegen: sandboxCodegen, maxIterations: 1 }).forge(gap)).adopted, false);

  const governed = new RuntimeToolForge({
    codegen,
    diagnose: () => ({ kind: "fix-tool", explanation: "", patchedCode: "function add_numbers(input) { return input.a + input.b; }" }),
    governedAdmission: {} as never
  });
  const refused = await governed.forge(gap);
  assert.equal(refused.adopted, false);
  assert.match(String((refused as { admission?: { reason: string } }).admission?.reason), /requires a durable store/);
  assert.equal(governed.getRegisteredTool("add_numbers"), undefined, "the refused tool is removed");
});
