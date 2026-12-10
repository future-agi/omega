// Every record the runtime writes through the wrapper carries a provenance stamp; reads go straight
// to the wrapped store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, createProvenanceStampingMemoryStore, readMemoryProvenance } from "@omega/memory";
import { withReplay } from "@omega/core/testing";
import { main } from "./store-wrapper.ts";
import { RECORDED, main as noKey } from "./store-wrapper-no-key.ts";

test("both automatic writes are stamped with the wrapper's defaults", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  assert.equal(result.length, 2);
  for (const record of result) {
    const stamp = readMemoryProvenance(record);
    assert.equal(stamp?.source, "runtime");
    assert.equal(stamp?.writerAgentId, "support");
    assert.equal(typeof stamp?.writtenAt, "string");
  }
});

test("only put is changed: list and delete reach the inner store", async () => {
  const inner = new InMemoryMemoryStore();
  const wrapped = createProvenanceStampingMemoryStore(inner, { source: "tool" });
  const saved = await wrapped.put({
    scope: "user",
    ownerId: "u1",
    content: "prefers window seats",
    tags: [],
    importance: 0.5
  });
  assert.equal(readMemoryProvenance(saved)?.source, "tool");
  assert.deepEqual((await wrapped.list()).map((r) => r.id), (await inner.list()).map((r) => r.id));
  await wrapped.delete(saved.id);
  assert.equal((await inner.list()).length, 0);
});

test("the no-key runner prints each stored record with its stamp", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "My order number is A-1042.   source=runtime writer=support",
    "Noted: order A-1042.         source=runtime writer=support"
  ]);
});
