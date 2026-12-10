// The real docs gate, run on a throwaway tree: with no lock it skips the lock check, after
// --update-lock it passes, and it fails once the cited line moves or its text changes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./citation-lock.ts";

test("the citation lock fails a citation whose cited text moved or changed", async (t) => {
  t.mock.method(console, "log", () => {});
  const steps = await main();
  assert.deepEqual(steps["no lock yet"], { exit: 0, says: "citation-lock check skipped" });
  assert.deepEqual(steps["lock recorded"], { exit: 0, says: "no violations" });
  assert.deepEqual(steps["line inserted"], {
    exit: 1,
    says: "the locked text is now at `src/limits.ts:3`"
  });
  assert.deepEqual(steps["value changed"], {
    exit: 1,
    says: "the locked text is no longer in `src/limits.ts`"
  });
});
