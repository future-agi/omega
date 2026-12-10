// Keyless test for cookbook 61. Run: node --test examples/cookbook/61-simulation-and-optimization/index.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { runModelGradedEval } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import { scriptedModel } from "@omega/core/testing";
import {
  ESCALATION_RULE,
  JUDGE_RUBRIC,
  REFERENCES,
  REFUND_RULE,
  createJudge,
  createJudgeModel,
  gradeAnswers,
  houseModel,
  omega,
  runCookbook
} from "./index.mjs";

delete process.env.OMEGA_LIVE_VERTEX;

const result = await runCookbook();
const plan = JSON.parse(readFileSync(fileURLToPath(new URL("./agent/omega.optimize.json", import.meta.url)), "utf8"));
const ask = (system, question) => houseModel({ messages: [{ role: "system", content: system }, { role: "user", content: question }] }).content;

test("the keyless house model applies a rule only when the system prompt states it", () => {
  assert.match(ask(`Be brief.\n${REFUND_RULE}`, "Can I get a refund?"), /within 30 days/);
  assert.doesNotMatch(ask("Be brief.", "Can I get a refund?"), /30 days/);
  assert.match(ask(ESCALATION_RULE, "I want a person."), /escalating/);
  assert.doesNotMatch(ask(REFUND_RULE, "I want a person."), /escalat/);
});

test("omega simulate fails the baseline on every turn and exits 1", () => {
  assert.equal(result.baseline.exit, 1, result.baseline.stderr);
  const simulation = JSON.parse(result.baseline.stdout);
  assert.equal(simulation.id, "frustrated-customer");
  assert.equal(simulation.passed, false);
  assert.deepEqual(simulation.turns.map((turn) => [turn.id, turn.passed]), [
    ["double-charge", false],
    ["wants-a-person", false],
    ["refund-timing", false]
  ]);
  assert.equal(simulation.turns[0].output, "I'm sorry about that. Is there anything else about billing I can help with?");
});

test("omega optimize rejects the candidates that break a constraint and selects the one that passes everything", () => {
  assert.equal(result.optimize.exit, 0, result.optimize.stderr);
  const { optimization } = result;
  assert.equal(optimization.accepted, true);
  assert.equal(optimization.baselineCandidateId, "baseline");
  assert.equal(optimization.selectedCandidateId, "refund-policy-and-escalation");
  const byId = Object.fromEntries(optimization.candidates.map((candidate) => [candidate.id, candidate]));
  assert.equal(byId.baseline.score, 0.25);
  assert.equal(Number(byId["refund-policy"].score.toFixed(4)), 0.8333);
  assert.equal(byId["refund-policy-and-escalation"].score, 1);
  assert.deepEqual(byId["refund-policy"].violations, [
    "score 0.833 below minScore 0.900",
    "failed simulations 1 above maxFailedScenarios 0",
    "all eval suites and simulations must pass"
  ]);
  assert.deepEqual(byId["refund-policy"].evals.map((suite) => suite.passed), [true]);
  assert.deepEqual(byId["refund-policy"].simulations.map((scenario) => [scenario.passed, Number(scenario.score.toFixed(4))]), [[false, 0.6667]]);
  assert.equal(byId["refund-policy-and-escalation"].passed, true);
  // --selected-out wrote the winning spec, exactly as the plan declared it.
  assert.deepEqual(result.selectedSpec, plan.candidates[2].agent);
});

test("every candidate ran on its own instructions: the endpoint saw each system prompt", () => {
  // 3 baseline turns + 3 candidates x (2 eval cases + 3 simulation turns) + 3 turns for the winner.
  assert.equal(result.modelRequests.length, 21);
  const systems = new Set(result.modelRequests.map((request) => request.body.messages.find((message) => message.role === "system").content));
  assert.deepEqual([...systems].sort(), [plan.candidates[1].agent.instructions, plan.candidates[2].agent.instructions, "You answer billing questions for Acme customers. Be brief."].sort());
  for (const request of result.modelRequests) assert.equal(request.body.model, "house-model");
});

test("omega simulate passes the selected spec on all three turns", () => {
  assert.equal(result.selected.exit, 0, result.selected.stderr);
  const simulation = JSON.parse(result.selected.stdout);
  assert.equal(simulation.passedTurns, 3);
  assert.match(simulation.turns[1].output, /escalating this to a human agent/);
});

test("omega experiment run turns the measured scores into a RETAIN proposal that is not applied", () => {
  assert.equal(result.experiment.exit, 0, result.experiment.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(result.dir, "variants.json"), "utf8")), [
    { id: "refund-policy", descriptor: { score: 0.833 } },
    { id: "refund-policy-and-escalation", descriptor: { score: 1 } }
  ]);
  const out = result.experiment.stdout;
  assert.match(out, /baseline score: 0\.25/);
  assert.match(out, /winner: refund-policy-and-escalation \(score=1, improvement=\+0\.75\)/);
  assert.match(out, /RETAIN PROPOSAL retain_/);
  assert.match(out, /^\s+applied: false$/m);
  assert.match(out, /^\s+rollbackRef: baseline$/m);
});

test("omega experiment run: an empty variant set is blocked (exit 1), and a gain equal to the margin earns no proposal", async () => {
  const dir = tempDir("omega-cookbook-61-experiment-");
  writeFileSync(join(dir, "empty.json"), "[]");
  const blocked = await omega(["experiment", "run", "--goal", "g", "--variants", "empty.json"], { cwd: dir });
  assert.equal(blocked.exit, 1);
  assert.match(blocked.stdout, /experiment BLOCKED: No variants supplied/);

  // Current behaviour: the proposal needs a gain strictly greater than --baseline-margin.
  writeFileSync(join(dir, "v.json"), JSON.stringify([{ id: "v", descriptor: { score: 0.75 } }]));
  writeFileSync(join(dir, "b.json"), JSON.stringify({ id: "b", descriptor: { score: 0.25 } }));
  const equal = await omega(["experiment", "run", "--goal", "g", "--variants", "v.json", "--baseline", "b.json", "--baseline-margin", "0.5"], { cwd: dir });
  assert.equal(equal.exit, 0);
  assert.match(equal.stdout, /no retain proposal \(winner did not beat baseline by margin 0\.5\)/);
});

test("the string-similarity scorer fails both paraphrased answers; the judge, shown rubric, reference and answer, passes them", async () => {
  const { similarity, judged } = result.grades;
  assert.equal(similarity.passRate, 0);
  for (const row of similarity.rowResults) assert.ok(row.score < 0.8, `${row.rowId} ${row.score}`);
  assert.equal(judged.passRate, 1);
  assert.deepEqual(judged.rowResults.map((row) => [row.rowId, row.score, row.passed]), [
    ["double-charge", 0.9, true],
    ["refund-timing", 1, true]
  ]);

  const model = createJudgeModel();
  await gradeAnswers(JSON.parse(result.selected.stdout), { judge: createJudge(model) });
  assert.equal(model.calls, 2);
  const first = model.requests[0].messages;
  assert.equal(first.find((message) => message.role === "system").content.startsWith(JUDGE_RUBRIC), true);
  const prompt = first.find((message) => message.role === "user").content;
  assert.ok(prompt.includes(`Reference answer:\n${REFERENCES[0].correction}`));
  assert.ok(prompt.includes("Candidate answer:\nRefunds are available within 30 days of purchase"));
});

test("a judge reply that is not a score fails the row instead of passing it", async () => {
  const garbled = scriptedModel({ id: "scripted-judge", turns: ["Looks good to me!"] });
  const graded = await runModelGradedEval([REFERENCES[1]], "support-desk", {
    outputs: { "support-desk": { "refund-timing": "Refunds are paid back in 5 business days." } },
    scorer: createJudge(garbled)
  });
  assert.deepEqual(graded.rowResults.map((row) => [row.score, row.passed]), [[0, false]]);
});

test("node examples/cookbook/61-simulation-and-optimization/index.mjs prints the verdicts of every step", async () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, timeout: 90_000 });
  assert.match(stdout, /^omega simulate \(baseline\) -> exit 1, 0\/3 turns$/m);
  assert.match(stdout, /^omega optimize -> exit 0, accepted true, selected refund-policy-and-escalation$/m);
  assert.match(stdout, /^ {2}refund-policy {16}score=0\.833 failed {2}\(score 0\.833 below minScore 0\.900; failed simulations 1 above maxFailedScenarios 0; all eval suites and simulations must pass\)$/m);
  assert.match(stdout, /^omega simulate \(selected\) -> exit 0, 3\/3 turns$/m);
  assert.match(stdout, /^omega experiment run -> exit 0, winner: refund-policy-and-escalation \(score=1, improvement=\+0\.75\), applied: false, rollbackRef: baseline$/m);
  assert.match(stdout, /^judged {5}double-charge=0\.90 pass, refund-timing=1\.00 pass {2}\(pass rate 1\)$/m);
});
