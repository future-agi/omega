// Keyless test for cookbook 58. Run: node --test examples/cookbook/58-governed-self-improvement/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { FileMemoryStore } from "@omega/memory";
import { applyAgentSpecModification, rollbackAgentSpecModification } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import { improve, omega } from "./index.mjs";

delete process.env.OMEGA_LIVE_VERTEX;

const run = await improve(tempDir("omega-cookbook-58-test-"));
const readJson = (name) => JSON.parse(readFileSync(join(run.dir, name), "utf8"));
const toolPath = (output) => output.toolResults.map((result) => `${result.name}:${result.ok ? "ok" : "failed"}`);

test("the baseline answers 1 of 4 held-out questions: search_kb fails for every billing topic", () => {
  assert.deepEqual(run.baseline.results, {
    "reset-password": { passed: true },
    "refund-window": { passed: false },
    cancel: { passed: false },
    invoice: { passed: false }
  });
  assert.deepEqual(run.signals, { toolFailures: { search_kb: 3 } });
  const refund = run.baseline.runs.find(({ task }) => task.id === "refund-window").output;
  assert.deepEqual(toolPath(refund), ["search_kb:failed"], "the baseline is never offered the cache");
  assert.equal(refund.toolResults[0].error, "knowledge base timed out after 5000 ms");
  assert.equal(refund.content, "I could not find that in my sources.");

  // Every baseline run is in the trace file, including the three failed tool calls.
  const events = readJson("traces.json");
  assert.equal(events.filter((event) => event.kind === "run.started").length, 4);
  assert.equal(events.filter((event) => event.kind === "tool.finished" && event.data.ok === false).length, 3);
});

test("omega learning turns the failed run's trace into one candidate item, planned and queued for review", () => {
  const { feedback, item, plan, materialized, queued } = run.learned;
  assert.equal(feedback.capture.sourceKind, "trace");
  assert.equal(feedback.capture.items.length, 1);
  assert.equal(item.status, "candidate");
  assert.match(item.content, /^Fix or route around runtime tool search_kb after trace trace_[0-9a-f-]+ failed: knowledge base timed out after 5000 ms$/);
  assert.ok(item.tags.includes("tool-failure") && item.tags.includes("search_kb"));

  assert.equal(plan.learningItemId, item.id);
  assert.equal(plan.risk, "high");
  assert.deepEqual(plan.items.map((planItem) => [planItem.kind, planItem.requiredBeforePromotion]), [
    ["memory_promotion", false],
    ["agent_eval_case", true],
    ["regression_pack_seed", true],
    ["runbook_entry", true]
  ]);
  assert.deepEqual(materialized.records.map((record) => [record.artifactKind, record.status]), [
    ["memory_promotion", "drafted"],
    ["eval_suite", "drafted"],
    ["regression_pack", "drafted"],
    ["runbook_entry", "drafted"]
  ]);
  // The eval and regression drafts wait for review like the others; nothing was saved at materialize time.
  assert.equal(materialized.summary.saved ?? 0, 0);
  assert.deepEqual(queued.map((review) => [review.artifactKind, review.status]), [
    ["memory_promotion", "pending"],
    ["eval_suite", "pending"],
    ["regression_pack", "pending"],
    ["runbook_entry", "pending"]
  ]);
});

test("after approval, the runbook entry is recorded and the memory promotion is written to the memory store", async () => {
  const { applied, runbooks, item } = run.learned;
  assert.deepEqual(applied.map((result) => [result.artifactKind, result.status, result.reason ?? null]), [
    ["memory_promotion", "applied", null],
    ["eval_suite", "applied", null],
    ["regression_pack", "applied", null],
    ["runbook_entry", "applied", null]
  ]);
  // Approval is what puts the eval suite and the regression pack into their stores; the pack is saved as reviewed.
  assert.equal(readJson(".omega/evals.json").suites.length, 1);
  assert.deepEqual(readJson(".omega/regression-packs.json").packs.map((pack) => [pack.status, pack.reviewerId]), [["reviewed", "support-lead"]]);
  // The memory store is sealed at rest, so read it through the store (it finds the key file beside it).
  const memory = await new FileMemoryStore(join(run.dir, ".omega", "memory.json")).list();
  assert.match(readFileSync(join(run.dir, ".omega", "memory.json"), "utf8").slice(0, 30), /^\{"omegaMemoryEncrypted":1/);
  assert.equal(memory.length, 1);
  assert.equal(memory[0].id, applied[0].recordId);
  assert.equal(memory[0].content, item.content);
  assert.equal(memory[0].metadata.learningItemId, item.id);
  assert.equal(memory[0].metadata.appliedBy, "support-lead");
  assert.equal(runbooks.length, 1);
  assert.equal(runbooks[0].learningItemId, item.id);
  assert.equal(runbooks[0].body, item.content);
  assert.equal(runbooks[0].metadata.appliedBy, "support-lead");

  const reviews = readJson(".omega/learning-reviews.json").reviews;
  assert.deepEqual(reviews.map((review) => [review.artifactKind, review.status, review.reviewerId]), [
    ["memory_promotion", "applied", "support-lead"],
    ["eval_suite", "applied", "support-lead"],
    ["regression_pack", "applied", "support-lead"],
    ["runbook_entry", "applied", "support-lead"]
  ]);
});

test("a review cannot be applied before a person approves it", () => {
  const queued = omega(["learning", "queue-reviews", "materialized.json", "--review-store", "second-reviews.json", "--json"], run.dir);
  assert.equal(queued.exit, 0, queued.stderr);
  const runbookReview = queued.json().reviews.find((review) => review.artifactKind === "runbook_entry");
  const apply = omega(["learning", "review-apply", runbookReview.id, "--review-store", "second-reviews.json"], run.dir);
  assert.notEqual(apply.exit, 0);
  assert.match(apply.stderr, /must be approved before apply/);
});

test("the measured failures produce exactly one typed change: add the fallback tool", () => {
  const { proposal } = run;
  assert.equal(proposal.protocol, "omega-agent-self-modification/v0");
  assert.equal(proposal.agentId, "support-bot");
  assert.equal(proposal.changes.length, 1);
  const [change] = proposal.changes;
  assert.equal(change.kind, "add_fallback_tool");
  assert.equal(change.field, "tools");
  assert.deepEqual([change.observed, change.threshold], [3, 2]);
  assert.deepEqual(change.detail, { kind: "add_fallback_tool", primaryTool: "search_kb", fallbackTool: "search_faq_cache" });
  assert.deepEqual(run.candidateSpec.tools, ["search_kb", "search_faq_cache"]);
});

test("the candidate passes all four: it tries the knowledge base first and falls back to the cache", () => {
  assert.equal(Object.values(run.candidate.results).every((result) => result.passed), true);
  const byTask = Object.fromEntries(run.candidate.runs.map(({ task, output }) => [task.id, toolPath(output)]));
  assert.deepEqual(byTask["reset-password"], ["search_kb:ok"]);
  assert.deepEqual(byTask["refund-window"], ["search_kb:failed", "search_faq_cache:ok"]);
  // The cache-only spec fixes the billing questions and loses the password one.
  assert.deepEqual(run.cacheOnly.results["reset-password"], { passed: false });
});

test("omega learn gate promotes the fallback (exit 0) and rejects the cache-only spec for forgetting (exit 1)", () => {
  const fallback = run.gates.fallback;
  assert.equal(fallback.exit, 0);
  assert.equal(fallback.gate.decision, "promote");
  assert.deepEqual([fallback.gate.improved, fallback.gate.regressed, fallback.gate.unchanged], [["cancel", "invoice", "refund-window"], [], ["reset-password"]]);
  assert.equal(fallback.gate.candidateLabel, "fallback");

  const cacheOnly = run.gates["cache-only"];
  assert.equal(cacheOnly.exit, 1);
  assert.equal(cacheOnly.gate.decision, "reject");
  assert.deepEqual(cacheOnly.gate.regressed, ["reset-password"]);
  assert.equal(cacheOnly.gate.netImprovement, 2, "a net gain of 2 is still rejected: no task that passed may start failing");
  assert.ok(cacheOnly.gate.reasons.includes("1 regressions exceed the 0 allowed (anti-forgetting)"));

  assert.equal(omega(["learn", "gate", "--baseline", "baseline.results.json"], run.dir).exit, 2);
});

test("applyAgentSpecModification promotes the same spec the recipe measured, and rollback restores the old one exactly", () => {
  const { applied, restored, baselineSpec, candidateSpec } = run;
  assert.equal(applied.decision, "promote");
  assert.deepEqual(applied.spec, candidateSpec);
  assert.deepEqual(applied.rollback.priorSpec, baselineSpec);
  assert.notEqual(applied.rollback.priorSpecFingerprint, applied.rollback.resultSpecFingerprint);
  assert.deepEqual(restored, baselineSpec);
});

test("the in-code gate rejects the regressing results, and refuses a stale spec or a tampered rollback", () => {
  const { baselineSpec, proposal, baseline, cacheOnly, applied } = run;
  const rejected = applyAgentSpecModification(baselineSpec, proposal, { baseline: baseline.results, candidate: cacheOnly.results });
  assert.equal(rejected.decision, "reject");
  assert.deepEqual(rejected.spec, baselineSpec, "on reject the spec is unchanged");

  const edited = { ...baselineSpec, instructions: `${baselineSpec.instructions} Be brief.` };
  assert.throws(() => applyAgentSpecModification(edited, proposal, { baseline: {}, candidate: {} }), /does not match supplied spec fingerprint/);

  const tampered = { ...applied, rollback: { ...applied.rollback, priorSpec: { ...applied.rollback.priorSpec, tools: ["search_faq_cache"] } } };
  assert.throws(() => rollbackAgentSpecModification(tampered), /appears tampered with; refusing to restore/);
});

test("node examples/cookbook/58-governed-self-improvement/index.mjs prints every step's result", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 110_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^baseline on 4 held-out questions: 1\/4 passed; search_kb failed 3 times$/m);
  assert.match(child.stdout, /^omega learning feedback-from-trace -> 1 item \(candidate\): Fix or route around runtime tool search_kb after trace <traceId> failed: knowledge base timed out after 5000 ms$/m);
  assert.match(child.stdout, /^review-approve, review-apply -> memory_promotion: applied, eval_suite: applied, regression_pack: applied, runbook_entry: applied$/m);
  assert.match(child.stdout, /^candidate tools search_kb \+ search_faq_cache: 4\/4 passed$/m);
  assert.match(child.stdout, /^omega learn gate, fallback +-> exit 0, promote: /m);
  assert.match(child.stdout, /^omega learn gate, cache-only -> exit 1, reject: .*\(anti-forgetting\)$/m);
  assert.match(child.stdout, /^rollbackAgentSpecModification -> prior spec restored exactly: true$/m);
});
