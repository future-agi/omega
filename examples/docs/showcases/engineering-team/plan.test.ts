// The docs crew writes docs/<key>.md for each HELPERS key, whatever the plan says. A planner that
// names the page docs/readingTime.md would pass the crew's own check and fail the node's CI forever,
// so the plan's docs paths are aligned to the maintainers' names. Found on a live gpt-4.1 run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { alignDocPaths } from "./repo.ts";

test("docs paths the planner spells differently are aligned to the maintainers' file names", () => {
  assert.deepEqual(alignDocPaths(["docs/readingTime.md"]), ["docs/reading-time.md"]);
  assert.deepEqual(alignDocPaths(["docs/reading_time.md", "docs/Slugify.md"]), ["docs/reading-time.md", "docs/slugify.md"]);
  assert.deepEqual(alignDocPaths(["docs/reading-time.md", "docs/readingTime.md"]), ["docs/reading-time.md"]);
});

test("other paths are left alone", () => {
  assert.deepEqual(alignDocPaths(["src/slugify.js", "docs/other.md"]), ["src/slugify.js", "docs/other.md"]);
});
