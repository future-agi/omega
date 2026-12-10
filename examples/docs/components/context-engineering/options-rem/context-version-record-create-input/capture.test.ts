// The record copies the pack's version and summary, the agent's id and name, the context's ids,
// source (runtime when unset), label and metadata; "rendered" adds the text; capturedAt sets the
// time; and capturing the same input twice leaves one record, because the id ignores the time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./capture.ts";

test("every input field lands on the record", async () => {
  const { record } = await main();
  assert.match(record.id, /^ctxrec_[0-9a-f]{20}$/);
  assert.equal(record.contextVersionId, record.version.id);
  assert.equal(record.source, "eval");
  assert.equal(record.capturedAt, "2026-09-01T09:00:00.000Z");
  assert.equal(record.agentId, "seats");
  assert.equal(record.agentName, "Seats");
  assert.deepEqual(
    [record.runId, record.traceId, record.sessionId, record.userId, record.workspaceId],
    ["run_1", "trace_1", "chat-7", "ada", undefined]
  );
  assert.equal(record.label, "window-seat-case");
  assert.deepEqual(record.metadata, { suite: "seats-v1" });
  assert.match(record.rendered ?? "", /^Memory context \(ctxv_[0-9a-f]+, estimated 6 tokens\):\nRelevant memory: facts you already know about this user and their organization, each tagged with its source record\. Answer from them, and do not say you have no information when one of them answers the question\. If records conflict, the one with the newest written= date is current:\n- \[mem:/);
  assert.equal(record.summary.totalEstimatedTokens, 6);
});

test("the defaults: source runtime, no text, no run ids, the current time", async () => {
  const before = new Date().toISOString();
  const { summaryOnly } = await main();
  assert.equal(summaryOnly.source, "runtime");
  assert.equal(summaryOnly.rendered, undefined);
  assert.equal(summaryOnly.runId, undefined);
  assert.equal(summaryOnly.label, undefined);
  assert.ok(summaryOnly.capturedAt >= before);
});

test("capturing the same input twice keeps one record", async () => {
  const { stored, record } = await main();
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.id, record.id, "capturedAt is not part of the id");
});
