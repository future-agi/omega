// What each OmegaAppProofPlan field does to `app.prove`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, echoModel } from "@omega/core";
import { main } from "./plan.ts";

test("everything runs; failFast stops at the first failure; agentId picks the agent", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { everything, failFast, triage } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["everything: passed false, stoppedEarly false; ran 2 eval, 1 workflow, 1 simulation"],
    ["failFast: passed false, stoppedEarly true; ran 1 eval, 0 workflow, 0 simulation"],
    ["triage: passed true, stoppedEarly false; ran 1 eval, 0 workflow, 0 simulation"]
  ]);
  // Without failFast every suite runs after a failure; the proof fails because one suite did.
  assert.deepEqual(everything.evalResults.map((r) => r.passed), [false, true]);
  assert.deepEqual([everything.workflowEvalResults[0]!.passed, everything.simulationResults[0]!.passed], [true, true]);
  // With failFast, what did not run is not in the summary, and the requested counts still are.
  assert.deepEqual(
    [failFast.summary.requestedEvalSuites, failFast.summary.requestedWorkflowEvalSuites, failFast.summary.requestedSimulations],
    [2, 1, 1]
  );
  // metadata rides on the proof as given.
  assert.deepEqual(everything.metadata, { release: "2.1.0" });
  // agentId runs every eval case and simulation turn on that agent; without it, the default agent.
  assert.equal(triage.evalResults[0]!.caseResults[0]!.output.agentId, "triage");
  assert.equal(everything.evalResults[1]!.caseResults[0]!.output.agentId, "summarizer");
});

test("an empty plan and an unknown agent throw", async () => {
  const app = createOmega({
    providers: [echoModel()],
    agents: [agent({ name: "Summarizer", instructions: "Summarize it.", model: "echo" })]
  });
  await assert.rejects(
    app.prove({}),
    /OmegaApp\.prove requires at least one eval suite, workflow eval suite, or simulation scenario\./
  );
  await assert.rejects(
    app.prove({ agentId: "nobody", evals: [{ name: "x", cases: [{ input: "hi" }] }] }),
    /Unknown agent: nobody/
  );
});
