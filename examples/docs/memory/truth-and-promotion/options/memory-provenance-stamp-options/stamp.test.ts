import assert from "node:assert/strict";
import { test } from "node:test";
import { readMemoryProvenance } from "@omega/memory";
import { main } from "./stamp.ts";

test("each stamp option lands in the header; a new stamp replaces the old unless preserveExisting", async (t) => {
  t.mock.method(console, "log", () => {});
  const { bare, full, restamped, kept } = await main();
  assert.deepEqual(readMemoryProvenance(bare), {
    protocol: "omega-memory-provenance/v0", source: "unknown", writtenAt: "2026-09-25T09:00:00.000Z"
  });
  assert.deepEqual(readMemoryProvenance(full), {
    protocol: "omega-memory-provenance/v0", source: "learning", writtenAt: "2026-09-25T09:05:00.000Z",
    writerAgentId: "support-agent", sessionId: "s-42", reviewId: "review-7", gateStatus: "admitted",
    note: "distilled from ticket 4417"
  });
  assert.deepEqual(readMemoryProvenance(restamped), {
    protocol: "omega-memory-provenance/v0", source: "import", writtenAt: "2026-09-26T00:00:00Z"
  });
  assert.deepEqual(readMemoryProvenance(kept), readMemoryProvenance(full));
  assert.equal(kept, full, "preserveExisting returns the same object");
});
