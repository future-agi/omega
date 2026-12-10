// kinds admits only the listed kinds: the preference is recalled, and the episodic and kindless
// records are not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./kinds.ts";

test("kinds filters recall by record kind; a kindless record is excluded", async () => {
  const exchanges = [answer("01", "You like aisle seats."), answer("02", "You like aisle seats.")];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.deepEqual(result.every.memoriesRecalled?.map((r) => r.content).sort(), [
    "Ada asked about seats yesterday.",
    "Ada had window seats to Oslo.",
    "Ada likes aisle seats."
  ]);
  assert.deepEqual(result.preferences.memoriesRecalled?.map((r) => r.content), ["Ada likes aisle seats."]);
  assert.match(requests[1]!.view.system, /\[user\] t=\S+ recorded-at=\S+ Ada likes aisle seats\./);
  assert.doesNotMatch(requests[1]!.view.system, /Oslo|yesterday/);
});
