// The evaluator's heap cap under a process heap flag is best-effort: the host polls the worker's heap, so one long
// builtin call (new Array(n).fill) is not stopped until it returns. The docs must say so, and the known-issues
// page keeps an entry for what remains.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const REPO = resolve(import.meta.dirname, "../../../..");
const file = (path: string): string => readFileSync(resolve(REPO, path), "utf8");
const LIMIT = /does not bound a single large allocation/;

test("known issues keeps an entry for the evaluator heap cap under a process heap flag, and says what it does not bound", () => {
  const page = file("docs/public-docs/help/known-issues.md");
  const at = page.indexOf("### The evaluator's heap cap under a process heap flag is best-effort");
  assert.ok(at >= 0, "the entry's heading");
  const entry = page.slice(at, page.indexOf("\n### ", at + 5));
  assert.match(entry, LIMIT);
  assert.match(entry, /22\.16/);
  assert.match(entry, /v8\.setFlagsFromString/);
  assert.match(entry, /<details><summary>Source<\/summary>/);
  assert.match(page, /<a id="a-process-heap-flag-overrides-the-evaluators-heap-limit"><\/a>/);
});

test("the option doc, the changeset (when unreleased) and the options page say the cap under a heap flag does not bound a single large allocation", () => {
  assert.match(file("packages/core/src/quality-gated-evaluator-worker.ts"), LIMIT);
  if (existsSync(resolve(REPO, ".changeset/evaluator-heap-cap-under-heap-flag.md"))) {
    assert.match(file(".changeset/evaluator-heap-cap-under-heap-flag.md"), LIMIT);
  }
  assert.match(file("docs/public-docs/production/evolution-and-rsi-options.md"), LIMIT);
});
