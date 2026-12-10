// What `runtime` and `agent` do: the runtime runs every case and records the trace; a sink that
// cannot list fails the trace-reading judges instead of passing them on an empty trace.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EvalRunner, OmegaRuntime, agent, evalSuite } from "@omega/core";
import { main } from "./runner.ts";

test("a listable sink lets trace judges score; an export-only sink fails them", async () => {
  const { listed, blind, recorded, exported } = await main();
  // The echo model repeats the input, so the output judge passes on both runtimes.
  const judges = (result: typeof listed) =>
    Object.fromEntries(result.caseResults[0]!.judgeResults.map((judge) => [judge.id, judge.passed]));
  assert.deepEqual(judges(listed), { "expected-output": true, "no-failure": true });
  assert.equal(listed.passed, true);
  // The same suite on a sink with no list(): the trace judge fails with a reason, and so does the case.
  assert.deepEqual(judges(blind), { "expected-output": true, "no-failure": false });
  const traceJudge = blind.caseResults[0]!.judgeResults.find((judge) => judge.id === "no-failure");
  assert.match(traceJudge!.reason, /^trace unavailable/);
  assert.equal(blind.passed, false);
  assert.deepEqual(blind.caseResults[0]!.traceEvents, []);
  // Both sinks received the run's events and the eval's own events.
  for (const events of [recorded, exported]) {
    const kinds = events.map((event) => event.kind);
    assert.ok(kinds.includes("eval.suite.started") && kinds.includes("eval.case.finished"));
    assert.ok(kinds.includes("run.started"));
  }
});

test("the agent is the one that runs every case, each in its own session", async () => {
  const { listed, recorded } = await main();
  const [only] = listed.caseResults;
  assert.equal(only!.output.agentId, "desk");
  const started = recorded.find((event) => event.kind === "eval.suite.started");
  assert.equal(started?.data["agentId"], "desk");
  const run = recorded.find((event) => event.kind === "run.started");
  assert.equal(run?.data["sessionId"] ?? only!.output.sessionId, "eval-desk-order");
});

test("the agent's model must be one the runtime has: a runtime with no such provider throws", async () => {
  const other = agent({ name: "Other", instructions: "x", model: "openai:gpt-4o-mini" });
  const suite = evalSuite({ name: "S", cases: [{ input: "hi" }] });
  await assert.rejects(new EvalRunner({ runtime: new OmegaRuntime(), agent: other.spec }).runSuite(suite));
});
