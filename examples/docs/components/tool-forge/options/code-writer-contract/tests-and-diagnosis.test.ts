// The code writer's contract: equals, throws and matches assertions; a fix-call diagnosis patches the
// tests and keeps the code; the writer is called once per forge and the diagnosis once per failed
// round; a strict parser that throws on a made-up probe input is adopted once its equals test passed,
// and refused when it throws on a value its own input schema declares.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeToolForge } from "@omega/core";
import { calls, main } from "./tests-and-diagnosis.ts";

test("assertions, a fix-call diagnosis and the probe", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, forge } = await main();
  assert.deepEqual(lines, [
    "round 1: fail failed=[wrong expectation] diagnosis=fix-call",
    "round 2: pass",
    "adopted=true; writer called 1x, diagnosis called 1x",
    "strict parser: adopted=true",
    'strict parser, schema example "1.4": adopted=false; admission probe: the tool returned an empty or undefined result'
  ]);
  assert.deepEqual(calls, { generate: 1, diagnose: 1 });
  const slugify = forge.getRegisteredTool("slugify")!;
  assert.deepEqual(await slugify.execute({ text: "Tool Forge: Options" } as never, {} as never),
    { slug: "tool-forge-options" });
});

// Pins a Limits bullet on the Tool forge page: tests call the code without awaiting it, so an async
// tool fails an equals test and is never adopted.
test("an async tool fails its equals test", async () => {
  const forge = new RuntimeToolForge({
    maxIterations: 1,
    codegen: {
      generate: () => ({
        code: "async function double(input) { return { doubled: input.n * 2 }; }",
        description: "Double a number.",
        tests: [{ name: "two", input: { n: 2 }, assertion: "equals", expected: { doubled: 4 } }],
        inputSchema: { n: { type: "number" } }
      })
    }
  });
  const outcome = await forge.forge({ capability: "double", reason: "r", turn: 1 });
  assert.equal(outcome.adopted, false);
  const rounds = (outcome.result as { rounds: { failedTests: string[] }[] }).rounds;
  assert.deepEqual(rounds.map((round) => round.failedTests), [["two"]]);
});
