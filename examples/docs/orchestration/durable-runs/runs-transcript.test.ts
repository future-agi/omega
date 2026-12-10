// Two queued runs steered from the CLI: one paused, listed, re-queued; the other cancelled, after which
// resuming it is refused with exit 1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./runs-transcript.ts";

test("omega runs pause, list, resume and cancel", () => {
  const blocks = main().join("\n").split("\n\n$ ");
  assert.equal(blocks.length, 8);
  assert.match(blocks[2]!, /^omega runs pause <run-1> .*\npaused: <run-1>  paused .*\n(?:Paused by [^\n]*\n)?\(exit 0\)$/);
  // `runs list` prints the newest run first.
  assert.match(blocks[3]!, /ID\s+STATUS\s+AGENT\s+STARTED\s+STEPS\s+COST\n<run-2>  queued [^\n]*\n<run-1>  paused [^\n]*\n  reason PAUSED\n\(exit 0\)$/);
  assert.match(blocks[4]!, /re-queued: <run-1>  queued [^\n]*\n(?:Resumed by [^\n]*\n)?\(exit 0\)$/);
  assert.match(blocks[5]!, /cancelled: <run-2>  cancelled [^\n]*\n(?:Stopped by [^\n]*\n)?\(exit 0\)$/);
  assert.match(blocks[6]!, /error: Durable run <run-2> is cancelled and cannot be resumed\.\n\(exit 1\)$/);
  assert.match(blocks[7]!, /--status queued[^\n]*\nID\s+STATUS\s+AGENT\s+STARTED\s+STEPS\s+COST\n<run-1>  queued [^\n]*\n\(exit 0\)$/);
});
