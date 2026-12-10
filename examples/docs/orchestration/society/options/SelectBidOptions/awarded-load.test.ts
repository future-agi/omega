// On a tie in cost, the higher confidence wins unless the load differs; a lower cost always wins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./awarded-load.ts";

test("awardedLoad breaks a tie on cost only", async () => {
  assert.deepEqual(await main(), { tiedNoLoad: "cy", tiedCyBusy: "ana", cheaperAnaBusy: "ana" });
});
