// The shared execute port honours each script's shebang and the gate's per-check timeout.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./sandbox-port.ts";

test("a check runs by its shebang, and a slow check is stopped at its timeout", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "bash:  exit 0, REALITY_VERDICT: PASS",
    "node:  exit 0, REALITY_VERDICT: FAIL: node",
    "slow:  timed out true"
  ]);
});
