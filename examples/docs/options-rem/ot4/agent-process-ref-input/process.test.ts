// What createAgentProcessRef does with each AgentProcessRefInput field.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAgentProcessRef,
  createGroundTruthReceipt,
  decidePromotion,
  type AgentProcessRefInput
} from "@omega/core";
import { main } from "./process.ts";

test("the protocol is stamped, text is trimmed, and blank optional text is dropped", () => {
  const { worker, sparse } = main();
  assert.deepEqual(worker, {
    protocol: "omega-agent-process-ref/v0",
    id: "proc-7",
    kind: "worker",
    status: "running",
    agentId: "billing-agent",
    agentName: "Billing",
    societyId: "support-crew",
    sessionId: "ticket-4521",
    traceId: "trace-9",
    parentProcessId: "proc-1",
    host: "node-a",
    startedAt: "2026-09-25T09:00:00.000Z",
    metadata: { queue: "refunds" }
  });
  assert.deepEqual(sparse, { protocol: "omega-agent-process-ref/v0", id: "proc-8" });
});

test("a receipt's subject carries the reference as given", () => {
  const { worker, receipt } = main();
  assert.deepEqual(receipt.subject.processRef, worker);
});

test("id is required; kind, status and startedAt are not checked", () => {
  assert.throws(() => createAgentProcessRef({ id: "  " }), /^Error: id is required\.$/);
  const odd = createAgentProcessRef({
    id: "p",
    kind: "robot",
    status: "sleeping",
    startedAt: "yesterday"
  } as unknown as AgentProcessRefInput);
  assert.deepEqual([odd.kind, odd.status, odd.startedAt], ["robot", "sleeping", "yesterday"]);
});

test("with no producer given, decidePromotion takes it from the subject's processRef", () => {
  const { worker } = main();
  const receiptBy = (verifierId: string) =>
    createGroundTruthReceipt({
      subject: { kind: "memory", id: "refund-policy" },
      verifier: { id: verifierId, kind: "execution", trustTier: "strong", independent: true },
      checks: [{ id: "cites-policy", status: "passed", assertions: ["cites the policy"] }]
    });
  const codes = (decision: ReturnType<typeof decidePromotion>) =>
    ((decision.metadata?.["promotionPolicy"] as { reasonCodes?: string[] } | undefined)?.reasonCodes ?? []);
  const subject = { kind: "memory", id: "refund-policy", processRef: worker };
  // The processRef's agentId is the producer, so a receipt graded by that agent is self-verification.
  const selfGraded = decidePromotion({ subject, receipts: [receiptBy("billing-agent")] });
  assert.equal(selfGraded.decision, "reject");
  assert.deepEqual(codes(selfGraded), ["self_authored_grader"]);
  // Without a processRef or a producer, there is no producer to compare against.
  const anonymous = decidePromotion({ subject: { kind: "memory", id: "refund-policy" }, receipts: [receiptBy("policy-check")] });
  assert.equal(anonymous.decision, "needs_human");
  assert.ok(codes(anonymous).includes("missing_producer_identity"));
  // Another verifier: neither rule objects.
  const independent = decidePromotion({ subject, receipts: [receiptBy("policy-check")] });
  assert.equal(independent.decision, "promote");
});
