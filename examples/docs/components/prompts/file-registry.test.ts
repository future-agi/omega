// FilePromptRegistry: registries that share a file see each other's versions.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./file-registry.ts";

test("a second registry on the same file numbers after the first, and reads see every write", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-prompts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { v1, v2, latest, unknown, file } = await main(join(dir, "prompts.json"));

  assert.deepEqual([v1.version, v2.version], [1, 2]);
  assert.equal(v2.previousVersionId, v1.id);
  assert.equal(latest?.id, v2.id);
  assert.equal(unknown, undefined, "an unknown id is undefined, not an error");
  assert.equal(file.version, 1);
  assert.equal(file.versions.length, 2);
});
