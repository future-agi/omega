// What the forge checks: tests decide adoption, a diagnosis can fix a failing round, a passthrough, a
// tool that returns nothing on inputs its test does not cover, or one whose output never depends on its
// input is refused, a body with no parameter never reaches the tests, code with no tests fails the forge
// (ForgeNoTestsError), and the per-run budget stops further attempts before the code writer is asked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeToolForge } from "@omega/core";
import { CASES, main } from "./forge-checks.ts";

test("each case is adopted or refused for the reason the forge gives", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "right first time     adopted=true rounds=pass",
    "fixed in round 2     adopted=true rounds=fail,pass",
    "never fixed          adopted=false rounds=fail,fail 1/1 forged test(s) failed",
    "eval passthrough     adopted=false rounds=fail admission: forged body is a passthrough/eval-shim",
    "empty on real input  adopted=false rounds=fail admission probe: the tool returned an empty or undefined result",
    "same answer always   adopted=false rounds=fail admission probe: output does not depend on input",
    "hard-coded answer    adopted=false rounds=none abandoned: no-codegen",
    "no tests             adopted=false rounds=none abandoned: no-tests",
    'second forge         adopted=false {"abandonedReason":"forge-budget-exhausted","budget":1}'
  ]);
  // Only adopted tools are callable, and the repaired one runs the patched code.
  const byLabel = new Map(CASES);
  const repaired = byLabel.get("fixed in round 2")!.getRegisteredTool("p95")!;
  assert.equal(await repaired.execute({ samples: [5, 1, 4, 2, 3] } as never, {} as never), 5);
  assert.equal(byLabel.get("never fixed")!.getRegisteredTool("p95"), undefined);
  assert.equal(byLabel.get("eval passthrough")!.registeredTools().length, 0);
  assert.equal(byLabel.get("no tests")!.registeredTools().length, 0);
});

test("a spent budget returns before the code writer is called; an empty capability costs nothing", async () => {
  let asked = 0;
  const forge = new RuntimeToolForge({
    codegen: {
      generate: () => {
        asked += 1;
        return {
          code: "function twice(input) { return input.n * 2; }",
          description: "Doubles n.",
          tests: [{ name: "doubles", input: { n: 2 }, assertion: "equals", expected: 4 }],
          inputSchema: { n: { type: "number" } }
        };
      }
    },
    maxForgesPerRun: 1
  });
  const empty = await forge.forge({ capability: "  ", reason: "", turn: 1 });
  assert.deepEqual(empty.result, { abandonedReason: "empty-capability" });
  assert.equal(forge.forgesUsed, 0);
  await forge.forge({ capability: "twice", reason: "", turn: 1 });
  await forge.forge({ capability: "thrice", reason: "", turn: 2 });
  assert.equal(asked, 1);
  assert.equal(forge.forgesUsed, 1);
});
