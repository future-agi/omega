import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./pressure.ts";

test("the due state follows lastRunAt, intervalMs and force; plan options change the pressure", async () => {
  assert.deepEqual(await main(), {
    neverRun: "review_required, due true (never_run)",
    ranRecently: "review_required, due false (not_due)",
    forced: "review_required, due true (forced)",
    noDuplicates: "idle, due false (not_due)"
  });
});
