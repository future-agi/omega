// `omega learn gate` on the held-out result files the page shows: exit 0 to promote, 1 to reject,
// 2 when a file is not named; --max-regressions relaxes the anti-forgetting rule.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as help, omega } from "./cli.ts";

const HOLDOUT = "examples/docs/production/self-improvement/holdout";
const gate = (candidate: string, ...flags: string[]) =>
  omega(["learn", "gate", "--baseline", `${HOLDOUT}/baseline.json`, "--candidate", `${HOLDOUT}/${candidate}`, ...flags]);

test("a candidate that fixes three and breaks none is promoted", () => {
  const run = gate("fixes-three.json");
  assert.equal(run.status, 0);
  assert.deepEqual(JSON.parse(run.stdout), {
    protocol: "omega-adaptation-promotion-gate/v0",
    gateId: "adaptation-promotion-74356c718ff4f119",
    decision: "promote",
    comparedTasks: 4,
    improved: 3,
    regressed: 0,
    netImprovement: 3
  });
});

test("a candidate that breaks a task that passed is rejected, unless --max-regressions allows it", () => {
  const rejected = gate("breaks-reset.json");
  assert.equal(rejected.status, 1);
  assert.equal(JSON.parse(rejected.stdout).decision, "reject");
  const allowed = gate("breaks-reset.json", "--max-regressions", "1");
  assert.equal(allowed.status, 0);
  assert.equal(JSON.parse(allowed.stdout).decision, "promote");
  const strict = gate("fixes-three.json", "--min-net-improvement", "4");
  assert.equal(strict.status, 1);
});

test("--json prints the whole gate record; a missing flag exits 2", () => {
  const full = JSON.parse(gate("breaks-reset.json", "--json").stdout);
  assert.deepEqual(full.regressed, ["reset"]);
  assert.match(full.reasons.join(" "), /1 regressions exceed the 0 allowed/);
  const missing = omega(["learn", "gate", "--baseline", `${HOLDOUT}/baseline.json`]);
  assert.equal(missing.status, 2);
  assert.match(missing.stdout, /--baseline <results.json> and --candidate <results.json> are required/);
});

test("the learn family lists cohort, export and gate; a missing dataset exits 2", async () => {
  const run = await help();
  assert.equal(run.status, 0);
  for (const verb of ["omega learn cohort", "omega learn export", "omega learn gate"]) assert.match(run.stdout, new RegExp(verb));
  const missing = omega(["learn", "cohort", "--dataset", `${HOLDOUT}/no-such-dataset.json`]);
  assert.equal(missing.status, 2);
  assert.match(missing.stdout, /cannot read dataset .*no-such-dataset\.json: file not found/);
  const usage = omega(["learn", "loop", "--help"]);
  assert.equal(usage.status, 0);
  assert.match(usage.stdout, /omega learn loop --dataset <store.json> --base-model <id> --candidate-model <id> --train-file <train.jsonl>/);
  // `--help` prints the loop's own page, every flag included, not the family's one-line pointer to it.
  assert.match(usage.stdout, /This command does not train the candidate/);
  const loop = omega(["learn", "loop", "help"]);
  assert.equal(loop.status, 0);
  assert.match(loop.stdout, /This command does not train the candidate/);
  assert.match(loop.stdout, /the loop refuses \(exit 2\) when a held-out row is in it/);
});
