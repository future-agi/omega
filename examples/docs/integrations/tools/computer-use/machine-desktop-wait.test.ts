// "Computer use": the wait example. The keyless checks read what the example calls; the desktop itself needs Docker (machine-desktop-wait.docker.test.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { main } from "./machine-desktop-wait.ts";

const source = readFileSync(new URL("./machine-desktop-wait.ts", import.meta.url), "utf8");

test("the example waits for the window and for the screen instead of sleeping, and reads the close result", () => {
  assert.equal(typeof main, "function");
  assert.match(source, /desktop\.waitForWindow\("Terminal"/);
  assert.match(source, /desktop\.waitForStill\(\{ timeoutMs: 5000, stableMs: 300 \}\)/);
  assert.match(source, /const \{ closed \} = await close\(\)/);
  assert.doesNotMatch(source, /setTimeout|type: "wait"/);
});
