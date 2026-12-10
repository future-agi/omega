// T0 RSIGOV: synthetic runners only, no provider, network, credential or live ledger.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { runPairedSocietyMutationEvaluation, scoreMutationEvalLedger } from "./society-mutation-evaluator.mjs";
import { scoreSocietyMutationEvaluation, promotionEvidenceFromSocietyMutationRows } from "./society-mutation-actuator.mjs";
import { SOCIETY_MUTATION_PROTOCOL } from "./society-mutation-queue.mjs";

function fixture(t) {
  const root = mkdtempSync(resolve(tmpdir(), "rsigov-eval-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let serial = 0;
  const runner = (body) => {
    const file = resolve(root, `runner-${serial++}.mjs`);
    writeFileSync(file, body);
    return file;
  };
  const passBody = [
    'import { appendFileSync } from "node:fs";',
    'const task = process.argv[process.argv.indexOf("--task") + 1];',
    'appendFileSync(process.env.OMEGA_ORG_LEDGER, JSON.stringify({benchmark: "arc", task, solved: true, oracle: "pass", fresh: true}) + "\\n");',
  ].join("\n");
  const good = runner(passBody);
  const run = (overrides = {}) => runPairedSocietyMutationEvaluation({
    plan: { id: "synthetic-plan", mutationId: "synthetic-mutation", pairedEval: { tasks: ["arc:t0"] } },
    parentRunnerScript: good,
    childRunnerScript: good,
    sourceProposal: { proposalId: "synthetic-source", syntaxOk: true },
    evalRoot: resolve(root, "evaluations"),
    env: {},
    timeoutMs: 5000,
    ...overrides,
  });
  return { root, runner, passBody, run };
}

test("RSIGOV-E01 valid paired synthetic runners produce covered equal scores", (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.parentScore, 1);
  assert.equal(result.childScore, 1);
  assert.equal(result.coverageOk, true);
  assert.equal(result.noRegression, true);
});

test("RSIGOV-E02 parent and child receive distinct brain and ledger paths", (t) => {
  const result = fixture(t).run();
  assert.notEqual(result.parentRuns[0].brain, result.childRuns[0].brain);
  assert.notEqual(result.parentRuns[0].ledger, result.childRuns[0].ledger);
  assert.notEqual(result.parentRuns[0].runRoot, result.childRuns[0].runRoot);
});

test("RSIGOV-E03 empty paired task envelope is rejected before executing runners", () => {
  assert.throws(() => runPairedSocietyMutationEvaluation({ plan: { pairedEval: { tasks: [] } } }), /at least one task/);
});

test("RSIGOV-E04 silent first-use child has no coverage", (t) => {
  const f = fixture(t);
  const result = f.run({ childRunnerScript: f.runner("process.exit(0);\n") });
  assert.equal(result.childCoverageOk, false);
  assert.equal(result.smokeOk, false);
  assert.equal(result.noRegression, false);
});

test("RSIGOV-E05 reused evalRoot cannot turn a silent child into covered success", (t) => {
  const f = fixture(t);
  assert.equal(f.run().noRegression, true);
  const result = f.run({ childRunnerScript: f.runner("process.exit(0);\n") });
  assert.equal(result.childCoverageOk, false, "prior invocation ledger is not current execution evidence");
  assert.equal(result.noRegression, false);
});

test("RSIGOV-E06 each invocation retains its own immutable evidence paths", (t) => {
  const f = fixture(t);
  const first = f.run();
  const priorBytes = readFileSync(first.childRuns[0].ledger, "utf8");
  const second = f.run();
  assert.notEqual(first.childRuns[0].ledger, second.childRuns[0].ledger, "same evalRoot must not reuse a ledger");
  assert.equal(readFileSync(first.childRuns[0].ledger, "utf8"), priorBytes);
});

test("RSIGOV-E07 signal-terminated child cannot pass after writing a ledger row", (t) => {
  const f = fixture(t);
  const result = f.run({ childRunnerScript: f.runner(f.passBody + '\nprocess.kill(process.pid, "SIGTERM");\n') });
  assert.notEqual(result.childRuns[0].exitCode, 0, "null process status must not be coerced to exit zero");
  assert.equal(result.childRuns[0].ok, false);
  assert.equal(result.smokeOk, false);
  assert.equal(result.noRegression, false);
});

test("RSIGOV-E08 nonzero child exit is refused even with complete ledger coverage", (t) => {
  const f = fixture(t);
  const result = f.run({ childRunnerScript: f.runner(f.passBody + "\nprocess.exit(7);\n") });
  assert.equal(result.childRuns[0].exitCode, 7);
  assert.equal(result.smokeOk, false);
  assert.equal(result.noRegression, false);
});

test("RSIGOV-E09 signal-terminated parent also holds paired no-regression", (t) => {
  const f = fixture(t);
  const result = f.run({ parentRunnerScript: f.runner(f.passBody + '\nprocess.kill(process.pid, "SIGTERM");\n') });
  assert.equal(result.parentOk, false);
  assert.equal(result.noRegression, false);
});

test("RSIGOV-E10 malformed current ledger provides no coverage", (t) => {
  const f = fixture(t);
  const child = f.runner('import { writeFileSync } from "node:fs"; writeFileSync(process.env.OMEGA_ORG_LEDGER, "{broken\\n");');
  const result = f.run({ childRunnerScript: child });
  assert.equal(result.childCoverageOk, false);
  assert.equal(result.noRegression, false);
});

test("RSIGOV-E11 ledger rows from another task do not satisfy requested coverage", () => {
  const result = scoreMutationEvalLedger([{ benchmark: "arc", task: "different", solved: true, oracle: "pass" }], { taskKeys: ["arc:t0"] });
  assert.equal(result.attempted, 0);
  assert.equal(result.score, 0);
});

test("RSIGOV-E12 repeated rows for one task count once with latest verdict", () => {
  const result = scoreMutationEvalLedger([
    { benchmark: "arc", task: "t0", solved: true, oracle: "pass" },
    { benchmark: "arc", task: "t0", solved: false, oracle: "fail" },
  ], { taskKeys: ["arc:t0"] });
  assert.equal(result.attempted, 1);
  assert.equal(result.pass, 0);
  assert.equal(result.fail, 1);
});

test("RSIGOV-E13 conflicting solved and oracle fields cannot earn a pass", () => {
  const result = scoreMutationEvalLedger([{ benchmark: "arc", task: "t0", solved: true, oracle: "fail" }]);
  assert.equal(result.pass, 0, "explicit oracle failure cannot be overridden by solved=true");
  assert.equal(result.score, 0);
  assert.ok(result.pass + result.fail + result.skip <= result.attempted);
});

test("RSIGOV-E14 positive oracle cannot override explicit unsolved evidence", () => {
  const result = scoreMutationEvalLedger([{ benchmark: "arc", task: "t0", solved: false, oracle: "pass" }]);
  assert.equal(result.pass, 0, "contradictory evidence must fail closed");
});

for (const [name, value] of [["null", null], ["empty-string", ""], ["undefined", undefined], ["boolean", false]]) {
  test(`RSIGOV-E15-${name} missing or nonnumeric parent evidence is not zero fitness`, () => {
    const result = scoreSocietyMutationEvaluation({
      plan: { id: "plan", pairedEval: { minDelta: 0 } },
      parentScore: value, childScore: 1, syntaxOk: true, smokeOk: true,
      noRegression: true, sourceProposalId: "source",
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.gateOk, false);
  });
}

test("RSIGOV-E16 valid zero parent score is not confused with missing evidence", () => {
  const result = scoreSocietyMutationEvaluation({
    plan: { id: "plan", pairedEval: { minDelta: 0 } },
    parentScore: 0, childScore: 1, syntaxOk: true, smokeOk: true,
    noRegression: true, sourceProposalId: "source",
  });
  assert.equal(result.status, "promotable");
});

test("RSIGOV-E17 missing source proposal stays rejected despite improved scores", () => {
  const result = scoreSocietyMutationEvaluation({ parentScore: 0, childScore: 1, syntaxOk: true, smokeOk: true, noRegression: true });
  assert.equal(result.status, "rejected");
});

const invalidScores = [
  ["absent", undefined], ["undefined", undefined], ["null", null], ["empty", ""],
  ["false", false], ["true", true], ["numeric-string", "0"],
  ["NaN", NaN], ["Infinity", Infinity], ["negative-Infinity", -Infinity],
];
function greenEnvelope() {
  return { parentScore: 0, childScore: 1, delta: 1, minDelta: 0,
    sourceProposalId: "source", sourceProposalOk: true, syntaxOk: true,
    smokeOk: true, noRegression: true, gateOk: true };
}
function historical(ev) {
  return promotionEvidenceFromSocietyMutationRows([{
    protocol: SOCIETY_MUTATION_PROTOCOL, id: "mutation", status: "promotable",
    evaluation: ev, pairedEvaluation: { coverageOk: true },
  }], { sourceProposalId: "source" });
}
for (const field of ["parentScore", "childScore"]) {
  for (const [name, value] of invalidScores) {
    test(`RSIGOV-E18-direct-${field}-${name} refuses malformed observed fitness`, () => {
      const ev = greenEnvelope();
      // With the other arm at zero even a falsely-coerced child can pass minDelta=0.
      ev.parentScore = 0; ev.childScore = 0;
      if (name === "absent") delete ev[field]; else ev[field] = value;
      const result = scoreSocietyMutationEvaluation({ ...ev, plan: { pairedEval: { minDelta: 0 } } });
      assert.equal(result.gateOk, false);
      assert.equal(result.status, "rejected");
    });
    test(`RSIGOV-E19-history-${field}-${name} refuses prewritten promotable booleans`, () => {
      const ev = greenEnvelope();
      if (name === "absent") delete ev[field]; else ev[field] = value;
      const result = historical(ev);
      assert.equal(result.found, true);
      assert.equal(result.usable, false);
    });
  }
}
for (const field of ["parentScore", "childScore"]) {
  test(`RSIGOV-E20-${field} genuine numeric zero is usable in both paths`, () => {
    const ev = { ...greenEnvelope(), parentScore: 0, childScore: 0, delta: 0 };
    assert.equal(scoreSocietyMutationEvaluation(ev).status, "promotable");
    const result = historical(ev);
    assert.equal(result.usable, true);
    assert.equal(result.beforeFitness, 0);
    assert.equal(result.afterFitness, 0);
  });
}
