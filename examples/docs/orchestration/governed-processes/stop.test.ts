// A kill on the process table reaches the running main: its signal aborts with the code `killed`, the
// 30-second command is terminated, and start() resolves at once with the killed record and the error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./stop.ts";

test("a kill ends the process, aborts its signal and resolves start() at once", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const startedAt = Date.now();
  const { result } = await main();

  assert.ok(Date.now() - startedAt < 10_000, "the 30-second command did not hold start() up");
  assert.equal(result.record.status, "killed");
  assert.equal(result.record.endReason, "exporting to the wrong customer");
  assert.equal((result.error as { code?: string }).code, "killed");
  assert.equal(result.value, undefined);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "main told: killed",
    "status: killed",
    "error: killed: Agent process <id> killed: exporting to the wrong customer.",
    "start() resolved within a second: true"
  ]);
});
