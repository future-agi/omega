// The held-out results the gate reads come from real runs of each spec: the changed spec's runs are
// sent the new instruction, the current spec's are not, and the gate promotes the measured win.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./measure-candidate.ts";
import { RECORDED, main as output } from "./measure-candidate-output.ts";

const GUARD = "Ask for the order id before you promise a refund.";
const LINES = [
  "current spec: 0 of 3 answers ask for the order id",
  "changed spec: 3 of 3",
  "gate: promote, improved broken late twice",
  `instructions now end: ${GUARD}`
];

test("the changed spec is measured on the same questions, and only its runs see the guard", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), LINES);
  assert.equal(requests.length, 6);
  for (const request of requests.slice(0, 3)) assert.ok(!request.view.system.includes(GUARD));
  for (const request of requests.slice(3)) assert.ok(request.view.system.includes(GUARD));
  assert.equal(result.applied.spec.instructions, result.candidateSpec.instructions,
    "the measured spec is the spec the gate applies");
  assert.equal(result.applied.gate.regressed.length, 0);
});

test("the output script prints the example's lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), LINES);
});
