// Keyless test for cookbook 47. Run: node --test examples/cookbook/47-research-review-society/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { scriptedModel, withCallBudget } from "@omega/core/testing";
import { createWorker, memberTurn, PLAN, RESEARCH_ARTIFACT, runResearchReview } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const REVIEW = "REVIEW: 3 of 3 facts supported; each cites a source.";
const systemOf = (request) => request.messages.find((message) => message.role === "system").content;
const inputOf = (request) => request.messages.find((message) => message.role === "user").content;

test("the researcher and the reviewer each run their own subtask, in dependency order", async () => {
  const worker = createWorker();
  const events = [];
  const result = await runResearchReview({ worker, onMemberEvent: (event) => events.push(event) });

  assert.equal(result.status, "completed");
  assert.equal(result.terminatedBy, undefined);
  assert.deepEqual(result.dispatchedSubtasks, PLAN.map(({ id, objective }) => ({ id, objective })));
  assert.deepEqual(result.subtaskExecution, [
    { subtaskId: "research", dependsOn: [], assignee: "ana", state: "done", attempts: 1 },
    { subtaskId: "review", dependsOn: ["research"], assignee: "cy", state: "done", attempts: 1 }
  ]);
  assert.deepEqual(events.map((event) => [event.kind, event.subtaskId, event.memberId]), [
    ["member.assigned", "research", "ana"],
    ["member.delta", "research", "ana"],
    ["member.completed", "research", "ana"],
    ["member.assigned", "review", "cy"],
    ["member.delta", "review", "cy"],
    ["member.completed", "review", "cy"]
  ]);

  // Two worker calls, one per subtask, each framed as that member doing that subtask.
  assert.equal(worker.calls, 2);
  assert.match(systemOf(worker.requests[0]), /^You are agent ana\. Complete subtask research: Gather three facts/);
  assert.match(systemOf(worker.requests[1]), /^You are agent cy\. Complete subtask review: Review the research findings/);
});

test("the reviewer is handed the research artifact; the researcher is handed only its own contract", async () => {
  const worker = createWorker();
  await runResearchReview({ worker });
  const [research, review] = worker.requests.map(inputOf);

  assert.equal(
    research,
    `${PLAN[0].objective}\n\nSubtask contract:\nid: research\nrole: explore\nsuccessCriterion: ${PLAN[0].successCriterion}\ndependsOn: (none)`
  );
  assert.ok(review.includes(`dependsOn: research\n\nPrior completed subtask artifacts:\nDependency research artifact:\n${RESEARCH_ARTIFACT}`));
  // The same artifact arrives a second time, through the society's shared memory. Society learning is on by
  // default, so the recall starts with the specialization flag it wrote for cy after the research wave.
  assert.ok(review.endsWith(`Shared memory recall:\nsociety specialization flag cy: focus on review ${RESEARCH_ARTIFACT}`));
});

test("the merged artifact is the two members' artifacts, in plan order", async () => {
  const result = await runResearchReview();
  assert.equal(result.mergedArtifact, `${RESEARCH_ARTIFACT}\n---\n${REVIEW}`);
});

test("the review is computed from what the researcher produced", async () => {
  const unsourced = RESEARCH_ARTIFACT.replace(" [sqlite.org/c3ref/busy_timeout.html]", "");
  const worker = createWorker({ turns: [() => ({ content: unsourced }), memberTurn] });
  const result = await runResearchReview({ worker });

  assert.equal(result.status, "completed");
  assert.equal(result.mergedArtifact.split("\n---\n")[1], "REVIEW: 2 of 3 facts supported; unsupported: 3)");
});

test("a failed research subtask fails the society: the review never runs and nothing is merged", async () => {
  const worker = scriptedModel({ id: "scripted-members", turns: [new Error("429 rate limited")] });
  const events = [];
  const result = await runResearchReview({ worker, onMemberEvent: (event) => events.push(event) });

  assert.equal(result.status, "failed");
  assert.equal(worker.calls, 1);
  assert.deepEqual(result.subtaskExecution.map(({ subtaskId, state, attempts }) => [subtaskId, state, attempts]), [
    ["research", "failed", 1],
    ["review", "failed", 0]
  ]);
  assert.equal(result.mergedArtifact, "");
  const completed = events.find((event) => event.kind === "member.completed");
  assert.equal(completed.ok, false);
  assert.equal(completed.summary, "worker-error:research:ana:429 rate limited");
});

test("with maxPeerRounds 1 each draft goes to the other member, and the owner revises with the reply before the subtask settles", async () => {
  const REVISED = `${RESEARCH_ARTIFACT}\n(Checked against cy's review.)`;
  const worker = scriptedModel({
    id: "scripted-members",
    turns: [memberTurn, () => "Fact 3 should name the timeout's unit.", () => REVISED, memberTurn, () => "Agreed.", () => `${REVIEW} Confirmed with ana.`]
  });
  const result = await runResearchReview({ worker, maxPeerRounds: 1 });

  assert.equal(result.status, "completed");
  assert.equal(worker.calls, 6);
  assert.deepEqual(worker.requests.map(systemOf).map((text) => text.slice(0, 50)), [
    "You are agent ana. Complete subtask research: Gath",
    "You are agent cy. Respond to peer negotiation from",
    "You are agent ana. Complete subtask research: Gath",
    "You are agent cy. Complete subtask review: Review ",
    "You are agent ana. Respond to peer negotiation fro",
    "You are agent cy. Complete subtask review: Review "
  ]);
  // The peer gets the draft with the question; the owner's revision gets the draft and the reply.
  assert.ok(inputOf(worker.requests[1]).startsWith("Can you validate my approach for subtask research? The subtask: Gather three facts"));
  assert.ok(inputOf(worker.requests[1]).includes(`MY DRAFT:\n${RESEARCH_ARTIFACT}`));
  assert.ok(inputOf(worker.requests[2]).includes("REVIEW FROM cy:\nFact 3 should name the timeout's unit."));
  // The revision is the subtask's artifact: the reviewer reads it, and it is merged.
  assert.ok(inputOf(worker.requests[3]).includes("(Checked against cy's review.)"));
  assert.equal(result.mergedArtifact, `${REVISED}\n---\n${REVIEW} Confirmed with ana.`);
});

test("with maxPeerRounds 2 each subtask gets two review rounds; with two members both go to the other one", async () => {
  const worker = scriptedModel({
    id: "scripted-members",
    turns: [
      memberTurn, () => "peer reply 1", () => `${RESEARCH_ARTIFACT}\nrev 1`, () => "peer reply 2", () => `${RESEARCH_ARTIFACT}\nrev 2`,
      memberTurn, () => "peer reply 3", () => `${REVIEW} rev 1`, () => "peer reply 4", () => `${REVIEW} rev 2`
    ]
  });
  const result = await runResearchReview({ worker, maxPeerRounds: 2 });

  assert.equal(result.status, "completed");
  assert.equal(worker.calls, 10);
  assert.deepEqual(worker.requests.map(systemOf).map((text) => text.slice(0, 40)), [
    "You are agent ana. Complete subtask rese",
    "You are agent cy. Respond to peer negoti",
    "You are agent ana. Complete subtask rese",
    "You are agent cy. Respond to peer negoti",
    "You are agent ana. Complete subtask rese",
    "You are agent cy. Complete subtask revie",
    "You are agent ana. Respond to peer negot",
    "You are agent cy. Complete subtask revie",
    "You are agent ana. Respond to peer negot",
    "You are agent cy. Complete subtask revie"
  ]);
  // Round 2 reviews the round-1 revision.
  assert.ok(inputOf(worker.requests[3]).startsWith("Can you validate my approach for subtask research (peer round 2)?"));
  assert.ok(inputOf(worker.requests[3]).includes("rev 1"));
  assert.equal(result.mergedArtifact, `${RESEARCH_ARTIFACT}\nrev 2\n---\n${REVIEW} rev 2`);
});

test("both receipts agree with the completed run: each lane is a contribution and the run records its acceptance", async () => {
  const result = await runResearchReview();

  assert.equal(result.status, "completed");
  assert.equal(result.orchestrationReceipt.status, "ready");
  const gates = Object.fromEntries(result.orchestrationReceipt.gates.map((gate) => [gate.phase, gate.status]));
  assert.equal(gates.synchronize, "passed");
  assert.equal(gates.integrate, "passed");
  assert.equal(result.societyReceiptBundle.traceId, result.trace.id);
  assert.deepEqual([result.societyReceiptBundle.readyCount, result.societyReceiptBundle.blockedCount], [1, 0]);
  const decision = result.trace.events.find((event) => event.decision !== undefined)?.decision;
  assert.equal(decision?.status, "approved");
  assert.equal(decision?.participantCount, 2);
});

test("live-mode wiring: a worker behind the live call budget (withCallBudget) runs the same society in two calls", async () => {
  // In live mode createWorker() returns withCallBudget(<Vertex provider>, { maxCalls: 2 }). This wraps the
  // scripted worker the same way, so the society is shown to work with that object, with no model call.
  delete process.env.OMEGA_LIVE_SPEND_LOG;
  const worker = withCallBudget(scriptedModel({ id: "scripted-members", turns: [memberTurn, memberTurn] }), { maxCalls: 2 });
  const result = await runResearchReview({ worker });

  assert.equal(result.status, "completed");
  assert.equal(worker.calls, 2);
  assert.deepEqual(result.subtaskExecution.map(({ subtaskId, assignee, state }) => [subtaskId, assignee, state]), [
    ["research", "ana", "done"],
    ["review", "cy", "done"]
  ]);
  assert.equal(result.mergedArtifact, `${RESEARCH_ARTIFACT}\n---\n${REVIEW}`);
});

test("node examples/cookbook/47-research-review-society/index.mjs prints the assignments and the merged artifact", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^subtask research: ana done \(attempts 1\)$/m);
  assert.match(run.stdout, /^subtask review: cy done \(attempts 1\)$/m);
  assert.match(run.stdout, /^status: completed$/m);
  assert.match(run.stdout, /^---\nREVIEW: 3 of 3 facts supported; each cites a source\.$/m);
});
