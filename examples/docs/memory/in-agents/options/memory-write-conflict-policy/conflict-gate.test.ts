// review lets the writes through; strict skips them on any open contradiction, whatever the
// contradiction budget; a link to a deleted record skips them in both modes unless allowed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./conflict-gate.ts";

test("the conflict gate decides whether the automatic writes are stored", async () => {
  const exchanges = Array.from({ length: 5 }, (_, i) => answer(`0${i + 1}`, "It opens at 08:00 or 09:00."));
  const { result } = await withReplay({ exchanges }, main);

  assert.deepEqual(result, { review: 2, strict: 0, strictWithBudget: 0, missingEndpoint: 0, missingAllowed: 2 });
});
