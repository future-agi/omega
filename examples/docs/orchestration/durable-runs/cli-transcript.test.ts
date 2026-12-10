// Two queued runs, one worker that drains both and exits 0 at its first empty poll, and a second
// worker that finds nothing and, with --fail-on-idle, exits 1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli-transcript.ts";

test("omega run --durable --queued and omega worker", () => {
  const blocks = main().join("\n").split("\n\n$ ");
  assert.equal(blocks.length, 4);
  assert.match(blocks[0]!, /Durable run: <run-1>\nRun store: runs\.sqlite\n(?:omega run: Stored skills:[^\n]*\n)?\(exit 0\)$/);
  assert.match(blocks[2]!, /Dispatched: 2\nStopped: idle[\s\S]*- <run-1>: succeeded\n- <run-2>: succeeded[\s\S]*\(exit 0\)$/);
  assert.match(blocks[3]!, /Dispatched: 0[\s\S]*No run was available to drain \(--fail-on-idle\)\.\n\(exit 1\)$/);
});
