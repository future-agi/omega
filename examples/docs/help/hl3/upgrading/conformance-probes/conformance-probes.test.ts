// The upgrade pair for the conformance kits' probes: a declared capability or protocol passes only on a
// probe you pass, so a room kit run on the provider's defaults is `unverified` now. before.ts is code
// written for the old behaviour; after.ts declares what the room does and passes a probe for each item.
// The upgrading page shows the diff of the two files.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";
import { microphoneFrames } from "./support-room.ts";

test("before.ts: the room kit on its defaults, with no probe, is unverified, not passed", async () => {
  assert.equal(await before(), "unverified");
});

test("after.ts: with only what the room does declared, and a probe for each, the run passes", async () => {
  assert.equal(await after(), "passed");
});

test("support-room.ts: the stand-in microphone yields the audio frames the audio probe reads (port 4b: the snippet gate wants each helper imported by a test)", async () => {
  let frames = 0;
  for await (const frame of microphoneFrames()) {
    assert.ok(frame !== undefined);
    frames += 1;
    if (frames > 64) break;
  }
  assert.ok(frames > 0);
});
