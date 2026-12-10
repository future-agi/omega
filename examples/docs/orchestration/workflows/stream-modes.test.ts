// streamMode "updates" yields one chunk per completed step; a list of modes yields tagged chunks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./stream-modes.ts";

test("streamWorkflow yields bare chunks for one mode and tagged chunks for a list", async (t) => {
  t.mock.method(console, "log", () => {});
  const { updated, modes } = await main();
  assert.deepEqual(updated, ["input", "ticket", "final"]);
  assert.deepEqual(new Set(modes), new Set(["updates", "tasks"]));
  assert.equal(modes.filter((mode) => mode === "updates").length, 3);
});
