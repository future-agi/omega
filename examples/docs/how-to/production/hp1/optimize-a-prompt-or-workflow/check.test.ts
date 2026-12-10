// Tests "Optimize a prompt or workflow": the optimizer's choice (the page's output block), what the
// model was shown for each candidate, keeping the winner, and how the constraints decide. Every
// command is the built CLI; the model is a stand-in OpenAI-compatible endpoint on 127.0.0.1.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PROVIDER_FLAGS, main, outcomeLines, withBillingModel } from "./check.ts";

type Plan = { constraints: Record<string, unknown>; evalSuites: string[]; candidates: { id: string; spec?: string }[] };
/** What `omega optimize --json` prints: the optimization summary. */
type Summary = {
  accepted: boolean;
  selectedCandidateId: string;
  candidates: { id: string; score: number; passed: boolean }[];
};

test("check that it works: the candidate with both rules is selected and written out", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, run } = await main();
  assert.equal(run.exit, 0, run.stderr);
  assert.deepEqual(lines, [
    "Provider: openai:gpt-4o-mini",
    "Plan: omega.optimize.json",
    "Accepted: yes",
    "Selected: refund-and-escalation score=1.000",
    "Baseline: current score=0.333",
    "Selected spec: selected.agent.json",
    "",
    "- current: failed score=0.333; violations: score 0.333 below minScore 1.000; failed eval suites 1 above maxFailedSuites 0; all eval suites and simulations must pass",
    "- refund-rule: failed score=0.667; violations: score 0.667 below minScore 1.000; failed eval suites 1 above maxFailedSuites 0; all eval suites and simulations must pass",
    "- refund-and-escalation: passed score=1.000",
    "(exit 0)",
    "selected.agent.json instructions: Refunds: within 30 days. Escalate to a human when asked for a person.",
    "improved: omega.eval.json score 0.333 -> 1.000 (current -> refund-and-escalation)",
    "gate: omega optimize constraints pass (refund-and-escalation passed, score 1.000 >= minScore 1.000, +0.667 >= minImprovement 0.100, exit 0)",
    "rollback: git revert HEAD (the commit that copied selected.agent.json to omega.agent.json) -> restores baseline candidate current (score 0.333)"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
  log.mock.restore();
  // The output ends with what improved, the gate that decided and how to roll back; show them in the runner's log.
  const closing = lines.slice(-3);
  assert.deepEqual(closing.map((line) => line.split(":")[0]), ["improved", "gate", "rollback"]);
  process.stdout.write(`${closing.join("\n")}\n`);
});

test("closing lines: when no candidate clears the bar they say refuse and that nothing improved", async () => {
  await withBillingModel(async (project, env) => {
    const plan = JSON.parse(readFileSync(join(project.dir, "omega.optimize.json"), "utf8")) as Plan;
    const strictPlan = { ...plan, constraints: { ...plan.constraints, minImprovement: 0.8 } };
    project.write("strict.optimize.json", JSON.stringify(strictPlan));
    const strict = await project.omega(["optimize", "--plan", "strict.optimize.json", ...PROVIDER_FLAGS], env);
    assert.equal(strict.exit, 1);
    assert.deepEqual(outcomeLines(strict.stdout, strictPlan, strict.exit), [
      "improved: none, omega.eval.json score stays 0.333 on current, refused",
      "gate: omega optimize constraints refuse (no candidate passed with minScore 1.000 and +0.800 over current, exit 1)",
      "rollback: none needed, omega.agent.json is still baseline candidate current (score 0.333)"
    ]);
  });
});

test("step 3: every candidate runs every case on the one provider, with its own instructions", async () => {
  await withBillingModel(async (project, env, requests) => {
    const run = await project.omega(["optimize", "--plan", "omega.optimize.json", ...PROVIDER_FLAGS, "--json"], env);
    assert.equal(run.exit, 0, run.stderr);
    assert.equal(requests.length, 9, "three candidates, three cases each");
    assert.ok(requests.every((r) => r.model === "gpt-4o-mini" && r.authorization === "Bearer from-a-secret-store"));
    const systems = [...new Set(requests.map((r) => r.system))];
    assert.equal(systems.length, 3);
    assert.ok(systems[0]?.includes("Be brief and polite."), "the first candidate is the spec file");
    const result = JSON.parse(run.stdout) as Summary;
    assert.equal(result.accepted, true);
    assert.deepEqual(result.candidates.map((c) => [c.id, Number(c.score.toFixed(3))]),
      [["current", 0.333], ["refund-rule", 0.667], ["refund-and-escalation", 1]]);
  });
});

test("step 4: re-check the winner, then keep it as the spec", async () => {
  await withBillingModel(async (project, env) => {
    const optimized = await project.omega(["optimize", "--plan", "omega.optimize.json", "--selected-out", "selected.agent.json",
      ...PROVIDER_FLAGS], env);
    assert.equal(optimized.exit, 0);
    // Run exactly the page's block, without supplying an undisclosed errexit setting.
    const page = readFileSync(new URL("../../../../../../docs/public-docs/how-to/production/optimize-a-prompt-or-workflow.md", import.meta.url), "utf8");
    const section = page.split("### Check the winner, then keep it")[1]!;
    project.write("keep.sh", /```bash\n([\s\S]*?)\n```/.exec(section)![1]!);
    const kept = await project.bash(join(project.dir, "keep.sh"), [], env);
    assert.equal(kept.exit, 0, kept.stdout + kept.stderr);
    assert.match(kept.stdout, /^Result: passed \(3\/3 cases, score 1\.000\)$/m);
    const spec = JSON.parse(readFileSync(join(project.dir, "omega.agent.json"), "utf8")) as { instructions: string };
    assert.equal(spec.instructions, "Refunds: within 30 days. Escalate to a human when asked for a person.");
  });
});

test("constraints: with no qualifying candidate the first stays selected, and a failing first exits 1", async () => {
  await withBillingModel(async (project, env) => {
    const plan = JSON.parse(readFileSync(join(project.dir, "omega.optimize.json"), "utf8")) as Plan;
    // minImprovement 0.8: the winner gains 0.667 over the current spec, which is not enough.
    project.write("strict.optimize.json", JSON.stringify({ ...plan, constraints: { ...plan.constraints, minImprovement: 0.8 } }));
    const strict = await project.omega(["optimize", "--plan", "strict.optimize.json", ...PROVIDER_FLAGS, "--json"], env);
    assert.equal(strict.exit, 1);
    const kept = JSON.parse(strict.stdout) as Summary;
    assert.deepEqual([kept.accepted, kept.selectedCandidateId], [false, "current"]);
    // requireAllPassed false and minScore 0.5: refund-rule qualifies too, and the higher score still wins.
    project.write("loose.optimize.json", JSON.stringify({ ...plan, constraints: { minScore: 0.5, requireAllPassed: false, maxFailedSuites: 1 } }));
    const loose = await project.omega(["optimize", "--plan", "loose.optimize.json", ...PROVIDER_FLAGS, "--json"], env);
    assert.equal(loose.exit, 0);
    const result = JSON.parse(loose.stdout) as Summary;
    assert.deepEqual(result.candidates.map((c) => c.passed), [false, true, true]);
    assert.equal(result.selectedCandidateId, "refund-and-escalation");
  });
});

test("limit: without the provider flags every candidate runs on echo and scores the same", async () => {
  await withBillingModel(async (project) => {
    for (const file of ["omega.optimize.json", "omega.agent.json"]) {
      project.write(file, readFileSync(join(project.dir, file), "utf8").replaceAll("openai:gpt-4o-mini", "echo"));
    }
    const run = await project.omega(["optimize", "--plan", "omega.optimize.json", "--json"]);
    const result = JSON.parse(run.stdout) as Summary;
    assert.equal(new Set(result.candidates.map((c) => c.score)).size, 1, "echo repeats the input whatever the instructions");
    assert.equal(result.accepted, false);
  });
});

test("if something goes wrong: a candidate whose model is not the provider id stops the run", async () => {
  await withBillingModel(async (project, env, requests) => {
    const plan = readFileSync(join(project.dir, "omega.optimize.json"), "utf8");
    project.write("omega.optimize.json", plan.replace('"model": "openai:gpt-4o-mini"', '"model": "billing-model"'));
    const run = await project.omega(["optimize", "--plan", "omega.optimize.json", ...PROVIDER_FLAGS], env);
    assert.equal(run.exit, 1);
    assert.match(run.stdout + run.stderr, /No provider is registered for model 'billing-model'/);
    assert.ok(requests.length <= 3, "the run stops at the candidate whose model does not resolve");
  });
});
