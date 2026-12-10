import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./torn-tail.ts";

test("a torn last line is quarantined on open and cut by the first append; strictLoad refuses it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const filePath = join(mkdtempSync(join(tmpdir(), "omega-docs-")), "e.jsonl");
  await main(filePath);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["loaded 2 events; torn tail seen: true, cut: false"],
    ["quarantined line 3: torn_trailing (un-terminated trailing line (partial write))"],
    ["opening changed the file by 0 bytes"],
    ['after one more append: {"ok":true,"checkedEvents":3}, cut: true'],
    ["strictLoad: MEV_CORRUPT_PERSISTENCE"]
  ]);
  // strictLoad throws before touching the file: the torn fragment is still there to inspect.
  const text = readFileSync(filePath, "utf8");
  assert.ok(text.endsWith('\n{"protocol":"omega-memory-event'));
  assert.equal(text.split("\n").length, 4);
});
