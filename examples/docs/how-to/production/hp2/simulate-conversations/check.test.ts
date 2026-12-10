// Tests "Simulate conversations": the output block (the follow-up fails without session memory and
// passes with it), what the model was sent on each turn, the JSON result, and the exit codes.
// Every command is the built CLI; the model is a stand-in OpenAI-compatible endpoint on 127.0.0.1.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SCRIPT, main, withOrderModel, withoutMemory } from "./check.ts";

const SIMULATE = ["simulate", "--spec", "omega.agent.json", "--scenario", "omega.simulation.json",
  "--provider", "chat-completions", "--provider-id", "openai:gpt-4o-mini"];

type SimulationJson = {
  passed: boolean;
  sessionId: string;
  turns: { id: string; passed: boolean; output: string; runId: string; judges: { id: string; passed: boolean; reason: string }[] }[];
};

test("check that it works: without memory the follow-up forgets the order; with it, both turns pass", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, runs } = await main();
  assert.deepEqual(runs.map((run) => run.exit), [1, 0]);
  assert.deepEqual(lines, [
    "$ bash simulate.sh   # with the memory block removed from the spec",
    "Simulation: late-order",
    "Provider: openai:gpt-4o-mini",
    "Spec: omega.agent.json",
    "Scenario: omega.simulation.json",
    "Result: failed (1/2 turns, score 0.833)",
    "",
    "- where-is-it: passed score=1.000 trace=<trace id>",
    "- follow-up: failed score=0.667 trace=<trace id>; failed: remembers-order",
    "(exit 1)",
    "$ bash simulate.sh",
    "Simulation: late-order",
    "Provider: openai:gpt-4o-mini",
    "Spec: omega.agent.json",
    "Scenario: omega.simulation.json",
    "Result: passed (2/2 turns, score 1.000)",
    "",
    "- where-is-it: passed score=1.000 trace=<trace id>",
    "- follow-up: passed score=1.000 trace=<trace id>",
    "(exit 0)"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("step 2: each turn is its own run in one session; the follow-up sees turn 1 only through memory", async () => {
  await withOrderModel(async (project, env, requests) => {
    const run = await project.omega([...SIMULATE, "--json"], env);
    assert.equal(run.exit, 0, run.stderr);
    const result = JSON.parse(run.stdout) as SimulationJson;
    assert.match(result.sessionId, /^simulation-late-order-session_/);
    assert.equal(new Set(result.turns.map((turn) => turn.runId)).size, 2, "one run per turn");
    assert.equal(requests.length, 2);
    const [first, second] = requests;
    assert.deepEqual(second!.users, ["And if it still hasn't arrived by Friday?"], "no history is sent");
    assert.doesNotMatch(first!.system, /A-100/);
    assert.match(second!.system, /Where is my order A-100\?/, "turn 1's input, recalled into the system prompt");
    for (const request of requests) {
      assert.doesNotMatch(request.system, /Busy customer|terse/, "the persona is not sent to the model");
    }
  });
});

test("step 2: without the memory block, turn 2 reaches the model with nothing from turn 1", async () => {
  await withOrderModel(async (project, env, requests) => {
    withoutMemory(project);
    const run = await project.omega([...SIMULATE, "--json"], env);
    assert.equal(run.exit, 1);
    assert.doesNotMatch(requests[1]!.system, /A-100/);
    const result = JSON.parse(run.stdout) as SimulationJson;
    const followUp = result.turns.find((turn) => turn.id === "follow-up")!;
    assert.equal(followUp.output, "If your order has not arrived by Friday, we will refund it in full.");
    assert.deepEqual(followUp.judges.map((judge) => [judge.id, judge.passed]), [
      ["no-run-failure", true],
      ["remembers-order", false],
      ["offers-refund", true]
    ]);
  });
});

test("if something goes wrong: a scenario with no turns is refused before any model call", async () => {
  await withOrderModel(async (project, env, requests) => {
    project.write("omega.simulation.json", JSON.stringify({ id: "empty", turns: [] }));
    const run = await project.omega(SIMULATE, env);
    assert.equal(run.exit, 1);
    assert.match(run.stderr, /SimulationScenario requires at least one turn\./);
    assert.equal(requests.length, 0);
  });
});

test("the script the steps include is the one CI runs", () => {
  assert.ok(readFileSync(SCRIPT, "utf8").includes(
    "omega simulate --spec omega.agent.json --scenario omega.simulation.json \\\n" +
    "  --provider chat-completions --provider-id openai:gpt-4o-mini\n"));
});
