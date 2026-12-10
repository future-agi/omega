// Validated use re-earns freshness and a boost; a longer half-life lets the older observation's higher
// evidence weight win.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./usage-and-decay.ts";

test("usage and decay config reorder two memories", async () => {
  const { plain, used, slowDecay } = await main();
  const fresh = "Restart the queue worker when it stalls.";
  const proven = "Clearing the cache fixed the stalled queue.";
  assert.deepEqual(plain, [fresh, proven]);
  assert.deepEqual(used, [proven, fresh]);
  assert.deepEqual(slowDecay, [proven, fresh]);
});
