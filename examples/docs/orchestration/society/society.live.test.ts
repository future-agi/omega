// The society page, live: the smallest example's society with real members, a society whose plan a
// real model writes, and a debate between real members. It checks what the page promises: each
// subtask runs on the member whose role fits it, a planner model's plan is run in waves, and a
// debate keeps the answer most members give.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/orchestration/society/society.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMockDecompositionProvider, runSociety } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";

const live = liveModel();

const roles = [
  { name: "researcher", description: "gathers facts from primary sources", required: true },
  { name: "reviewer", description: "checks claims for errors and gaps", required: true }
];
const candidates = [
  { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
  { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" }
];

test("real members run a fixed plan, the review after the research", { skip: live.skip }, async () => {
  const plan = [
    { id: "research", objective: "Find two facts about SQLite writers", role: "explore", dependsOn: [], successCriterion: "two facts, each with a source" },
    { id: "review", objective: "Check each fact", role: "review", dependsOn: ["research"], successCriterion: "every fact marked supported or not" }
  ];

  const result = await runSociety("Research SQLite writers and review the findings", candidates, { societyId: "sqlite-research" }, {
    roles,
    decompositionProvider: createMockDecompositionProvider(plan),
    workerProvider: live.provider!,
    maxPeerRounds: 0
  });

  const runs = (result.subtaskExecution ?? []).map((run) => `${run.subtaskId}: ${run.assignee} ${run.state}`);
  liveLog(`model: ${live.label}`);
  liveLog(`status: ${result.status}; ${runs.join("; ")}`);
  liveLog(`merged artifact: ${String(result.mergedArtifact).slice(0, 160).replace(/\s+/g, " ")}...`);
  assert.deepEqual(runs, ["research: ana done", "review: cy done"]);
  assert.ok(String(result.mergedArtifact).length > 0);
});

test("a real planner model writes the plan, and real members run it", { skip: live.skip }, async () => {
  const result = await runSociety("Compare SQLite and PostgreSQL for a small web app: research both, then review the comparison", candidates, { societyId: "db-choice" }, {
    roles,
    decompositionProvider: live.provider!,
    workerProvider: live.provider!,
    maxPeerRounds: 0
  });

  const runs = result.subtaskExecution ?? [];
  liveLog(`model: ${live.label}`);
  liveLog(`status: ${result.status}; ${runs.length} subtasks: ${runs.map((run) => `${run.subtaskId}(${run.assignee}, ${run.state})`).join(", ")}`);
  liveLog(`diagnostics: ${JSON.stringify(result.decompositionDiagnostics ?? null)}`);
  assert.ok(runs.length >= 2, "the plan has two or more subtasks");
  assert.ok(runs.every((run) => run.state === "done"), "every subtask is done");
});

test("a debate between real members keeps the answer most of them give", { skip: live.skip }, async () => {
  // Two different questions: a plan whose objectives are near-duplicates is replaced by fallback lanes.
  const questions = { times: ["What is 17 multiplied by 3?", "51"], plus: ["What is 40 plus 8?", "48"] } as const;
  const lanes = Object.entries(questions).map(([id, [question]]) => ({
    id,
    objective: `${question} Reply with the number only, no words.`,
    role: "explore",
    dependsOn: [],
    successCriterion: "a single number"
  }));

  const result = await runSociety("Answer two arithmetic questions", candidates, { societyId: "arithmetic" }, {
    roles,
    decompositionProvider: createMockDecompositionProvider(lanes),
    workerProvider: live.provider!,
    assignmentPolicy: "debate",
    debateFanOut: 2,
    debateRounds: 2,
    maxPeerRounds: 0
  });

  const debates = result.debates ?? [];
  liveLog(`model: ${live.label}`);
  for (const record of debates) {
    liveLog(`${record.subtaskId}: ${record.debaters.join("+")} over ${record.rounds.length} rounds kept ` +
      `${record.winner.memberId}'s answer (${record.winner.votes} of ${record.debaters.length} votes): ${JSON.stringify(record.winner.answer)}`);
  }
  assert.deepEqual(result.decompositionDiagnostics ?? [], [], "the plan's own lanes ran");
  assert.deepEqual(debates.map((record) => record.subtaskId), ["times", "plus"]);
  for (const record of debates) {
    assert.equal(record.rounds.length, 2);
    assert.equal(record.debaters.length, 2);
    assert.equal(record.decidedBy, "vote");
    const expected = questions[record.subtaskId as keyof typeof questions][1];
    assert.equal(record.winner.answer.trim(), expected);
    assert.equal(record.winner.votes, 2, "both members gave the same number");
  }
});
