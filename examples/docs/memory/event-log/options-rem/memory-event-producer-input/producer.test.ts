import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";
import { main } from "./producer.ts";

test("the producer is normalised onto the event; a blank id or unknown source is refused", async () => {
  assert.deepEqual(await main(), {
    stored: {
      id: "billing-agent",
      source: "runtime",
      name: "Billing assistant",
      agentId: "billing",
      metadata: { build: "1.4.2" }
    },
    inView: "billing-agent (runtime)",
    blankId: "MEV_INVALID_PRODUCER",
    unknownSource: "MEV_INVALID_PRODUCER"
  });
});

test("every listed source is accepted; tombstones name the producer; the producer is hashed", () => {
  const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  const log = createMemoryEventLog();
  const sources = ["runtime", "learning", "tool", "conversation", "user", "society", "consolidation", "import", "unknown"] as const;
  for (const source of sources) {
    log.append({ kind: "observe", scope, producer: { id: `p-${source}`, source }, content: { text: source } });
  }
  const first = log.list()[0]!;
  log.append({ kind: "delete", scope, producer: { id: "ops-oncall", source: "user" }, targetEventId: first.id, reason: "stale" });
  assert.equal(log.listTombstones()[0]?.producerId, "ops-oncall");

  const a = createMemoryEventLog().append({ id: "same", kind: "observe", scope, producer: { id: "p", source: "tool" }, content: { text: "x" }, recordedAt: "2026-01-01T00:00:00.000Z" });
  const b = createMemoryEventLog().append({ id: "same", kind: "observe", scope, producer: { id: "p", source: "tool", agentId: "a2" }, content: { text: "x" }, recordedAt: "2026-01-01T00:00:00.000Z" });
  assert.notEqual(a.eventHash, b.eventHash);
});
