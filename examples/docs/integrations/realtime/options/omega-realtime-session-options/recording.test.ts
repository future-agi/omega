import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./recording.ts";

test("metadata mode records a summary of each part; content mode records the part itself", async () => {
  const { summarized, full } = await main();
  assert.deepEqual(summarized, { type: "audio", hasData: true, hasUrl: false, mimeType: "audio/wav" });
  assert.deepEqual(full, { type: "audio", data: "UklGRg==", mimeType: "audio/wav" });
});

test("a sink without list receives every event, and events() then reads back nothing", async () => {
  const { shippedKinds, readBack } = await main();
  assert.deepEqual(shippedKinds, ["realtime.session.started", "realtime.input.appended"]);
  assert.deepEqual(readBack, []);
});
