// A parrot passes three of the seven smoke tasks: their graders look for a string the goal contains.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./adversaries.ts";

test("the adversary floor on the smoke bench", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const root = mkdtempSync(join(tmpdir(), "omega-docs-bench-floor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(await main(root), { parrot: ["executed-cat", "answer-pong", "answer-json"], silent: [] });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["parrot: 3/7 passed executed-cat answer-pong answer-json"],
    ["  failures: gave_up_early x4"],
    ["silent: 0/7 passed"],
    ["  failures: gave_up_early x7"]
  ]);
});

