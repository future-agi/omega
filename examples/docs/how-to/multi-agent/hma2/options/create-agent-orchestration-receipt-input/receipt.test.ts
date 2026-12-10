// receiptId and generatedAt appear on the receipt as given; a derived id hashes the receipt, time
// included; metadata is carried; evidenceRefs counts as observed evidence, so it clears
// expected_evidence_missing with no work recorded, and nothing else.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentOrchestrationReceipt } from "@omega/core";
import { main, plan } from "./receipt.ts";

const codes = (receipt: { issues: readonly { code: string; workItemId?: string }[] }) =>
  receipt.issues.map((issue) => `${issue.code}:${issue.workItemId ?? ""}`);

test("receiptId, generatedAt and metadata appear on the receipt as given", async () => {
  const { pinned } = await main();
  assert.equal(pinned.receiptId, "notes-check-1");
  assert.equal(pinned.generatedAt, "2026-09-25T12:00:00.000Z");
  assert.deepEqual(pinned.metadata, { ciRun: "run-42" });
});

test("without receiptId, the id is a hash of the receipt, so the time and metadata change it", async () => {
  const { trace } = await main();
  const at = (generatedAt: string, metadata?: { ciRun: string }) =>
    createAgentOrchestrationReceipt({ plan, trace, generatedAt, ...(metadata ? { metadata } : {}) }).receiptId;
  assert.match(at("2026-09-25T12:00:00.000Z"), /^agent-orchestration-receipt-[0-9a-f]{16}$/);
  assert.equal(at("2026-09-25T12:00:00.000Z"), at("2026-09-25T12:00:00.000Z"));
  assert.notEqual(at("2026-09-25T12:00:00.000Z"), at("2026-09-25T12:00:01.000Z"));
  assert.notEqual(at("2026-09-25T12:00:00.000Z"), at("2026-09-25T12:00:00.000Z", { ciRun: "run-43" }));
});

test("the trace's id becomes traceId, and its conversationId is used when the plan has none", async () => {
  const { trace, pinned } = await main();
  assert.equal(pinned.traceId, "trace_notes");
  const threaded = createAgentOrchestrationReceipt({ plan, trace: { ...trace, conversationId: "thread-9" } });
  assert.equal(threaded.conversationId, "thread-9");
});

test("evidenceRefs clears expected_evidence_missing with no work recorded, and nothing else", async () => {
  const { pinned, vouched } = await main();
  // With the trace alone, the ref is missing and the item is unfinished.
  assert.ok(codes(pinned).includes("expected_evidence_missing:draft"));
  assert.ok(codes(pinned).includes("work_unfinished:draft"));
  // With the ref vouched for, the evidence blocker is gone; the unfinished work still blocks.
  assert.ok(!codes(vouched).includes("expected_evidence_missing:draft"));
  assert.ok(codes(vouched).includes("work_unfinished:draft"));
  assert.equal(vouched.status, "blocked");
  assert.ok(vouched.evidenceRefs.includes("notes/2.4.0.md"));
  assert.ok(!pinned.evidenceRefs.includes("notes/2.4.0.md"));
});
