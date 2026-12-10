// `files: false` keeps the bundle in memory (no files, no manifest, no check); `check` defaults to
// running whenever there is a manifest, `false` skips it, and `true` without a manifest throws.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./files-and-check.ts";

test("files and check, value by value", async () => {
  const result = await main();
  assert.deepEqual(result.checked, { files: 4, manifest: true, check: true, agents: 1 });
  assert.deepEqual(result.unchecked, { files: 4, manifest: true, check: undefined, agents: 1 });
  assert.deepEqual(result.inMemory, { files: 0, manifest: false, check: undefined, agents: 1 });
  assert.equal(
    result.refused,
    "OmegaApp.prepareFramework cannot run a framework check without a manifest. Enable file materialization or set check to false."
  );
});
