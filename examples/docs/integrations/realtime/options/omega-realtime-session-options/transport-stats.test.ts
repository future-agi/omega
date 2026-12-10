import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaRealtimeSession } from "@omega/core";
import { main } from "./transport-stats.ts";

test("the window keeps the newest samples; the total counts every one", async () => {
  assert.deepEqual(await main(), { window: [95, 120], total: 3 });
});

test("a window size that is not a positive integer is refused", () => {
  assert.throws(
    () => new OmegaRealtimeSession({ agent: { id: "a", name: "A", instructions: "x", model: "m" }, transportStatsWindowSize: 0 }),
    /transportStatsWindowSize must be a positive integer/
  );
});
