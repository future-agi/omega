import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OMEGA_MEMORY_EVENT_GENESIS_HASH } from "@omega/memory";
import { main } from "./quickstart.ts";

test("two appended events survive a reopen, chained and unverified", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const filePath = join(mkdtempSync(join(tmpdir(), "omega-docs-")), "events.jsonl");
  const { events, verification } = await main(filePath);

  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["reopened: 2 events, chain ok: true"],
    ["seq 0 observe (unverified): Ada prefers morning calls."],
    ["seq 1 claim (unverified): Ada's team ships Thursdays."]
  ]);
  assert.deepEqual(verification, { ok: true, checkedEvents: 2 });
  // One JSON line per event, each linked to the one before it.
  const lines = readFileSync(filePath, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(events[0]!.prevEventHash, OMEGA_MEMORY_EVENT_GENESIS_HASH);
  assert.equal(events[1]!.prevEventHash, events[0]!.eventHash);
});
