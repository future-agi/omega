// The smallest society: ana wins the researcher role and runs the explore subtask, cy the reviewer
// role and the review; the review depends on the research, runs second and is handed its artifact.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./smallest-example.ts";
import { RECORDED } from "./smallest-example-output.ts";

test("each subtask runs on the member whose role fits it, in dependency order", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);

  assert.equal(result.status, "completed");
  assert.deepEqual(
    result.subtaskExecution?.map((run) => [run.subtaskId, run.assignee, run.state]),
    [["research", "ana", "done"], ["review", "cy", "done"]]
  );
  assert.equal(requests.length, 2, "one model call per subtask with maxPeerRounds: 0");
  assert.equal(requests[0]!.view.tools.length, 0, "members built from workerProvider have no tools");
  assert.match(requests[1]!.view.messages[0]!.text, /Prior completed subtask artifacts:/);
  assert.equal(result.mergedArtifact.split("\n---\n").length, 2);
  assert.equal(log.mock.calls[0]?.arguments[0], "research: ana done (attempts 1)");
});
