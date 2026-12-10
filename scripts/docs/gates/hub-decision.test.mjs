import assert from "node:assert/strict";
import test from "node:test";
import { a4Tree, assertSilent, assertWarnsThenBlocks } from "./_fixture-a4.mjs";
import { relativeTargets, tables } from "./hub-decision.mjs";

const HUB = "docs/public-docs/how-to/index.md";

function hub(rows) {
  return [
    "# How-to guides",
    "<!-- page: type=landing status=ready -->",
    "",
    "Task pages, each with a tested example.",
    "",
    "| If you want to | Read | Tested example |",
    "| --- | --- | --- |",
    ...rows,
    "",
    "| Unrelated | table |",
    "| --- | --- |",
    "| no | links |",
    ""
  ].join("\n");
}

test("hub-decision: a hub whose decision rows each link a page and a tested example passes (clean)", (t) => {
  const root = a4Tree(t, {
    [HUB]: hub([
      "| Retry a failed call | [Retry](retry.md) | [`retry.test.ts`](../../../examples/docs/how-to/retry.test.ts) |",
      "| Start from a recipe | [Retry](retry.md) | [Cookbook 01](../../../examples/cookbook/01-demo/) |",
      "| Name the file in code | [Retry](retry.md#steps) | `examples/docs/how-to/retry.test.ts` |"
    ])
  });
  assertSilent(root, "hub-decision");
});

test("hub-decision: the site index is exempt; a hub with no decision table, or rows with no page or no tested example, warn and fail --release (known positive)", (t) => {
  const bare = "docs/public-docs/guides/index.md";
  const root = a4Tree(t, {
    [HUB]: hub([
      "| Retry a failed call | [Retry](retry.md) | [the model ids](../../../examples/docs/_shared/models.ts) |",
      "| Just an example | the recipe | [Cookbook 01](../../../examples/cookbook/01-demo/index.mjs) |",
      "| Retry again | [Retry](retry.md) | [`retry.test.ts`](../../../examples/docs/how-to/retry.test.ts) |"
    ]),
    [bare]: "# Guides\n<!-- page: type=landing status=ready -->\n\nEvery guide, [one](../how-to/retry.md) at a time.\n"
  });
  const found = assertWarnsThenBlocks(root, "hub-decision");
  assert.deepEqual(found, [
    [bare, "decision-table-missing", "decision-table"],
    [HUB, "decision-row-no-example", "Retry a failed call"],
    [HUB, "decision-row-no-page", "Just an example"]
  ]);
});

test("hub-decision: tables and row targets are read from prose", () => {
  const found = tables(["| a | b |", "| --- | --- |", "| [x](x.md) | `y/z.ts` |", "", null, "not a table"]);
  assert.deepEqual(found, [{ start: 0, rows: [{ index: 2, cells: [" [x](x.md) ", " `y/z.ts` "] }] }]);
  assert.deepEqual(relativeTargets("docs/public-docs/how-to/index.md", "[x](../x.md#a) [web](https://x.dev) `examples/a/b.ts`"), {
    links: ["docs/public-docs/x.md"],
    code: ["examples/a/b.ts"]
  });
});
