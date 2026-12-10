// `agents` supplies the agents a bare workflow graph names; `maxSupersteps` fails a run that needs more.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./workflow.ts";

test("agents and maxSupersteps change the workflow run each case scores", async () => {
  const { bundled, graphOnly, withAgents, capped } = await main();
  const run = (result: typeof bundled) => result.caseResults[0]!.output;

  // defineWorkflow carries its agents, so the app needs none registered.
  assert.equal(bundled.passed, true);
  assert.equal(run(bundled).supersteps, 4);

  // The bare graph names agents the app does not know: the step fails and so does the case.
  assert.equal(graphOnly.passed, false);
  assert.deepEqual(run(graphOnly).output, { error: "Workflow node draft references unknown agent: writer" });

  // Passing them as `agents` makes the same graph runnable.
  assert.equal(withAgents.passed, true);
  assert.deepEqual(withAgents.caseResults[0]!.judgeResults.map((judge) => judge.passed), [true, true]);

  // Four sequential steps need four supersteps; a cap of 2 fails the run, and every judge sees it.
  assert.equal(capped.passed, false);
  assert.equal(run(capped).status, "failed");
  assert.deepEqual(run(capped).output, { error: "Workflow exceeded max supersteps: 2" });
});
