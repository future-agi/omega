// The callback records the typed failure before the next strategy calls the model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./on-fallback.ts";

test("onFallback runs before the fallback", async () => {
  assert.deepEqual(await main(), {
    strategy: "sequential",
    order: ["researcher", "group-chat -> sequential", "researcher"]
  });
});
