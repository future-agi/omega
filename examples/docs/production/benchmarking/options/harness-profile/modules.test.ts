// What a module's knobs turn into when the runtime is composed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./modules.ts";

test("each module is wired only when on, with the knobs its mode reads", () => {
  const { skeptic, executed, monitor, forge } = main();
  // model_skeptic: a skeptic model call; maxRetries is passed on, onError is not read, and an
  // unset exhaustion becomes deliver_refuted (the answer arrives with a receipt, not discarded).
  assert.deepEqual(Object.keys(skeptic), ["sideCalls", "adversarialVerify"]);
  assert.deepEqual(Object.keys(skeptic.adversarialVerify!).sort(), ["exhaustion", "maxRetries", "verifier"]);
  assert.equal(skeptic.adversarialVerify!.maxRetries, 2);
  const verify = skeptic.adversarialVerify!;
  assert.equal("exhaustion" in verify ? verify.exhaustion : "absent", "deliver_refuted");
  // executed_spec: every knob is passed on as declared.
  assert.deepEqual(executed.adversarialVerify, { mode: "executed_spec", maxRetries: 3, onError: "block", isolationUnavailable: "abstain" });
  // One module back on means one module wired.
  assert.deepEqual(Object.keys(monitor), ["sideCalls", "contextManager"]);
  // toolForgeHints is wired as toolForge; toolForgeEngine keeps its name.
  assert.deepEqual(Object.keys(forge), ["sideCalls", "toolForge", "toolForgeEngine"]);
});
