/**
 * Cookbook recipe pages rendered in place from examples/cookbook.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { articleHrefs, build, FENCE, makeFixture } from "./_fixture.mjs";

test("each examples/cookbook/<slug>/README.md is its recipe's page, and the folder README is the cookbook index", async (t) => {
  const fixture = await makeFixture(t, {
    // The recipe pages come from the examples folder, so the docs tree carries no cookbook pages of its own.
    "docs/public-docs/index.md": "# Welcome\n\nSee the [cookbook](../../examples/cookbook/README.md).\n",
    "docs/public-docs/guides/agents.md": "# Agents\n\nTry [hello](../../../examples/cookbook/01-hello/README.md).\n",
    "docs/public-docs/cookbook/index.md": null,
    "docs/public-docs/cookbook/01-hello.md": null,
    "docs/public-docs/cookbook/02-two.md": null,
    "docs/public-docs/cookbook/10-ten.md": null,
    "examples/cookbook/README.md": "# Cookbook\n\nStart with [hello](01-hello/README.md).\n",
    "examples/cookbook/01-hello/README.md": [
      "# 01 · Hello",
      "",
      "<!-- include: examples/cookbook/01-hello/index.mjs#L1-L2 -->",
      `${FENCE}js`,
      "const one = 1;",
      "const two = 2;",
      FENCE,
      "",
      "Back to [all recipes](../README.md)."
    ].join("\n"),
    "examples/cookbook/_shared/README.md": "# Shared helpers\n",
    "examples/cookbook/_shared/model.mjs": "export {};\n"
  });
  const result = await build(fixture);
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
  assert.ok(existsSync(path.join(fixture.out, "cookbook/index.html")));
  assert.ok(existsSync(path.join(fixture.out, "cookbook/01-hello.html")));
  // Folders starting with "_" are helpers, not recipes.
  assert.equal(existsSync(path.join(fixture.out, "cookbook/_shared.html")), false);
  // Links into the examples folder resolve to the rendered recipe pages.
  assert.ok((await articleHrefs(fixture, "cookbook/index")).includes("01-hello.html"));
  assert.ok((await articleHrefs(fixture, "guides/agents")).some((href) => href.endsWith("cookbook/01-hello.html")));
});
