/**
 * Output paths, and the refusal to clear an output directory that is not a previous build.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { build, BUILD, makeFixture } from "./_fixture.mjs";

test("pages in subdirectories and include directories build to matching paths", async (t) => {
  const fixture = await makeFixture(t);
  const result = await build(fixture);
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
  assert.equal(result.written, true);

  for (const slug of [
    "index",
    "installation",
    "guides/agents",
    "guides/integrations/gateway",
    "cookbook/index",
    "cookbook/01-hello",
    "deploy/docker",
    "reference/cli",
    "tutorials/index",
    "tutorials/01-first",
    "reference/memory/index",
    "reference/memory/01-model",
    "contributing/index",
    "contributing/architecture",
    "contributing/open-core-boundary",
    "contributing/security",
    "contributing/adr/0001-first",
    "contributing/docs-site",
    "stray",
    "404"
  ]) {
    assert.ok(existsSync(path.join(fixture.out, `${slug}.html`)), `${slug}.html was not written`);
  }
  for (const file of ["search-index.json", ".nojekyll"]) assert.ok(existsSync(path.join(fixture.out, file)));

  // EXCLUDE: never built, and no stray output from the builder's own directory.
  assert.equal(existsSync(path.join(fixture.out, "internal-notes.html")), false);
  assert.deepEqual(result.excluded, ["docs/public-docs/internal-notes.md"]);
  assert.equal(existsSync(path.join(fixture.out, "site")), false);
});

test("--out is refused when deleting it would take anything but a previous build", async (t) => {
  const fixture = await makeFixture(t);
  const cases = [
    [fixture.root, /it contains the repository/],
    [path.join(fixture.root, "docs"), /it contains the repository|overlaps the docs sources/],
    [path.join(fixture.root, "docs", "public-docs", "_site"), /overlaps the docs sources/],
    [path.join(fixture.root, "examples"), /not empty and holds no previous build/],
    [path.join(fixture.root, "CONTRIBUTING.md"), /it is a file/]
  ];
  for (const [out, reason] of cases) {
    await assert.rejects(build({ ...fixture, out }), reason, out);
    const cli = spawnSync(process.execPath, [BUILD, "--repo-root", fixture.root, "--out", out], { encoding: "utf8" });
    assert.equal(cli.status, 1, out);
    assert.match(cli.stderr, /refusing to use --out/);
  }
  assert.ok(existsSync(path.join(fixture.root, "examples", "README.md")), "the refused directory is untouched");
  assert.ok(existsSync(path.join(fixture.root, "CONTRIBUTING.md")));

  // A new directory, and then the same directory holding the previous build, are both fine.
  assert.equal((await build(fixture)).written, true);
  assert.equal((await build(fixture)).written, true);
});
