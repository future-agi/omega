// The default grouper joins the two queue notes; a three-record floor proposes nothing; a loose
// threshold joins all three; a strict one none; a custom clusterer replaces the grouper.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./clustering.ts";

test("clustering options", async () => {
  assert.deepEqual(await main(), {
    byDefault: [2],
    atLeastThree: [],
    looseTags: [3],
    strictTags: [],
    customClusterer: [3]
  });
});
