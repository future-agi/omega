import assert from "node:assert/strict";
import { test } from "node:test";
import { readMemoryProvenance } from "@omega/memory";
import { main } from "./provenance.ts";

test("the stamping wrapper attributes its own writes and explain reports the unattributed one", async (t) => {
  t.mock.method(console, "log", () => {});
  const { explanation, records } = await main();
  const byContent = Object.fromEntries(records.map((record) => [record.content, readMemoryProvenance(record)]));
  assert.deepEqual(byContent["Alice prefers email over phone calls."], {
    protocol: "omega-memory-provenance/v0",
    source: "conversation",
    writtenAt: "2026-09-25T09:00:00.000Z",
    writerAgentId: "support-agent",
    sessionId: "s-42"
  });
  assert.equal(byContent["Alice prefers invoices by email."], undefined);
  assert.equal(explanation.surfaced.length, 2, "provenance changes no ranking and blocks nothing");
  assert.equal(explanation.unattributedCount, 1);
  assert.deepEqual(explanation.surfaced.filter((item) => item.provenanceMissing).map((item) => item.content),
    ["Alice prefers invoices by email."]);
});
