// Worker A is killed mid-call; a plain worker drains nothing and prints the run it left running with
// the command that takes it over; that command, run after the printed wait, drains the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./killed-worker-transcript.ts";

test("a plain omega worker after kill -9 points to --recover-stale-after-ms, and that command drains the run", { timeout: 60_000 }, async () => {
  const { lines, modelRequests, finalStatus } = await main();
  const blocks = lines.join("\n").split("\n\n$ ");
  assert.equal(blocks.length, 4);
  assert.match(blocks[1]!, /--worker-id worker-a\n\(killed with SIGKILL\)$/);
  assert.match(blocks[2]!, /Dispatched: 0\n[\s\S]*Exit 0: No queued run to drain; 1 run is running; its last heartbeat was <n> s ago\.\n/);
  assert.match(blocks[2]!, /\nRun <run-1> is still running \(worker worker-a\); its last heartbeat was <n> s ago\. If that worker is dead, run this in <n> s to take it over: omega worker --run-store runs\.sqlite --provider chat-completions --provider-id support-model --base-url http:\/\/127\.0\.0\.1:<port>\/v1 --model fake-model --recover-stale-after-ms 15000\n\(exit 0\)$/);
  assert.match(blocks[3]!, /--recover-stale-after-ms 15000\n[\s\S]*Dispatched: 1\n[\s\S]*- <run-1>: succeeded\n\nExit 0: Drained 1 run; none failed\.\n\(exit 0\)$/);
  assert.equal(finalStatus, 0);
  assert.equal(modelRequests, 2);
});
