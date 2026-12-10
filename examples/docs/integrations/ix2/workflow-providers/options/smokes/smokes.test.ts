// The four smokes pass on the example workflows and return their records; a smoke on a workflow
// that waits, without a resume, throws.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runOmegaGraphWorkflowRuntimeSessionCommunicationSmoke } from "@omega/workflow-graph-provider";
import { releaseNotes } from "../../serve-a-graph.ts";
import { main } from "./smokes.ts";

test("each smoke returns its records", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { local, resumed, session } = await main();
  assert.equal(local.registryPayloadValidated, true);
  assert.ok(resumed.resumePoll, "the resume smoke also polls the resumed job");
  assert.equal(session.nativeRuntimeSession !== undefined, true);
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "local smoke: dispatch succeeded, poll succeeded",
    "graph smoke: dispatch succeeded",
    "resume smoke: waiting then succeeded",
    "session smoke: eval passed true"
  ]);
});

test("the session smoke throws on a workflow that stops at an approval", async () => {
  await assert.rejects(
    () => runOmegaGraphWorkflowRuntimeSessionCommunicationSmoke({ workflow: releaseNotes }),
    /^Error: Graph workflow runtime-session communication smoke failed: /
  );
});
