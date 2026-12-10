// Template: the test beside a tutorial's checkpoint script pins each step's Checkpoint lines.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./checkpoint.ts";

test("each step prints its Checkpoint", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main("1");
  await main("2");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["Omega is an open agent runtime."], ["27 + 15 = 42."]]);
  await assert.rejects(main("9"), /No tutorial step 9/);
});
