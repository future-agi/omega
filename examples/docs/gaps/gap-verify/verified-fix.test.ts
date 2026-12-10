// The verified-fix example, keyless: a scripted model plays every agent through routed wire replay;
// the sandbox, the tools, the approval gate and the authored check scripts are real and really run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./verified-fix-output.ts";
import { FIX_A, MODEL, REFUTE_PROMPT, VERIFY_PROMPT, responder } from "./verified-fix-replies.ts";
import { main } from "./verified-fix.ts";

export const EXPECTED = [
  "understood:  3 requirements, ambiguities flagged: 1",
  "plan v1:     covers 2 of 3; gap: a percent over 100 never makes the price negative",
  "plan v2:     covers 3 of 3",
  "attempt 1:   verifier PASS; refuter PASS",
  "attempt 2:   verifier PASS; refuter FAIL: applyDiscount(50, 150) = -25, want >= 0",
  "kept:        attempt 1 (2 checks passed); restored discount.mjs",
  "calibration: attempt 1 concluded done true, executed pass true, miscalibrated false",
  "calibration: attempt 2 concluded done true, executed pass false, miscalibrated true"
];

test("the fix that passed both checks ships, and the one-line rewrite is rolled back", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.shipped, FIX_A, "the ratchet restored the verified attempt");
  assert.equal(result.ledger[1]!.miscalibrated, true);
  assert.equal(requests.length, 11);
});

test("the analyst is shown the real module, and the planner is shown the uncovered requirement", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  const analyst = requests.find((request) => request.view.system.startsWith("You are a meticulous"))!;
  assert.match(lastUserText(analyst.view), /OBSERVED ENVIRONMENT/);
  assert.match(lastUserText(analyst.view), /return price - percent/, "the read-only probe ran");
  assert.match(lastUserText(analyst.view), /META-DOUBT/, "the first reading is treated as suspect");
  const replans = requests.filter((request) => lastUserText(request.view).includes("STAY-ON-TRACK"));
  assert.equal(replans.length, 1);
  assert.match(lastUserText(replans[0]!.view), /1\. a percent over 100 never makes the price negative/);
});

test("the verifier and the refuter each author a check from the contract, never from the fix", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  const verifier = requests.filter((request) => lastUserText(request.view).startsWith(VERIFY_PROMPT));
  const refuter = requests.filter((request) => lastUserText(request.view).startsWith(REFUTE_PROMPT));
  assert.equal(verifier.length, 2);
  assert.equal(refuter.length, 2);
  for (const request of [...verifier, ...refuter]) {
    const prompt = lastUserText(request.view);
    assert.match(prompt, /A percent over 100 must never make the price negative/);
    assert.ok(!prompt.includes("Math.round"), "the checkers never see the fixer's code");
    assert.deepEqual(request.view.tools, [], "an authoring request offers no tools");
    // Built-in providers send only system messages as the system prompt; the gate's own system text
    // travels on `agent.instructions` and does not reach the model (see the page's Limits).
    assert.equal(request.view.system, "");
  }
  assert.match(lastUserText(refuter[0]!.view), /your job is to DISPROVE/);
});

test("the fixer writes only through the approval-gated tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  const fixer = requests.filter((request) => request.view.system.startsWith("You fix discount.mjs"));
  assert.equal(fixer.length, 4);
  for (const request of fixer) assert.deepEqual(request.view.tools, ["write_module"]);
  assert.match(fixer[1]!.view.toolResults[0]!.output, /"written":"discount.mjs"/);
  assert.deepEqual(result.approvals, ["write_module", "write_module"], "one approval per attempt's write");
});

test("the same example on other providers: only the model string changes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  for (const model of [MODELS.anthropic, MODELS.mistral]) {
    log.mock.resetCalls();
    const { result } = await withRoutedReplay(model, responder(), () => main(model));
    assert.deepEqual(result.lines, EXPECTED, model);
  }
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
