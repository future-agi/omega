// A cluster of 2 supersession links passes the default size budget of 4, blocks a strict gate at
// maxClusterSize 1, only pends in review mode, and reviewerId changes no decision.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./cluster-size.ts";

test("maxClusterSize decides the strict gate; reviewerId does not", async () => {
  const exchanges = Array.from({ length: 4 }, (_, i) => answer(`0${i + 1}`, "It opens at 09:00."));
  const { result } = await withReplay({ exchanges }, main);

  assert.deepEqual(result, { strict: 2, strictSize1: 0, reviewSize1: 2, withReviewer: 2 });
});
