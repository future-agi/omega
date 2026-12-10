// The keyless test `omega hub check` runs: week one shows both mistakes, the learned rules are promoted,
// the brevity-only candidate is refused, and week two improves.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASE_INSTRUCTIONS, RULES, RUN_MAX_CALLS, classifyErrors, demo, p95, percentile95, propose, runModel, runWeek } from "./main.ts";

test("week one makes both kinds of mistake with the base instructions", async () => {
  const week = await runWeek(BASE_INSTRUCTIONS);
  assert.equal(week.filter((entry) => entry.correct).length, 0);
  assert.ok(week.every((entry) => entry.errors.includes("metrics-timeout")));
});

test("the learned candidate carries both rules and the gate keeps only it", async () => {
  const { decisions, week2, week } = await demo();
  assert.ok(propose(week)[0]!.instructions.includes(RULES.window) && propose(week)[0]!.instructions.includes(RULES.measure));
  assert.deepEqual(decisions.map((entry) => [entry.name, entry.promoted]), [["learned rules", true], ["be brief", false]]);
  assert.equal(week2.filter((entry) => entry.correct).length, 3);
  assert.equal(percentile95([1, 2, 3, 4, 5]), 5);
});

// Seen live (lane L1, 10-13, gpt-4o-mini): the analyst called p95 before fetch_latency, with samples "[]" or
// "latency_samples". p95 returned {"p95": null} as a success and the run was graded "ok", so the learner saw no
// mistake and no candidate could ever be promoted.
test("p95 refuses samples that are not the numbers fetch_latency returned", async () => {
  const run = (samples: string) => Promise.resolve().then(() => p95.execute({ service: "checkout", samples }, {} as never));
  await assert.rejects(run("[]"), /fetch_latency/);
  await assert.rejects(run("latency_samples"), /fetch_latency/);
  await assert.rejects(run(""), /fetch_latency/);
  assert.deepEqual(await run("1,2,3,4,5"), { p95: 5 });
  assert.deepEqual(await run("[1, 2, 3, 4, 5]"), { p95: 5 });
});

test("a run whose only p95 calls failed is a bad-samples mistake, and the learner proposes fetching first", () => {
  assert.deepEqual(classifyErrors([{ name: "p95", ok: false, error: "p95 needs the samples fetch_latency returned" }]), ["bad-samples"]);
  assert.deepEqual(classifyErrors([{ name: "p95", ok: false, error: "x" }, { name: "fetch_latency", ok: true }, { name: "p95", ok: true }]), []);
  assert.deepEqual(classifyErrors([{ name: "fetch_latency", ok: false, error: "The metrics API timed out on window 1h." }]), ["metrics-timeout"]);
  assert.deepEqual(classifyErrors([{ name: "fetch_latency", ok: true }]), ["unmeasured-percentile"]);
  const question = { service: "checkout", text: "What was p95 latency for checkout?" };
  const [learned] = propose([{ question, answer: "not available", correct: false, errors: ["bad-samples"] }]);
  assert.ok(learned!.instructions.includes(RULES.fetchFirst), learned!.instructions);
});

// Seen live (lane L1, 10-13): the run made 66 model calls while the manifest and README promised at most 60,
// because every question built its own model and so its own 60-call budget.
test("one model, and so one call budget, serves every question of a run", async () => {
  const { week, week2, decisions } = await demo();
  const questions = week.length + week2.length + decisions.length * 6; // week 1, two held-out runs per candidate, week 2
  assert.equal(questions, 18);
  assert.equal(RUN_MAX_CALLS, questions * 6, "the cap is the run's own bound: 18 questions of at most 6 turns");
  // Every model call of the run went through the run's one model: the scripted analyst makes 2 or 3 calls a question.
  assert.ok(runModel().calls >= questions * 2 && runModel().calls <= questions * 3, String(runModel().calls));
  const before = runModel();
  await demo();
  assert.notEqual(runModel(), before, "each run starts with a fresh budget");
});
