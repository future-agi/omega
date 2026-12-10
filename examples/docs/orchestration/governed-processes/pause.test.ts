// A paused process keeps its main: memory.append is refused with `paused`, ctx.exec waits for resume,
// and after resume the command runs and the process ends `stopped` with main's value.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./pause.ts";

test("a pause refuses memory.append and holds ctx.exec until resume", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await main();

  assert.equal(result.record.status, "stopped");
  assert.equal(result.value, "report written");
  assert.equal(result.error, undefined);
  assert.deepEqual(result.record.events.map((event) => event.type), ["spawned", "started", "paused", "resumed", "stopped"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "memory.append while paused: paused",
    "after 200 ms: paused",
    "exec after resume: report written",
    "status: stopped"
  ]);
});
