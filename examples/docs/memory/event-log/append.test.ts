import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";
import { main } from "./append.ts";

test("redact and delete are appended events; the chain still verifies", async () => {
  assert.deepEqual(await main(), {
    seqs: ["0:observe", "1:observe", "2:claim", "3:redact", "4:delete"],
    redacted: true,
    deleted: true,
    tombstones: ["redact false", "delete true"],
    chain: true,
    missingReason: "MEV_MISSING_REASON"
  });
});

test("each validation rule has its own code", () => {
  const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  const producer = { id: "desk", source: "user" } as const;
  const log = createMemoryEventLog();
  const event = log.append({ kind: "observe", scope, producer, content: { text: "a" } });
  const control = log.append({ kind: "redact", scope, producer, targetEventId: event.id, reason: "r" });
  const cases: [() => unknown, string][] = [
    [() => log.append({ kind: "observe", scope, producer }), "MEV_MISSING_CONTENT"],
    [() => log.append({ kind: "observe", scope, producer, content: { text: "  " } }), "MEV_MISSING_CONTENT"],
    [() => log.append({ kind: "delete", scope, producer, reason: "r" }), "MEV_MISSING_TARGET"],
    [() => log.append({ kind: "delete", scope, producer, targetEventId: "nope", reason: "r" }), "MEV_TARGET_NOT_FOUND"],
    [() => log.append({ kind: "delete", scope, producer, targetEventId: control.id, reason: "r" }), "MEV_TARGET_NOT_CONTENT"],
    [() => log.append({ kind: "promote", scope, producer, targetEventId: event.id }), "MEV_MISSING_DECISION"],
    [() => log.append({ id: event.id, kind: "observe", scope, producer, content: { text: "b" } }), "MEV_DUPLICATE_ID"],
    [() => log.append({ kind: "observe", scope, producer: { id: "p", source: "robot" as "user" }, content: { text: "b" } }), "MEV_INVALID_PRODUCER"],
    [() => log.append({ kind: "observe", scope: { ...scope, id: "" }, producer, content: { text: "b" } }), "MEV_INVALID_SCOPE"],
    [() => log.append({ kind: "edit" as "observe", scope, producer, content: { text: "b" } }), "MEV_UNKNOWN_KIND"]
  ];
  for (const [append, code] of cases) assert.throws(append, { code });
  // A deleted event is immutable: no further control event may target it.
  log.append({ kind: "delete", scope, producer, targetEventId: event.id, reason: "r" });
  assert.throws(() => log.append({ kind: "redact", scope, producer, targetEventId: event.id, reason: "r" }), { code: "MEV_TARGET_DELETED" });
  // Rejected appends change nothing.
  assert.equal(log.list().length, 3);
});
