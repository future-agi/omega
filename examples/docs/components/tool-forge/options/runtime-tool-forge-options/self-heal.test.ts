// selfHeal: a tool stays healthy until unhealthyMinCalls calls, is repaired on the first health pass,
// and is retired on the next because repairs do not reset its health; a retired tool is kept on disk
// and never registered again. A repair is tested only against its new reply's tests and skips
// governed admission.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  InMemoryForgedToolStore,
  RuntimeToolForge,
  ToolHealthLedger,
  buildDefaultForgeProbePlan,
  createForgeGovernedAdmission,
  createPromotionLedger,
  type IterativeCodegenPort
} from "@omega/core";
import { main } from "./self-heal.ts";

test("repair, then retirement after maxRepairAttempts", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, health, store } = await main();
  assert.deepEqual(lines, [
    "after 2 empty calls: unhealthy=[]",
    "after 3 empty calls: unhealthy=[human_bytes]",
    "health pass 1: repaired=[human_bytes] retired=[]",
    "health pass 2: repaired=[] retired=[human_bytes]",
    "registered: []",
    "saved: human_bytes v1 retired=true at 2026-09-27T09:00:00.000Z",
    "a new forge on the same store registers: []"
  ]);
  // The ledger counted one repair attempt, and the failing calls were never reset.
  assert.deepEqual(health.get("human_bytes"), {
    name: "human_bytes", calls: 3, emptyCalls: 3, errorCalls: 0, emptyConsumedTrips: 0, repairAttempts: 1
  });
  // The repair wrote identical code, so no new version was saved.
  assert.equal(store.load().length, 1);
});

test("a repair runs only its new reply's tests and records no governed decision", async () => {
  // Version 1 doubles `x` and is tested on 2 -> 4; it returns nothing above 10, so it goes unhealthy.
  // The repair reply triples instead of doubling and brings its own test, 5 -> 15. (A reply that returns one value
  // for every input is refused by the admission probe as input-insensitive, so this one varies with x.)
  const replies = [
    {
      code: "function dbl(input) { return input.x > 10 ? null : { y: input.x * 2 }; }",
      tests: [{ name: "2 -> 4", input: { x: 2 }, assertion: "equals" as const, expected: { y: 4 } }]
    },
    {
      code: "function dbl(input) { return { y: input.x * 3 }; }",
      tests: [{ name: "5 -> 15", input: { x: 5 }, assertion: "equals" as const, expected: { y: 15 } }]
    }
  ];
  let calls = 0;
  const writer: IterativeCodegenPort = {
    generate: () => {
      const reply = replies[Math.min(calls, 1)]!;
      calls += 1;
      return { ...reply, description: "Doubles x.", inputSchema: { x: { type: "number" } } };
    }
  };
  const ledger = createPromotionLedger(() => "2026-09-27T00:00:00.000Z");
  const store = new InMemoryForgedToolStore();
  const forge = new RuntimeToolForge({
    codegen: writer,
    store,
    health: new ToolHealthLedger(),
    selfHeal: true,
    unhealthyMinCalls: 3,
    governedAdmission: createForgeGovernedAdmission({
      deps: { ledger },
      forgedByAgentId: "analyst",
      buildProbePlan: buildDefaultForgeProbePlan
    })
  });
  const first = await forge.forge({ capability: "dbl", reason: "Double a number.", turn: 1 });
  assert.equal(first.adopted, true);
  assert.equal(ledger.size(), 1, "the first version was admitted through the ledger");
  const dbl = () => forge.getRegisteredTool("dbl")!;
  assert.deepEqual(await dbl().execute({ x: 2 }, {} as never), { y: 4 });

  for (const x of [20, 30, 40]) await dbl().execute({ x }, {} as never);
  const pass = await forge.runHealthPass();
  assert.deepEqual(pass.repaired, ["dbl"]);

  // The first version's test (2 -> 4) no longer holds, and nothing went through the ledger.
  assert.deepEqual(await dbl().execute({ x: 2 }, {} as never), { y: 6 });
  assert.equal(ledger.size(), 1, "the repair recorded no governed decision");
  const saved = store.load().find((record) => record.name === "dbl")!;
  assert.equal(saved.version, 2);
  assert.equal("tests" in saved, false, "a saved record keeps no tests");
});
