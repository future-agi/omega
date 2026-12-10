// Tests "Run an experiment": the output block (the script scores three versions and proposes the
// winner), what each version was scored on, the margin, and a variants file with no scores.
// Every command is the built CLI; the model is a stand-in OpenAI-compatible endpoint on 127.0.0.1.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SCRIPT, main, withReturnsModel } from "./check.ts";

test("check that it works: photo-rule wins and is proposed, with current as the rollback", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, run } = await main();
  assert.equal(run.exit, 0, run.stderr);
  assert.deepEqual(lines, [
    "$ bash experiment.sh",
    "experiment <experiment id> (goal: Answer returns questions the way support needs)",
    "  variants evaluated: 2",
    "  baseline score: 0.889",
    "",
    "  variant [photo-rule] score=1 passed=true (score read from descriptor.score = 1)",
    "  variant [short-policy] score=0.833 passed=true (score read from descriptor.score = 0.833)",
    "",
    "  winner: photo-rule (score=1, improvement=+0.111)",
    "",
    "  RETAIN PROPOSAL <proposal id>",
    "    winner: photo-rule",
    "    winnerScore: 1",
    "    improvement: +0.111",
    "    rollbackRef: current",
    "    applied: false",
    "(exit 0)",
    '.omega/experiment/baseline.json: {"id":"current","descriptor":{"score":0.889,"spec":"specs/current.agent.json"}}',
    '.omega/experiment/variants.json: [{"id":"photo-rule","descriptor":{"score":1,"spec":"specs/photo-rule.agent.json"}}, {"id":"short-policy","descriptor":{"score":0.833,"spec":"specs/short-policy.agent.json"}}]'
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("step 2: every version runs every case on the one model, with its own instructions", async () => {
  await withReturnsModel(async (project, env, requests) => {
    const run = await project.bash("bash experiment.sh", env);
    assert.equal(run.exit, 0, run.stderr);
    assert.equal(requests.length, 9, "three versions, three cases each");
    const systems = [...new Set(requests.map((request) => request.system))];
    assert.equal(systems.length, 3);
    for (const version of ["current", "photo-rule", "short-policy"]) {
      const spec = project.readJson<{ instructions: string }>(`specs/${version}.agent.json`);
      assert.ok(systems.some((system) => system.includes(spec.instructions)), version);
      const result = project.readJson<{ score: number }>(`.omega/experiment/${version}.eval.json`);
      assert.equal(typeof result.score, "number");
    }
  });
});

test("step 4: with a margin of 0.2 the winner is still named, and no proposal is made", async () => {
  await withReturnsModel(async (project, env) => {
    project.write("experiment.sh", project.read("experiment.sh").replace("--baseline-margin 0.1", "--baseline-margin 0.2"));
    const run = await project.bash("bash experiment.sh", env);
    assert.equal(run.exit, 0);
    assert.match(run.stdout, /^ {2}winner: photo-rule \(score=1, improvement=\+0\.111\)$/m);
    assert.match(run.stdout, /^ {2}no retain proposal \(winner did not beat baseline by margin 0\.2\)$/m);
    assert.doesNotMatch(run.stdout, /RETAIN PROPOSAL/);
  });
});

test("step 4: --json carries the proposal the page describes", async () => {
  await withReturnsModel(async (project, env) => {
    await project.bash("bash experiment.sh", env);
    const run = await project.omega(["experiment", "run", "--goal", "g", "--variants", ".omega/experiment/variants.json",
      "--baseline", ".omega/experiment/baseline.json", "--baseline-margin", "0.1", "--json"]);
    const { outcome } = JSON.parse(run.stdout) as {
      outcome: { retainProposal: { winner: { descriptor: { spec: string } }; rollbackRef: string; applied: boolean } };
    };
    assert.deepEqual(
      [outcome.retainProposal.winner.descriptor.spec, outcome.retainProposal.rollbackRef, outcome.retainProposal.applied],
      ["specs/photo-rule.agent.json", "current", false]
    );
  });
});

test("if something goes wrong: a variant with no numeric score scores 0 and says so", async () => {
  await withReturnsModel(async (project) => {
    project.write("variants.json", JSON.stringify([{ id: "photo-rule", descriptor: { score: "1" } }]));
    const run = await project.omega(["experiment", "run", "--goal", "g", "--variants", "variants.json"]);
    assert.equal(run.exit, 0);
    assert.match(run.stdout, /variant \[photo-rule\] score=0 passed=false \(no score field: descriptor\.score is missing or not a number, so it scored 0\)/);
    assert.match(run.stdout, /no retain proposal \(winner did not beat baseline by margin 0\)/);
  });
});

test("if something goes wrong: an empty variants file is blocked and exits 1; a bad file exits 2", async () => {
  await withReturnsModel(async (project) => {
    project.write("empty.json", "[]");
    const empty = await project.omega(["experiment", "run", "--goal", "g", "--variants", "empty.json"]);
    assert.equal(empty.exit, 1);
    assert.match(empty.stdout, /^experiment BLOCKED: No variants supplied/m);
    project.write("object.json", "{}");
    const object = await project.omega(["experiment", "run", "--goal", "g", "--variants", "object.json"]);
    assert.equal(object.exit, 2);
    assert.match(object.stderr, /variants file 'object\.json' must contain a JSON array/);
  });
});

test("options: a variant's name labels it in the text output; its id is the tie-break and the rollback", async () => {
  await withReturnsModel(async (project) => {
    project.write("named.json", JSON.stringify([
      { id: "b", name: "Photo rule", descriptor: { score: 1 } },
      { id: "a", name: "Refund rule", descriptor: { score: 1 } }
    ]));
    project.write("base.json", JSON.stringify({ id: "current", name: "Today", descriptor: { score: 0.5 } }));
    const run = await project.omega(["experiment", "run", "--goal", "g", "--variants", "named.json", "--baseline", "base.json"]);
    assert.match(run.stdout, /^ {2}variant \[Photo rule\] score=1 /m);
    assert.match(run.stdout, /^ {2}winner: Refund rule \(score=1, improvement=\+0\.5\)$/m, "a tie goes to the lower id, a");
    assert.match(run.stdout, /^ {4}rollbackRef: current$/m);
  });
});

test("the script the steps include is the one CI runs", () => {
  assert.match(readFileSync(SCRIPT, "utf8"), /^set -euo pipefail$/m);
});
