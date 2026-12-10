import assert from "node:assert/strict";
import { test } from "node:test";
import { main, RECORDED_ONLY } from "./recorded.ts";

test("the recorded-only fields change no decision, and are recorded on start", async () => {
  const { same, recorded } = await main();
  assert.equal(same, true);
  assert.deepEqual(recorded, JSON.parse(JSON.stringify(RECORDED_ONLY)));
});
