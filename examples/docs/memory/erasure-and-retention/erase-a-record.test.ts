// Erasure and retention page, smallest example: verifiablyDeleteMemory removes the record, scrubs the
// operation log, and the store file no longer holds the content. The control case shows the check is
// real: a plain delete leaves the same content in the file.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileMemoryStore } from "@omega/memory";
import { main, openSealedStore } from "./erase-a-record.ts";

test("verifiablyDeleteMemory erases the record and its operation-log content from the file", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { receipt, onDisk } = await main();

  assert.equal(receipt.found, true);
  assert.equal(receipt.deleted, true);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.auditEntriesRedacted, 1);
  assert.equal(receipt.auditContentResidual, false);
  assert.match(receipt.contentSha256 ?? "", /^[0-9a-f]{64}$/);
  assert.equal(receipt.reason, "Erasure request from the data subject");
  assert.equal(receipt.requestedBy, "privacy@example.com");
  assert.equal(onDisk.includes("912 345 678"), false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "found: true, verified: true",
    "operation-log entries scrubbed: 1",
    "content left in the operation log: false",
    "SHA-256 of the erased content: 64 hex characters",
    "phone number still in the store file: false"
  ]);
});

test("control: a plain delete leaves the content in the store file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-erasure-control-"));
  try {
    const file = join(dir, "memory.json");
    const store = new FileMemoryStore(file, { writeGate: { redactPii: false } });
    const record = await store.put({ scope: "user", ownerId: "alice", content: "Phone +351 912 345 678.", tags: [], importance: 0.5 });
    assert.equal(await store.delete(record.id), true);
    assert.equal(openSealedStore(file).includes("912 345 678"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
