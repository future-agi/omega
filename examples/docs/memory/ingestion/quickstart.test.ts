import assert from "node:assert/strict";
import { test } from "node:test";
import { importConversation, main } from "./quickstart.ts";

test("a Markdown document becomes one record per heading section, replaced on re-ingest", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const receipt = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "handbook-2026: 2 chunks as markdown",
    "  [payment terms] A goods supplier is paid net 45 from receipt of …",
    "  [payment terms > escalation] Disputes escalate to the terms review board with…",
    "after re-ingest: 2 records"
  ]);
  assert.equal(receipt.formatEvidence, "extension");
  assert.deepEqual(receipt.stages, ["ontology", "resolution", "surface"], "no model stage ran");
  assert.equal(receipt.recordIds.length, 2);
});

test("a recap cites the opening and closing raw turn of each imported session", async () => {
  const { receipts, recap } = await importConversation();
  const raw = receipts.flatMap(({ rawRecords }) => rawRecords);
  assert.deepEqual(receipts.map(({ factRecords }) => factRecords.length), [0, 0]);
  assert.deepEqual(raw.map(({ metadata }) => {
    const { conversationId, sessionId, turnIndex } = metadata?.source as Record<string, unknown>;
    return [conversationId, sessionId, turnIndex];
  }), [
    ["roof-garden", "planning", 0], ["roof-garden", "planning", 1],
    ["roof-garden", "planting", 0], ["roof-garden", "planting", 1]
  ]);
  assert.deepEqual(recap.map(({ record }) => record.id).sort(), raw.map(({ id }) => id).sort());
  assert.ok(recap.every(({ reason }) => reason === "session-summary"));
});
