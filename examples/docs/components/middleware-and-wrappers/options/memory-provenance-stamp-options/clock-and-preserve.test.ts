// `now` sets writtenAt; preserveExisting: true keeps an incoming stamp, and the default replaces it
// with the current write's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readMemoryProvenance } from "@omega/memory";
import { main } from "./clock-and-preserve.ts";

test("now fixes writtenAt, and the note is recorded", async (t) => {
  t.mock.method(console, "log", () => {});
  const { original } = await main();
  const stamp = readMemoryProvenance(original);
  assert.equal(stamp?.writtenAt, "2026-01-01T00:00:00.000Z");
  assert.equal(stamp?.note, "from the old CRM");
});

test("preserveExisting keeps the first author; the default records the current write", async (t) => {
  t.mock.method(console, "log", () => {});
  const { kept, replaced } = await main();
  assert.equal(readMemoryProvenance(kept)?.source, "import");
  assert.equal(readMemoryProvenance(kept)?.writerAgentId, "migrator");
  assert.equal(readMemoryProvenance(kept)?.writtenAt, "2026-01-01T00:00:00.000Z");
  assert.equal(readMemoryProvenance(replaced)?.source, "runtime");
  assert.equal(readMemoryProvenance(replaced)?.writerAgentId, undefined);
  assert.notEqual(readMemoryProvenance(replaced)?.writtenAt, "2026-01-01T00:00:00.000Z");
});

test("prints each stamp", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "first write       source=import writer=migrator",
    "preserveExisting  source=import writer=migrator",
    "default           source=runtime writer=-",
    "writtenAt: 2026-01-01T00:00:00.000Z"
  ]);
});
