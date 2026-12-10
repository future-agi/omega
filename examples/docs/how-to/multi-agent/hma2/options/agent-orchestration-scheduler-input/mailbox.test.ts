// A ready cycle appends one delegation per item to the mailbox session, the claimer claims and
// acknowledges them, the clock names the decision, and metadata lands on the receipt and the
// decision. Without a trace the cycle is gated; a session without its store throws.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryAgentMailboxStore, createAgentMailboxSession, createAgentOrchestrationScheduler } from "@omega/core";
import { finishedTrace, main, plan } from "./mailbox.ts";

const session = () => createAgentMailboxSession({
  objective: plan.objective,
  participants: [{ endpoint: { id: "agent:lead", kind: "human" }, role: "main" }]
});

test("a ready cycle dispatches each item into the session, and the claimer acknowledges them", async () => {
  const { cycle, deliveries } = await main();
  assert.equal(cycle.status, "dispatched");
  assert.deepEqual(cycle.decision?.dispatched.map((record) => record.workItemId), ["draft", "announce"]);
  assert.deepEqual(deliveries.map((delivery) => [delivery.message.intent, delivery.status]), [
    ["delegation", "acknowledged"],
    ["delegation", "acknowledged"]
  ]);
  assert.deepEqual(cycle.decision?.acknowledged, deliveries.map((delivery) => delivery.id));
});

test("the clock stamps the receipt first and names the decision last", async () => {
  const { cycle } = await main();
  assert.equal(cycle.orchestrationReceipt.generatedAt, "2026-09-25T11:00:00.000Z");
  assert.equal(cycle.decision?.dispatched[0]?.dispatchedAt, "2026-09-25T11:00:01.000Z");
  assert.equal(cycle.decision?.decisionId, "sched-decision-notes-20260925T110002000");
});

test("metadata goes on the receipt and on the decision", async () => {
  const { cycle } = await main();
  assert.deepEqual(cycle.orchestrationReceipt.metadata, { run: "nightly-42" });
  assert.deepEqual(cycle.decision?.metadata, { run: "nightly-42" });
});

test("without a trace, the cycle reads the plan's own events and is gated", async () => {
  const cycle = await createAgentOrchestrationScheduler({ plan }).runCycle();
  assert.equal(cycle.status, "gated");
  assert.equal(cycle.decision, undefined);
  assert.ok(cycle.gateBlockers.includes("work_unfinished:draft"));
});

test("without a claimer, deliveries stay queued; without a session, nothing is delivered", async () => {
  const mailboxStore = new InMemoryAgentMailboxStore();
  const mailboxSession = await mailboxStore.saveSession(session());
  const queued = await createAgentOrchestrationScheduler({ plan, trace: finishedTrace(), mailboxStore, mailboxSession })
    .runCycle();
  assert.deepEqual(queued.decision?.acknowledged, []);
  const listed = await mailboxStore.listDeliveries({ sessionId: mailboxSession.id });
  assert.deepEqual(listed.map((delivery) => delivery.status), ["queued", "queued"]);

  const storeOnly = await createAgentOrchestrationScheduler({ plan, trace: finishedTrace(), mailboxStore })
    .runCycle();
  assert.equal(storeOnly.status, "dispatched");
  assert.deepEqual(storeOnly.decision?.dispatched, []);
});

test("a session with no mailboxStore goes to a fresh store that does not hold it, and throws", async () => {
  const mailboxSession = session();
  await assert.rejects(
    createAgentOrchestrationScheduler({ plan, trace: finishedTrace(), mailboxSession }).runCycle(),
    { message: `Agent mailbox session not found: ${mailboxSession.id}` }
  );
});
