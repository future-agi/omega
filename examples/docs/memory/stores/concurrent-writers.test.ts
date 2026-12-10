// Concurrent writers merge instead of overwriting each other, and a deletion survives a later write
// by the other instance.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileMemoryStore } from "@omega/memory";
import { main as example } from "./concurrent-writers.ts";
import { main } from "./concurrent-writers-output.ts";

test("a third instance opened afterwards reads the merged document", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-stores-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  const file = join(dir, "memory.json");
  await example(file);
  const operations = await new FileMemoryStore(file).listOperations();
  assert.deepEqual(operations.map((op) => op.kind).sort(), ["record.delete", "record.put", "record.put", "record.put", "record.put"]);
});

test("both concurrent writes land and the deleted record stays deleted", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), ["FACT A", "FACT B", "FACT C"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "on disk: FACT A, FACT B, FACT C",
    "deleted record on disk: false"
  ]);
});

test("an instance that has already read sees another instance's later write on its next read", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-stores-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "memory.json");
  const reader = new FileMemoryStore(file);
  const writer = new FileMemoryStore(file);
  const fact = (content: string) => ({ scope: "global" as const, content, tags: [], importance: 0.5 });
  const query = { text: "alpha beta", scopes: ["global" as const] };
  assert.equal((await reader.search(query)).length, 0);
  await writer.put(fact("alpha fact"));
  assert.equal((await reader.search(query)).length, 1, "the reader merges the other writer's record on its next read");
  await reader.put(fact("beta fact"));
  assert.equal((await reader.search(query)).length, 2, "and its own write keeps it");
});

test("a file that is not JSON makes every read and write throw", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-stores-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "memory.json");
  writeFileSync(file, "{not json");
  const store = new FileMemoryStore(file, { encryption: false });
  await assert.rejects(store.search({ text: "x", scopes: ["global"] }), SyntaxError);
  await assert.rejects(store.put({ scope: "global", content: "x", tags: [], importance: 0.5 }), SyntaxError);
  assert.equal(await store.isDurable("mem_x"), false, "isDurable answers false instead of throwing");
});
