// The deletion authority is checked when the first workspace is created, before any container
// runtime runs. `dedicated-uid` is Linux-only; on Linux its config and marker placement are checked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./workspace-deletion.ts";

test("portable mode creates a private base, and refuses a base others can read", async (t) => {
  t.mock.method(console, "log", () => {});
  const results = await main();
  assert.equal(results["portable, new base"], "created in workspaces/");
  assert.equal(
    results["portable, shared base"],
    "Portable container workspace base must be a canonical 0700 directory owned by the effective uid."
  );
});

test("dedicated-uid refuses a non-positive uid and a marker inside the base (Linux)", async (t) => {
  t.mock.method(console, "log", () => {});
  const results = await main();
  if (process.platform !== "linux") {
    for (const label of ["dedicated-uid, uid 0", "dedicated-uid, marker in base"]) {
      assert.equal(results[label], "Dedicated-uid container workspace deletion is supported only on Linux.");
    }
    return;
  }
  assert.equal(
    results["dedicated-uid, uid 0"],
    "Container workspace deletion requires a positive expected uid and deployment marker path."
  );
  if ((process.getuid?.() ?? 0) > 0) {
    assert.equal(
      results["dedicated-uid, marker in base"],
      "Container workspace deletion marker must be an absolute trusted path outside the workspace base."
    );
  }
});
