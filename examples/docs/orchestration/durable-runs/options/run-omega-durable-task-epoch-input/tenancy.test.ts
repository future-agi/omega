// Each tenant's activity runs once under a key of its own; a re-run replays that tenant's own result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tenancy.ts";

test("tenancy gives each tenant its own journal entries in a shared journal", async () => {
  assert.deepEqual(await main(), {
    charged: ["acme", "globex"],
    keysDiffer: true,
    globex: { chargedFor: "globex" },
    acmeAgain: { replayed: true, result: { chargedFor: "acme" } }
  });
});
