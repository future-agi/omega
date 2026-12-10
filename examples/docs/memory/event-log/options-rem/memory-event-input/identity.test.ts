import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef, createMemoryTranslator, type JsonObject } from "@omega/memory";
import { main } from "./identity.ts";

test("a caller id and time are kept, tags are trimmed and de-duplicated, and an id is used once", async () => {
  assert.deepEqual(await main(), {
    imported: {
      id: "crm-4471",
      recordedAt: "2026-03-02T10:15:00.000Z",
      tags: ["renewal", "crm"],
      metadata: { crmRecord: 4471 },
      receipt: "gtr_signed-contract-4471",
      protocol: "omega-memory-event/v0"
    },
    fresh: { minted: true, recordedAt: "2026-09-25T09:00:00.000Z" },
    again: "MEV_DUPLICATE_ID"
  });
});

const scope = createMemoryScopeRef({ id: "team:acme", scope: "workspace", workspaceId: "acme" });
const producer = { id: "importer", source: "import" } as const;

test("recordedAt is stored as given, and seq, not recordedAt, orders the log", () => {
  const log = createMemoryEventLog();
  const late = log.append({ kind: "observe", scope, producer, content: { text: "a" }, recordedAt: "2026-09-25T00:00:00.000Z" });
  const early = log.append({ kind: "observe", scope, producer, content: { text: "b" }, recordedAt: "2020-01-01T00:00:00.000Z" });
  const odd = log.append({ kind: "observe", scope, producer, content: { text: "c" }, recordedAt: "yesterday" });
  assert.deepEqual([late.seq, early.seq, odd.seq], [0, 1, 2]);
  assert.equal(odd.recordedAt, "yesterday");
  assert.deepEqual(log.list().map((event) => event.content?.text), ["a", "b", "c"]);
});

test("blank optional fields are dropped; a view carries the receipt reference", () => {
  const log = createMemoryEventLog();
  const event = log.append({
    id: "  e-1  ",
    kind: "observe",
    scope,
    producer,
    content: { text: "a" },
    tags: ["  "],
    groundTruthReceiptRef: " "
  });
  assert.equal(event.id, "e-1");
  assert.equal("tags" in event, false);
  assert.equal("groundTruthReceiptRef" in event, false);
  log.append({ kind: "observe", scope, producer, content: { text: "b" }, groundTruthReceiptRef: "gtr_1" });
  const view = createMemoryTranslator({ id: "v", version: "1", scope }).translate(log);
  assert.equal(view.entries.at(-1)?.groundTruthReceiptRef, "gtr_1");
});

test("metadata that is not plain JSON breaks the chain once the file is read back", () => {
  const filePath = join(mkdtempSync(join(tmpdir(), "omega-meta-")), "events.jsonl");
  const log = createMemoryEventLog({ filePath });
  const notJson = { at: new Date(0) } as unknown as JsonObject;
  log.append({ kind: "observe", scope, producer, content: { text: "a" }, metadata: notJson });
  assert.equal(log.verifyChain().ok, true);
  log.close?.();
  const reopened = createMemoryEventLog({ filePath });
  assert.equal(reopened.verifyChain().reason, "content_hash_mismatch");
});
