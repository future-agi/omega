import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef, type MemoryEventKind } from "@omega/memory";
import { main } from "./kinds.ts";

test("each kind requires its own fields; a valid promote makes the claim durable", async () => {
  assert.deepEqual(await main(), {
    noContent: "MEV_MISSING_CONTENT",
    noTarget: "MEV_MISSING_TARGET",
    noReason: "MEV_MISSING_REASON",
    redact: "redact",
    promote: "promote",
    tier: "durable"
  });
});

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;

test("the target must exist, be a content event and not be deleted; the kind and scope are checked", () => {
  const log = createMemoryEventLog();
  const note = log.append({ kind: "observe", scope, producer, content: { text: "a" } });
  const gone = log.append({ kind: "delete", scope, producer, targetEventId: note.id, reason: "moved" });
  const code = (run: () => unknown) => {
    try {
      run();
      return "ok";
    } catch (error) {
      return (error as { code: string }).code;
    }
  };
  const redact = (targetEventId: string) => () => log.append({ kind: "redact", scope, producer, targetEventId, reason: "x" });
  assert.equal(code(redact("mev_missing")), "MEV_TARGET_NOT_FOUND");
  assert.equal(code(redact(gone.id)), "MEV_TARGET_NOT_CONTENT");
  assert.equal(code(redact(note.id)), "MEV_TARGET_DELETED");
  assert.equal(
    code(() => log.append({ kind: "note" as MemoryEventKind, scope, producer, content: { text: "x" } })),
    "MEV_UNKNOWN_KIND"
  );
  assert.equal(
    code(() => log.append({ kind: "observe", scope: { ...scope, id: " " }, producer, content: { text: "x" } })),
    "MEV_INVALID_SCOPE"
  );
  const promote = () => log.append({ kind: "promote", scope, producer, targetEventId: note.id });
  assert.equal(code(promote), "MEV_TARGET_DELETED");
});

test("fields that do not belong to the kind are dropped from the stored event", () => {
  const log = createMemoryEventLog();
  const note = log.append({
    kind: "observe",
    scope,
    producer,
    content: { text: " Ada prefers email. ", data: {} },
    targetEventId: "ignored",
    reason: "ignored"
  });
  assert.deepEqual(note.content, { text: "Ada prefers email." });
  assert.equal("targetEventId" in note, false);
  assert.equal("reason" in note, false);
  const removal = log.append({ kind: "delete", scope, producer, targetEventId: note.id, reason: "moved", content: { text: "x" } });
  assert.equal("content" in removal, false);
  const missingDecision = () => {
    const claim = log.append({ kind: "claim", scope, producer, content: { text: "b" } });
    log.append({ kind: "promote", scope, producer, targetEventId: claim.id });
  };
  assert.throws(missingDecision, { code: "MEV_MISSING_DECISION" });
});
