// The examples' temporary root is a real directory with an empty sandboxes folder in it.
import assert from "node:assert/strict";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempRoot } from "./temp-root.ts";

test("tempRoot returns a real directory holding an empty sandboxes folder", () => {
  const root = tempRoot();
  assert.equal(realpathSync(root), root);
  assert.equal(lstatSync(join(root, "sandboxes")).isDirectory(), true);
  assert.deepEqual(readdirSync(join(root, "sandboxes")), []);
});
