/**
 * The link gate: every broken link, anchor, excluded page or ignored file fails the build.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { build, BUILD, makeFixture } from "./_fixture.mjs";

test("a broken cross-directory link fails the build and writes nothing", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": "# Agents\n\nSee [a recipe that does not exist](../cookbook/99-missing.md).\n"
  });
  const result = await build(fixture);
  assert.equal(result.ok, false);
  assert.equal(result.written, false);
  assert.equal(existsSync(fixture.out), false);
  assert.deepEqual(result.problems, [
    { source: "docs/public-docs/guides/agents.md", href: "../cookbook/99-missing.md", reason: "no such file" }
  ]);

  // The same gate through the CLI, as CI runs it: exit 1, the link named.
  const cli = spawnSync(process.execPath, [BUILD, "--repo-root", fixture.root, "--out", fixture.out], { encoding: "utf8" });
  assert.equal(cli.status, 1, cli.stderr);
  assert.match(cli.stderr, /docs\/public-docs\/guides\/agents\.md -> \.\.\/cookbook\/99-missing\.md \(no such file\)/);
  assert.equal(existsSync(fixture.out), false);

  // --keep-going writes a preview but still exits 1.
  const preview = spawnSync(process.execPath, [BUILD, "--repo-root", fixture.root, "--out", fixture.out, "--keep-going"], { encoding: "utf8" });
  assert.equal(preview.status, 1);
  assert.ok(existsSync(path.join(fixture.out, "guides", "agents.html")));
});

test("a broken anchor fails the build, on a page and in a repository file", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": [
      "# Agents",
      "",
      "- [No such CLI heading](../reference/cli.md#no-such-heading)",
      "- [No such heading here](#nowhere)",
      "- [A README heading that moved](../../memory/README.md#old-name)",
      "- [Past the end of a source file](../../../packages/x/src/file.ts#L2-L9)",
      "- [No such repository heading](../../../examples/README.md#missing)",
      "- [An underscore GitHub keeps](../../memory/01-model.md#the-recordid-field)"
    ].join("\n")
  });
  const result = await build(fixture);
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.problems.map((problem) => `${problem.href} (${problem.reason})`).sort(),
    [
      "#nowhere (no heading #nowhere in docs/public-docs/guides/agents.md)",
      "../../../examples/README.md#missing (no heading #missing in examples/README.md)",
      "../../../packages/x/src/file.ts#L2-L9 (line 9 is past the end of packages/x/src/file.ts (3 lines))",
      "../../memory/01-model.md#the-recordid-field (no heading #the-recordid-field in docs/memory/01-model.md)",
      "../../memory/README.md#old-name (no heading #old-name in docs/memory/README.md)",
      "../reference/cli.md#no-such-heading (no heading #no-such-heading in docs/public-docs/reference/cli.md)"
    ]
  );
});

test("links to excluded pages, outside the repository, or with absolute paths fail", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/stray.md": [
      "# Stray",
      "",
      "- [Excluded](internal-notes.md)",
      "- [Outside](../../../elsewhere.md)",
      "- [Absolute](/docs/public-docs/index.md)",
      "- ![A missing image](img/missing.png)"
    ].join("\n")
  });
  const result = await build(fixture);
  assert.deepEqual(
    result.problems.map((problem) => `${problem.href} (${problem.reason})`),
    [
      "internal-notes.md (that page is excluded from the site)",
      "../../../elsewhere.md (points outside the repository)",
      "/docs/public-docs/index.md (absolute path; write it relative to this file)",
      "img/missing.png (no such file)"
    ]
  );
});

test("a link to a file git ignores fails, because the repository link would 404", async (t) => {
  const git = spawnSync("git", ["--version"]);
  if (git.status !== 0) return t.skip("git is not installed");
  const fixture = await makeFixture(t, {
    ".gitignore": "_site/\nsecret-output.txt\n",
    "secret-output.txt": "generated\n",
    "docs/public-docs/stray.md": "# Stray\n\nSee [the output](../../secret-output.txt).\n"
  });
  const init = spawnSync("git", ["init", "-q", fixture.root]);
  assert.equal(init.status, 0);
  const result = await build(fixture);
  assert.deepEqual(result.problems, [
    { source: "docs/public-docs/stray.md", href: "../../secret-output.txt", reason: "git ignores it, so the repository link would 404" }
  ]);
});
