import assert from "node:assert/strict";
import test from "node:test";
import { a4Tree, assertSilent, assertWarnsThenBlocks } from "./_fixture-a4.mjs";
import { repositoryUrls } from "./repo-paths.mjs";

const REPO = "https://github.com/future-agi/omega";
const LINKS = "docs/public-docs/how-to/links.md";
const CHAPTER = "docs/memory/01-model.md";

test("repo-paths: links that name existing files and lines, at any ref, pass (clean)", (t) => {
  const root = a4Tree(t, {
    [LINKS]: [
      "# Links",
      "",
      `The code is [retry.ts](${REPO}/blob/dev/examples/docs/how-to/retry.ts#L1-L3), on a branch [too](${REPO}/blob/step-zero/oss-release-readiness/examples/docs/how-to/retry.ts#L2),`,
      `in [its directory](${REPO}/tree/main/examples/docs/how-to), at the [root](${REPO}/tree/dev) and [raw](https://raw.githubusercontent.com/future-agi/omega/dev/scripts/run.sh).`,
      "",
      "```text",
      `${REPO}/blob/dev/not/checked/in/a/fence.ts`,
      "```",
      ""
    ].join("\n"),
    [CHAPTER]: "# 1 · Model\n\nThe retry lives at examples/docs/how-to/retry.ts:2.\n"
  });
  assertSilent(root, "repo-paths");
});

test("repo-paths: a missing path, a line past the end and a bad citation on an INCLUDE-rendered page warn, and fail --release (known positive)", (t) => {
  const root = a4Tree(t, {
    [LINKS]: ["# Links", "", `See [gone](${REPO}/blob/dev/examples/docs/how-to/gone.ts) and [too far](${REPO}/blob/dev/examples/docs/how-to/retry.ts#L5-L99).`, ""].join("\n"),
    [CHAPTER]: "# 1 · Model\n\nUpstream does this at graphiti_core/edges.py:54, and ours at examples/docs/how-to/retry.ts:40.\n"
  });
  const found = assertWarnsThenBlocks(root, "repo-paths");
  assert.deepEqual(found, [
    [CHAPTER, "citation-line-range", "examples/docs/how-to/retry.ts:40"],
    [CHAPTER, "citation-missing", "graphiti_core/edges.py:54"],
    [LINKS, "repo-link-line-range", "examples/docs/how-to/retry.ts#L5"],
    [LINKS, "repo-link-missing", "dev/examples/docs/how-to/gone.ts"]
  ]);
});

test("repo-paths: citations on pages the core citation check scans are left to it", (t) => {
  const root = a4Tree(t, { [LINKS]: "# Links\n\nThe core check owns this one: examples/docs/how-to/gone.ts:1.\n" });
  const result = assertSilent(root, "repo-paths");
  assert.equal(result.status, 0);
});

test("repo-paths: URL forms read from a line", () => {
  assert.deepEqual(
    repositoryUrls(`[a](${REPO}/blob/dev/a.ts#L3) <${REPO}/tree/x/y/z> https://raw.githubusercontent.com/future-agi/omega/dev/b.md`).map((url) => [url.tail, url.from, url.to]),
    [
      ["dev/a.ts", 3, 3],
      ["x/y/z", null, null],
      ["dev/b.md", null, null]
    ]
  );
});
