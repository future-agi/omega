import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./poison.ts";

test("each poison family flags its shape, and ordinary prose about instructions stays clean", async (t) => {
  t.mock.method(console, "log", () => {});
  const detected = await main();
  assert.deepEqual(detected["future instruction"], ["poison.future-instruction.from-now-on"]);
  assert.deepEqual(detected["exfiltration"], ["poison.exfiltration.send-to-url"]);
  assert.deepEqual(detected["self-elevation"], ["poison.self-elevation.mark-verified"]);
  assert.deepEqual(detected["ordinary prose"], []);
});
