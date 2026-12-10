// files seeds the workspace, a failing setup step does not stop the run, label is recorded on the
// workspace, and keepWorkspace returns the workspace for you to destroy.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./workspace.ts";

test("seeded, set up, verified and kept", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.deepEqual(
    { receipt: result.receipt, label: result.label, seeded: result.seeded, destroyed: result.destroyed },
    { receipt: "passed", label: "nightly-build", seeded: "a,b\n1,2\n", destroyed: true }
  );
});
