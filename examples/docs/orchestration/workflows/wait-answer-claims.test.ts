// `omega workflow resume --value` (or `--value-json`, with `--resume-key` to pick one of several
// waits) answers a wait step. The pages that describe wait steps must not say that no command can:
// the workflows page's CLI section, cookbook 38, and the pages that point at them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

const REPO = resolve(import.meta.dirname, "../../../..");
const read = (path: string) => readFileSync(join(REPO, path), "utf8");
const WORKFLOWS = "docs/public-docs/orchestration/workflows.md";
const PAGES = [
  WORKFLOWS,
  "docs/public-docs/how-to/workflows/inspect-a-workflow-run.md",
  "examples/cookbook/38-wait-for-customer-reply/README.md",
  "examples/cookbook/38-wait-for-customer-reply/index.mjs",
  "examples/cookbook/README.md",
  "examples/cookbook/35-human-approved-release-workflow/README.md"
];

test("the pages that describe wait steps say omega workflow resume --value answers one", () => {
  // Since 725162d29 the public CLI reference abbreviates a usage line over 160 characters to `[options]`; the
  // complete line is the command's own help, read here from its source.
  assert.match(read("packages/cli/src/cli-main.ts"), /omega workflow resume <runId> [^\n]*\[--value text\|--value-json json\] \[--resume-key key\]/, "omega workflow resume answers a wait");
  assert.match(read("docs/public-docs/reference/cli.md"), /^### `omega workflow`$/m, "the CLI reference has an omega workflow section");

  const stale = [/no command supplies a wait/i, /cannot answer one/i, /no `omega` CLI command can/i, /\(SDK only\)/i];
  for (const page of PAGES) {
    const text = read(page);
    for (const claim of stale) assert.doesNotMatch(text, claim, `${page} says ${claim}, but omega workflow resume --value answers a wait`);
    // reference/cli/workflow.md is a stub; the flags are in reference/cli.md#omega-workflow.
    assert.doesNotMatch(text, /reference\/cli\/workflow\.md\)[^\n]{0,4}(lists )?every flag/, `${page} sends readers to a stub for every flag`);
  }

  const row = read("docs/public-docs/orchestration/workflows-execution.md").split("\n").find((line) => line.startsWith("| `resume <runId>")) ?? "";
  for (const flag of ["--value", "--value-json", "--resume-key"]) assert.ok(row.includes(flag), `the workflows page's resume row names ${flag}`);
});
