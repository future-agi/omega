// Each row of the page's troubleshooting table, reproduced: what an operator sees, and why.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { FileMemoryStore, InMemoryMemoryStore, createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";

const fact = (content: string) =>
  ({ scope: "workspace" as const, workspaceId: "acme", content, tags: [], importance: 0.5 });

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-ops-rows-"));
  t.after(() => {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// These rows edit the JSON by hand, so they open the store with `encryption: false` (clear text).
const clearText = { encryption: false } as const;

const records = (path: string) => (JSON.parse(readFileSync(path, "utf8")) as { records: { id: string }[] }).records;

test("a store pointed at another JSON file refuses it and leaves the file alone", async (t) => {
  const path = join(tempDir(t), "settings.json");
  writeFileSync(path, '{"hello":"world"}\n');
  const backup = await new InMemoryMemoryStore().exportSnapshot();
  // Default (sealed) store: a file that is not a sealed envelope is `sealed_damaged`, never read as records.
  const sealed = new FileMemoryStore(path);
  const damaged = (error: Error & { code?: string }) => error.name === "MemoryFileKeyError" && error.code === "sealed_damaged";
  await assert.rejects(sealed.list(), damaged);
  await assert.rejects(sealed.put(fact("one")), damaged);
  await assert.rejects(sealed.restoreSnapshot(backup), damaged);
  assert.equal(readFileSync(path, "utf8"), '{"hello":"world"}\n');
  // `encryption: false` reads clear text, so the same file is refused as a foreign document.
  const clear = new FileMemoryStore(path, { encryption: false });
  await assert.rejects(clear.list(), (error: Error) => error.name === "MemoryDocumentFormatError");
  await assert.rejects(clear.put(fact("one")), (error: Error) => error.name === "MemoryDocumentFormatError");
  await assert.rejects(clear.restoreSnapshot(backup), (error: Error) => error.name === "MemoryDocumentFormatError");
  assert.equal(readFileSync(path, "utf8"), '{"hello":"world"}\n');
});

test("a document whose records collection is not a list is refused and left alone", async (t) => {
  const path = join(tempDir(t), "memory.json");
  const original = JSON.stringify({ version: 2, records: { hand: "edited" }, blocks: [], links: [], operations: [] });
  writeFileSync(path, original);
  const store = new FileMemoryStore(path, clearText);
  await assert.rejects(store.list(), (error: Error) =>
    error.name === "MemoryDocumentFormatError" && /has a non-array records collection/.test(error.message));
  await assert.rejects(store.put(fact("one")), (error: Error) => error.name === "MemoryDocumentFormatError");
  assert.equal(readFileSync(path, "utf8"), original);

  const source = new InMemoryMemoryStore();
  const kept = await source.put(fact("from the backup"));
  await new FileMemoryStore(path, clearText).restoreSnapshot(await source.exportSnapshot());
  assert.deepEqual(records(path).map((record) => record.id), [kept.id], "a restore replaces the damaged document");
});

test("a record edited by hand into a shape the store rejects is reported on load and kept by the next write", async (t) => {
  const path = join(tempDir(t), "memory.json");
  const store = new FileMemoryStore(path, clearText);
  const edited = await store.put(fact("edited by hand"));
  await store.put(fact("kept"));
  const document = JSON.parse(readFileSync(path, "utf8")) as { records: Record<string, unknown>[] };
  document.records.find((record) => record.id === edited.id)!.importance = "high";
  writeFileSync(path, JSON.stringify(document, null, 2));
  const reopened = new FileMemoryStore(path, clearText);
  assert.deepEqual((await reopened.list()).map((record) => record.content), ["kept"]);
  assert.deepEqual(reopened.loadReport()?.unreadable.map((entry) => [entry.id, entry.reason]), [
    [edited.id, "importance must be a number"]
  ]);
  await reopened.put(fact("an unrelated write"));
  assert.equal(records(path).some((record) => record.id === edited.id), true, "kept in the file for repair");
});

test("one malformed temporal envelope makes every search throw, while list still reads", async (t) => {
  const path = join(tempDir(t), "memory.json");
  await new FileMemoryStore(path, clearText).put(fact("Invoices are net-45."));
  const document = JSON.parse(readFileSync(path, "utf8")) as { records: Record<string, unknown>[] };
  document.records[0]!.metadata = { omegaTemporal: { validFrom: "2026-01-01T00:00:00.000Z" } };
  writeFileSync(path, JSON.stringify(document, null, 2));
  const store = new FileMemoryStore(path, clearText);
  await assert.rejects(
    store.search({ text: "anything", scopes: ["workspace"], workspaceId: "acme" }),
    (error: Error) =>
      error.name === "MemoryTemporalError" &&
      error.message === "Temporal envelope protocol must be omega-memory-temporal/v1; refusing to guess at an unknown format."
  );
  assert.equal((await store.list()).length, 1);
});

test("a search without text is refused with a named error", async (t) => {
  const store = new FileMemoryStore(join(tempDir(t), "memory.json"));
  await store.put(fact("one"));
  await assert.rejects(
    store.search({ scopes: ["workspace"], workspaceId: "acme" } as unknown as Parameters<FileMemoryStore["search"]>[0]),
    (error: Error) => error.name === "MemoryQueryValidationError" && /`text` as a string/.test(error.message)
  );
});

test("a lock left by a dead writer is broken once it is 10 seconds old", async (t) => {
  const path = join(tempDir(t), "memory.json");
  writeFileSync(`${path}.lock`, "a crashed writer's token");
  const old = new Date(Date.now() - 20_000);
  utimesSync(`${path}.lock`, old, old);
  await new FileMemoryStore(path, clearText).put(fact("written after the stale lock"));
  assert.equal(existsSync(`${path}.lock`), false);
  assert.equal(records(path).length, 1);
});

test("a temporary file left by a killed writer is removed by the next write", async (t) => {
  const path = join(tempDir(t), "memory.json");
  // A pid above every platform's default pid_max: no live process owns it, as after a kill.
  const leaked = `${path}.4194305.1.deadbeef.tmp`;
  writeFileSync(leaked, "half a document");
  const store = new FileMemoryStore(path, clearText);
  await store.put(fact("one"));
  assert.equal(existsSync(leaked), false);
  assert.equal(records(path).length, 1);
});

test("a directory the process cannot write fails at the lock file, whatever the store file's mode", async (t) => {
  const dir = tempDir(t);
  const path = join(dir, "memory.json");
  await new FileMemoryStore(path).put(fact("one"));
  chmodSync(path, 0o666);
  chmodSync(dir, 0o555);
  if (process.getuid?.() === 0) return; // root ignores directory modes
  await assert.rejects(new FileMemoryStore(path).put(fact("two")), (error: NodeJS.ErrnoException) =>
    error.code === "EACCES" && error.message.includes("memory.json.selection-dispatch.lock"));
});

test("a lock held by a process of another container is named, kept, and free again once a person deletes it", async (t) => {
  const path = join(realpathSync(tempDir(t)), "memory.json"), lock = `${path}.selection-dispatch.lock`;
  const store = new FileMemoryStore(path, clearText);
  await store.put(fact("one"));
  if (process.platform === "win32") return; // there the lock is a file, not a link
  symlinkSync("omega-memory-dispatch-v1-ffffffffffffffff-17-00000000-0000-0000-0000-000000000000", lock);
  await assert.rejects(store.put(fact("two"), { lockTimeoutMs: 50 }), (error: Error & { code?: string; details?: { heldLease?: string } }) =>
    error.code === "MEMORY_LOCK_TIMEOUT" && error.details?.heldLease?.startsWith(`The file '${lock}' has been held since `) === true && error.details.heldLease.includes("by process 17,"));
  unlinkSync(lock);
  await store.put(fact("two"));
  assert.equal((await store.list()).length, 2);
});

test("an event log with a damaged interior line loads, refuses appends unless acknowledged, and reports the gap for good", (t) => {
  const dir = tempDir(t);
  const filePath = join(dir, "events.jsonl");
  const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  const producer = { id: "desk", source: "user" } as const;
  const log = createMemoryEventLog({ filePath });
  for (const text of ["one", "two", "three"]) log.append({ kind: "observe", scope, producer, content: { text } });
  const lines = readFileSync(filePath, "utf8").split("\n");
  lines[1] = "{ not json";
  writeFileSync(filePath, lines.join("\n"));
  const reopened = createMemoryEventLog({ filePath });
  assert.equal(reopened.list().length, 2);
  assert.deepEqual(reopened.loadReport()?.quarantined.map((line) => [line.line, line.code]), [[2, "invalid_json"]]);
  assert.deepEqual(reopened.verifyChain(), {
    ok: false, checkedEvents: 1, brokenAtSeq: 2, brokenEventId: reopened.list()[1]!.id, reason: "non_contiguous_seq"
  });
  assert.equal(reopened.loadReport()?.verified, false);
  assert.throws(() => reopened.append({ kind: "observe", scope, producer, content: { text: "four" } }),
    (error: Error & { code?: string }) => error.code === "MEV_CHAIN_UNVERIFIED");
  assert.equal(readFileSync(filePath, "utf8"), lines.join("\n")); // the refused append wrote nothing
  const acknowledged = createMemoryEventLog({ filePath, acknowledgeFailedVerification: true });
  acknowledged.append({ kind: "observe", scope, producer, content: { text: "four" } });
  const again = createMemoryEventLog({ filePath });
  assert.equal(again.verifyChain().reason, "non_contiguous_seq");
  assert.equal(again.list().at(-1)!.seq, 3);
});
