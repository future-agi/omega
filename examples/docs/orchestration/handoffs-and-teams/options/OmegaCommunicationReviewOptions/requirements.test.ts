// A two-agent team reviews as ready by default; requiring commitments and governance makes it warn on
// both.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./requirements.ts";

test("requirements decide ready or watch", async () => {
  assert.deepEqual(await main(), {
    defaults: "ready",
    strict: "watch (commitments, governance)",
    leasesOff: "ready"
  });
});
