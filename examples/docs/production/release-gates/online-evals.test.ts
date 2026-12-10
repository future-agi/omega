// Online evals count only runs pinned to the release unless told otherwise, report their verdict in the
// output, and exit 1 when the window fails (0 for passed or warning).
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./online-evals.ts";

test("failed with no pinned runs, warning with an unpinned one, failed below min-observations", () => {
  const { lines, exits } = main();
  assert.deepEqual(exits, [0, 1, 0, 1]);
  assert.deepEqual(lines.filter((line) => line.startsWith("Omega release online eval:")), [
    "Omega release online eval: failed",
    "Omega release online eval: warning",
    "Omega release online eval: failed"
  ]);
  assert.ok(lines.includes("No fresh release-pinned online eval observations were available."));
  assert.ok(lines.includes("Online eval failed: 1/1 observation(s) passed, 0 failed. Unmet: at least 5 eligible observation(s) required, 1 found."));
});
