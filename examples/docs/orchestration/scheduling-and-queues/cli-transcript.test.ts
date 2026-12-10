// schedule-plan says the schedule is not due at 01:45; due-run queues tonight's epoch at 02:00:07
// and reports it already queued at 02:15; the worker drains the one run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli-transcript.ts";

test("omega durable-task schedule-plan, due-run and a worker", () => {
  const blocks = main().join("\n").split("\n\n$ ");
  assert.equal(blocks.length, 4);
  assert.match(blocks[0]!, /Due: no \(not_due\)/);
  assert.match(blocks[1]!, /Queued: 1\nAlready queued: 0[\s\S]*epoch=digest-20260925T020000Z due=yes queued=yes[\s\S]*\(exit 0\)$/);
  assert.match(blocks[2]!, /Queued: 0\nAlready queued: 1[\s\S]*\(exit 0\)$/);
  assert.match(blocks[3]!, /Dispatched: 1[\s\S]*- <run-1>: succeeded[\s\S]*\(exit 0\)$/);
});
