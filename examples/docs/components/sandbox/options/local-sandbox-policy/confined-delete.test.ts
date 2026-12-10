// confinedDeletePrograms: with kernel confinement rm becomes a line a gate must ask about; without
// it the denylist refuses rm as usual.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./confined-delete.ts";

test("rm is asked about when confined, and refused otherwise", async (t) => {
  t.mock.method(console, "log", () => {});
  const { line, confined } = await main();
  assert.equal(line, confined ? "asks first: confined_file_delete" : "refused: Sandbox command is denied by policy: rm");
});
