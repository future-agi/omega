import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./credentials.ts";

const both = { ROOM_API_KEY: "a-room-key", ROOM_API_SECRET: "a-room-secret" };

test("all present: ready; an optional one missing: review_required; a required one missing: blocked", async () => {
  assert.equal((await main({ ...both, ROOM_REGION: "eu" })).status, "ready");
  const review = await main(both);
  assert.deepEqual([review.status, review.missingOptional, review.valueIds], ["review_required", ["region"], ["apiKey", "apiSecret"]]);
  assert.equal((await main({ ROOM_API_KEY: "a-room-key" })).status, "blocked");
});

test("a lease policy the secrets cannot meet blocks them: environment variables carry no version", async () => {
  assert.equal((await main({ ...both, ROOM_REGION: "eu" })).strict, "blocked");
});
