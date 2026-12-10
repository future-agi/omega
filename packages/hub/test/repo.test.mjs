// The repository's own entries pass R1-R13, and the catalog builds from them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCatalog, entryIds, validateAll } from "../src/index.mjs";
import { REPO_ROOT } from "./helpers.mjs";

test("every entry under hub/ passes the static rules", () => {
  const { entries, findings } = validateAll(REPO_ROOT);
  assert.ok(entries.length >= 2, "the repository has entries");
  assert.deepEqual(findings, []);
});

test("the catalog lists every visible entry", () => {
  const catalog = buildCatalog(REPO_ROOT, { commit: "b".repeat(40) });
  assert.deepEqual(catalog.entries.map((entry) => entry.id), entryIds(REPO_ROOT));
  const skills = catalog.entries.find((entry) => entry.id === "omega-coding-skills");
  assert.equal(skills?.filesRoot, "skills");
  assert.ok(skills?.files.some((file) => file.path === "omega-core/SKILL.md"));
});
