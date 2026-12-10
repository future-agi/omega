// "Encrypt checkpoints at rest": the file holds an envelope and no input, a second process with the
// same key reads and resumes the run, another key cannot read it, a rotated ring reads rows written
// under the old key, and a ring holding another key under the old id cannot read them.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkflowCheckpointEncryptionError } from "@omega/core";
import { approveRefund, main, openStore, rotatedStore, startRefund } from "./encrypt-checkpoints.ts";

function tempFile(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-encrypt-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "refunds.json");
}

test("step 1 and 2: the file holds an envelope, not the order", async (t) => {
  const file = tempFile(t);
  const key = randomBytes(32).toString("hex");
  const waiting = await startRefund(openStore(file, key));
  const text = readFileSync(file, "utf8");
  assert.equal(text.includes("order-1042"), false);
  assert.equal(text.includes("damaged in transit"), false);
  assert.equal(waiting.status, "waiting");
  const reopened = await openStore(file, key).get(waiting.id);
  assert.deepEqual(reopened!.input.input, { orderId: "order-1042", reason: "damaged in transit" });
});

test("step 3: a store opened with the same key resumes the run", async (t) => {
  const file = tempFile(t);
  const key = randomBytes(32).toString("hex");
  const waiting = await startRefund(openStore(file, key));
  const resumed = await approveRefund(openStore(file, key), waiting.id);
  assert.equal(resumed.status, "succeeded");
  assert.equal((await openStore(file, key).get(waiting.id))!.status, "succeeded");
});

test("another key cannot read the run", async (t) => {
  const file = tempFile(t);
  const waiting = await startRefund(openStore(file, randomBytes(32).toString("hex")));
  await assert.rejects(
    openStore(file, randomBytes(32).toString("hex")).get(waiting.id),
    (error: unknown) => error instanceof WorkflowCheckpointEncryptionError && error.code === "decrypt_failed"
  );
});

test("step 4: a rotated ring reads old rows, and a ring holding another key under the old id cannot", async (t) => {
  const file = tempFile(t);
  const oldKey = randomBytes(32);
  const waiting = await startRefund(openStore(file, oldKey.toString("hex")));
  const rotated = rotatedStore(file, new Uint8Array(oldKey), new Uint8Array(randomBytes(32)));
  assert.equal((await rotated.get(waiting.id))!.id, waiting.id);
  const dropped = rotatedStore(file, new Uint8Array(randomBytes(32)), new Uint8Array(randomBytes(32)));
  await assert.rejects(dropped.get(waiting.id), (error: unknown) => error instanceof WorkflowCheckpointEncryptionError && error.code === "decrypt_failed");
});

test("main seals, reads back and resumes with a generated key", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main(tempFile(t));
  assert.equal(result.resumed.status, "succeeded");
  assert.equal(String(log.mock.calls[0]!.arguments[0]), "resumed run: succeeded");
});
