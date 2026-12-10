// "Keep a shell session": the directory and the exported variable carry, restart clears them, and the
// session is gone when the run is closed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, session } from "./keep-a-shell-session.ts";

test("the check prints the carried directory and variable, then the reset", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "after cd and export: cwd reports",
    "next call: q3 in reports",
    "after restart: [] back at the root",
    "sessions open: 0"
  ]);
  assert.equal(session.size, 0);
});
