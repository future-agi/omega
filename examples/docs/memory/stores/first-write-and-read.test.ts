// The record survives a restart: a second FileMemoryStore over the same file finds it, and the file
// is plain JSON holding the record.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./first-write-and-read.ts";
import { main as output } from "./first-write-and-read-output.ts";

test("a second store over the same file reads the record back", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-stores-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  const file = join(dir, "memory.json");
  const hits = await main(file);

  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  const document = JSON.parse(openSealedStore(file));
  assert.deepEqual(Object.keys(document).sort(), ["blocks", "links", "operations", "operationsInMutationOrder", "records", "version"]);
  assert.equal(document.records[0].content, "Invoices above 50,000 USD need a second signature.");
  assert.equal(document.operations[0].kind, "record.put");
});

test("the output script prints the ranked hit and its reason", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "11.90 Invoices above 50,000 USD need a second signature.",
    "reason: Matched 5 keyword tokens with importance and recency weighting."
  ]);
});

// The store file is sealed at rest by default; open it with the key kept beside it (`<file>.key`). Clear text is returned as is.
import { createDecipheriv } from "node:crypto";
function openSealedStore(file: string): string {
  const raw = readFileSync(file, "utf8");
  let envelope: { omegaMemoryEncrypted?: unknown; iv?: string; tag?: string; data?: string };
  try { envelope = JSON.parse(raw); } catch { return raw; }
  if (envelope === null || typeof envelope !== "object" || envelope.omegaMemoryEncrypted !== 1) return raw;
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(readFileSync(`${file}.key`, "utf8").trim(), "base64"), Buffer.from(envelope.iv ?? "", "base64"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from("omega-memory-file/v1", "utf8"));
  decipher.setAuthTag(Buffer.from(envelope.tag ?? "", "base64"));
  return Buffer.concat([decipher.update(Buffer.from(envelope.data ?? "", "base64")), decipher.final()]).toString("utf8");
}
