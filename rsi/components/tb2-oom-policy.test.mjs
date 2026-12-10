// node --test tb2-oom-policy.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { postGradeOomDecision, reuseOomDecision } from "./tb2-oom-policy.mjs";

test("reward>=1 is ALWAYS accepted, even with an OOM flag (the filter-js-from-html bug)", () => {
  assert.equal(postGradeOomDecision({ rewardOk: true, oomNow: true, oomBefore: false }).action, "accept");
  assert.equal(postGradeOomDecision({ rewardOk: true, oomNow: true, oomBefore: true }).action, "accept");
  assert.equal(postGradeOomDecision({ rewardOk: true, oomNow: false, oomBefore: false }).action, "accept");
});

test("failing grade with grader KILLED during OOM transition is an infra skip", () => {
  // default gradeExitCode (137) = killed
  assert.equal(postGradeOomDecision({ rewardOk: false, oomNow: true, oomBefore: false }).action, "infra-skip");
  // docker()/timeout -k surface kills as 124; a missing code means the process died
  assert.equal(postGradeOomDecision({ rewardOk: false, oomNow: true, oomBefore: false, gradeExitCode: 124 }).action, "infra-skip");
  assert.equal(postGradeOomDecision({ rewardOk: false, oomNow: true, oomBefore: false, gradeExitCode: null }).action, "infra-skip");
  assert.equal(postGradeOomDecision({ rewardOk: false, oomNow: true, oomBefore: false, gradeExitCode: 1, gradeTimedOut: true }).action, "infra-skip");
});

test("failing grade with COMPLETED grader (exit 0/1) but child OOM is an honest FAIL", () => {
  assert.equal(postGradeOomDecision({ rewardOk: false, oomNow: true, oomBefore: false, gradeExitCode: 1 }).action, "fail");
  assert.equal(postGradeOomDecision({ rewardOk: false, oomNow: true, oomBefore: false, gradeExitCode: 0 }).action, "fail");
});

test("failing grade with only a stale sticky flag is an honest FAIL", () => {
  assert.equal(postGradeOomDecision({ rewardOk: false, oomNow: true, oomBefore: true }).action, "fail");
  assert.equal(postGradeOomDecision({ rewardOk: false, oomNow: false, oomBefore: false }).action, "fail");
});

test("running work container is kept despite sticky OOM flag; dead one is discarded", () => {
  assert.equal(reuseOomDecision({ running: true, oomKilled: true }).action, "keep");
  assert.equal(reuseOomDecision({ running: true, oomKilled: false }).action, "keep");
  assert.equal(reuseOomDecision({ running: false, oomKilled: true }).action, "discard");
  // dead without OOM: reuse decision keeps it out of scope (running check elsewhere returns "")
  assert.equal(reuseOomDecision({ running: false, oomKilled: false }).action, "keep");
});
