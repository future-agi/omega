// createTreeCertifier's cascade: re-author on insufficient, decisive pass or fail, structured
// fallback, and the root-versus-sub-step rule. Also the deadline and a throwing fallback.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTreeCertifier } from "@omega/core";
import { main } from "./tree-certifier.ts";

export const EXPECTED = [
  "depth 1 flaky oracle      pass         anchor authored reality test passed",
  "depth 1 wrong total       fail         anchor total 41, want 42",
  "depth 1 has a header row  pass         anchor structured spec check passed",
  "depth 1 reads well        pass         none   [sub-step pass-through — no discriminating check]",
  "depth 0 reads well        insufficient none   no runnable check at root",
  "stages: tree_certify, tree_certify, tree_certify, tree_certify, tree_certify, " +
    "tree_certify_fallback, tree_certify, tree_certify, tree_certify_fallback, tree_certify, " +
    "tree_certify, tree_certify_fallback"
];

test("the cascade decides each node as documented", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), EXPECTED);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});

test("past its deadline the certifier spends nothing and returns insufficient", async () => {
  let calls = 0;
  const certify = createTreeCertifier({
    executedCertify: async () => { calls += 1; return { verdict: "pass" }; },
    structuredVerify: async () => ({ passed: true }),
    deadlineMs: 1_000,
    now: () => 2_000
  });
  assert.deepEqual(await certify({ depth: 1, goal: "any" }), {
    verdict: "insufficient", evidence: "certify budget exhausted (fail-closed)", certificateKind: "none"
  });
  assert.equal(calls, 0);
  const throwing = createTreeCertifier({
    executedCertify: async () => { throw new Error("sandbox gone"); },
    structuredVerify: async () => ({ passed: false, reason: "missing file", observed: "ls: no such file" })
  });
  const failed = await throwing({ depth: 1, goal: "any" });
  assert.equal(failed.verdict, "fail", "an error is insufficient, so the structured check decides");
  assert.equal(failed.evidence, "missing file\nObserved:\nls: no such file");
});

test("a fallback that throws rejects; the deadline is checked before each primary call, not the fallback", async () => {
  const rejecting = createTreeCertifier({
    executedCertify: async () => ({ verdict: "insufficient" }),
    structuredVerify: async () => { throw new Error("parser crashed"); }
  });
  await assert.rejects(rejecting({ depth: 1, goal: "any" }), /parser crashed/);

  let clock = 0;
  const calls = { primary: 0, fallback: 0 };
  const late = createTreeCertifier({
    executedCertify: async () => { calls.primary += 1; clock = 2_000; return { verdict: "insufficient" }; },
    structuredVerify: async () => { calls.fallback += 1; return { passed: true }; },
    withinCertifyRetries: 3,
    deadlineMs: 1_000,
    now: () => clock
  });
  assert.equal((await late({ depth: 1, goal: "any" })).verdict, "pass");
  assert.deepEqual(calls, { primary: 1, fallback: 1 }, "no re-ask past the deadline; the fallback still ran");
});
