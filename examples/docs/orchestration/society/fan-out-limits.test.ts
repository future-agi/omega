// Unset gives 4; 1 to 32 pass through; anything else is a RangeError naming the setting.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fan-out-limits.ts";

test("fan-out width parsing", async () => {
  const lines = await main();
  assert.deepEqual(lines.slice(0, 3), ["undefined -> 4", "8 -> 8", "32 -> 32"]);
  for (const line of lines.slice(3)) assert.match(line, /must be an integer between 1 and 32/);
});
