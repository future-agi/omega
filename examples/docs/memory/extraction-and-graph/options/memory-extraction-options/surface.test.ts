import assert from "node:assert/strict";
import { test } from "node:test";
import { extractMemoryCascade } from "@omega/memory";
import { main } from "./surface.ts";

test("tags add entities, maxEntities caps, and resolveAliases controls fuzzy merges only", async () => {
  assert.deepEqual(await main(), {
    tags: ["finance"],
    capped: ["Alpha Corp", "Beta Corp"],
    fuzzy: ["Kestrel Logistics International (+kestrel logistics internationl)"],
    exactOnly: ["Kestrel Logistics International", "Kestrel Logistics Internationl"],
    acronymAlways: ["Acme Payments Group (+apg)"]
  });
});

test("the cascade refuses non-string text", async () => {
  await assert.rejects(extractMemoryCascade(42 as unknown as string), { code: "MEMEXT_INVALID_INPUT" });
});
