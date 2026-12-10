import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./sizes.ts";

test("elements pack whole; an oversized element splits by key, and an oversized value is cut", async () => {
  assert.deepEqual(await main(), {
    roomy: ["element"],
    tight: ["element", "element", "element @ 2", "element @ 2", "hard-cut @ 2 @ note", "hard-cut @ 2 @ note"]
  });
});
