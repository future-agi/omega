// Review research with a society, live: the page's roles, candidates and plan, with a real model as
// the worker provider. The researcher's facts come from the model; the reviewer marks each one.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/multi-agent/hma1/review-research-with-a-society.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMockDecompositionProvider, runSociety } from "@omega/core";
import { liveLog, liveModel } from "../../../_shared/live-model.ts";
import { candidates, plan, roles } from "./review-research-with-a-society.ts";

const live = liveModel();

test("both members run on a real model and the society merges their work", { skip: live.skip }, async () => {
  const result = await runSociety("Research how SQLite handles concurrent writers, then review", candidates, { societyId: "sqlite-research" }, {
    roles,
    decompositionProvider: createMockDecompositionProvider(plan),
    workerProvider: live.provider!,
    maxPeerRounds: 0,
    termination: { maxWallClockMs: 300_000 }
  });
  liveLog(`model: ${live.label}`);
  for (const run of result.subtaskExecution ?? []) liveLog(`${run.subtaskId}: ${run.assignee} ${run.state} (attempts ${run.attempts})`);
  liveLog(`status: ${result.status}`);
  liveLog(String(result.mergedArtifact ?? "").slice(0, 500));
  assert.deepEqual((result.subtaskExecution ?? []).map((run) => run.subtaskId), ["research", "review"]);
  assert.ok(String(result.mergedArtifact ?? "").length > 0);
});
