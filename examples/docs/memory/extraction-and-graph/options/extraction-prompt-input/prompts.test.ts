import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./prompts.ts";

test("each prompt shows its input: known names, the cap, the untyped list, the typed entities", async (t) => {
  t.mock.method(console, "log", () => {});
  const prompts = await main();
  assert.match(prompts.singleShot, /ALREADY FOUND \(do not restate\):\n- ZX-4410/);
  assert.match(prompts.singleShot, /Emit at most 3 entities\.$/);
  assert.match(prompts.singleShot, /- compound: An investigational compound or marketed drug\./);
  assert.match(prompts.candidates, /Emit at most 3 entities\.$/);
  assert.match(prompts.typing, /ENTITIES TO TYPE:\n- placebo group\n/);
  assert.match(prompts.relations, /ENTITIES:\n- ZX-4410 \(compound\)\n- placebo group\n/);
  assert.match(prompts.relations, /- requires: .* \(subject ∈ \[compound\]; object ∈ \[cohort\]\)/);
});
