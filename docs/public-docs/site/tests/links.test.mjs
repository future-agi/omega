/**
 * Links rewritten relative to each page, into the repository, and images copied into the site.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { articleHrefs, build, makeFixture, read, REPO } from "./_fixture.mjs";

test("links are rewritten relative to each page, across directories and into the repository", async (t) => {
  const fixture = await makeFixture(t);
  const result = await build(fixture);
  assert.equal(result.ok, true);

  assert.deepEqual(await articleHrefs(fixture, "index"), [
    "guides/agents.html",
    "guides/integrations/gateway.html#setup",
    "cookbook/index.html",
    "tutorials/01-first.html",
    "reference/memory/index.html#memory-overview",
    "reference/memory/index.html",
    `${REPO}/blob/dev/packages/x/src/file.ts#L2`,
    `${REPO}/tree/dev/examples`,
    "contributing/docs-site.html",
    "#start",
    "https://example.com/page.md"
  ]);
  assert.deepEqual(await articleHrefs(fixture, "guides/agents"), [
    "../index.html#welcome",
    "../cookbook/01-hello.html",
    "../reference/memory/01-model.html#the-record_id-field",
    "#repeated-1"
  ]);
  assert.deepEqual(await articleHrefs(fixture, "guides/integrations/gateway"), ["../agents.html", "../../deploy/docker.html"]);
  assert.deepEqual(await articleHrefs(fixture, "tutorials/01-first"), [
    "02-second.html",
    "../reference/memory/index.html",
    `${REPO}/blob/dev/docs/developer-guide/examples/demo.mjs`,
    "../contributing/open-core-boundary.html",
    "../installation.html"
  ]);
  assert.deepEqual(await articleHrefs(fixture, "reference/memory/01-model"), ["index.html", "../../guides/agents.html"]);
  assert.deepEqual(await articleHrefs(fixture, "contributing/docs-site"), ["../index.html"]);

  // Provenance comments caption their fence with a link to the file CI runs.
  const hello = await read(fixture, "cookbook/01-hello");
  assert.match(hello, new RegExp(`Source: <a href="${REPO}/blob/dev/examples/cookbook/01-hello/index.mjs#L1-L2"`));
  assert.match(hello, new RegExp(`Verified by: <a href="${REPO}/blob/dev/examples/cookbook/01-hello/index.test.mjs"`));
  assert.doesNotMatch(hello, /&lt;!--/);

  // Every page links its own source at the same ref, once the repository is public
  // (`--repo-public`, A4 E12); until then the page chrome writes no repository links.
  assert.doesNotMatch(await read(fixture, "tutorials/01-first"), new RegExp(`href="${REPO}/blob/dev/docs/developer-guide/01-first.md"`));
  const publicSite = await makeFixture(t);
  assert.equal((await build(publicSite, { repoPublic: true })).ok, true);
  assert.match(await read(publicSite, "tutorials/01-first"), new RegExp(`href="${REPO}/blob/dev/docs/developer-guide/01-first.md"`));
  // Every link above went through the gate: 28 page links, 3 repository links,
  // 7 anchors (6 on pages, #L2 in a source file) and the 2 provenance captions.
  assert.deepEqual(result.checked, { pageLinks: 28, repositoryLinks: 3, anchors: 7, sources: 2 });
});

test("marked repository links are text in private builds and links in public builds", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": [
      "# Agents", "", "See [source line](../../../packages/x/src/file.ts?repo-public#L2).", "",
      "[# Source](../../../packages/x/src/file.ts?repo-public#L2)", "",
      "<!-- cards -->", "- [Source card](../../../packages/x/src/file.ts?repo-public#L2)", "<!-- /cards -->", ""
    ].join("\n")
  });
  const url = `${REPO}/blob/dev/packages/x/src/file.ts#L2`;
  const twin = () => readFile(path.join(fixture.out, "guides", "agents.md"), "utf8");
  assert.equal((await build(fixture)).ok, true);
  assert.deepEqual(await articleHrefs(fixture, "guides/agents"), []);
  assert.match(await read(fixture, "guides/agents"), /<p>See source line\.<\/p>/);
  assert.match(await twin(), /See source line\./);
  assert.match(await twin(), /<span># Source<\/span>/);
  assert.match(await read(fixture, "guides/agents"), /<span class="card">/);

  assert.equal((await build(fixture, { repoPublic: "false" })).ok, true);
  assert.deepEqual(await articleHrefs(fixture, "guides/agents"), []);
  assert.doesNotMatch(await twin(), /\]\(https?:\/\//);

  assert.equal((await build(fixture, { repoPublic: true })).ok, true);
  assert.deepEqual(await articleHrefs(fixture, "guides/agents"), [url, url, url]);
  assert.ok((await twin()).includes(`[source line](${url})`));
});

test("a marked repository link is checked in a private build", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": "# Agents\n\nSee [source line](../../../packages/x/src/file.ts?repo-public#L999).\n"
  });
  const result = await build(fixture, { keepGoing: true });
  assert.equal(result.ok, false);
  assert.ok(result.problems.some(({ reason }) => reason.includes("line 999 is past the end")));
  assert.deepEqual(await articleHrefs(fixture, "guides/agents"), []);
  assert.match(await readFile(path.join(fixture.out, "guides", "agents.md"), "utf8"), /See source line\./);
});

test("--repo-ref, --repo-url and --base-url change where links point", async (t) => {
  const fixture = await makeFixture(t);
  const result = await build(fixture, { repoRef: "v1.2.3", repoUrl: "https://git.example.com/fork/omega/", baseUrl: "/omega" });
  assert.equal(result.ok, true);
  const hrefs = await articleHrefs(fixture, "guides/agents");
  assert.deepEqual(hrefs.slice(0, 2), ["/omega/index.html#welcome", "/omega/cookbook/01-hello.html"]);
  const index = await articleHrefs(fixture, "index");
  assert.ok(index.includes("https://git.example.com/fork/omega/blob/v1.2.3/packages/x/src/file.ts#L2"));
  assert.ok(!index.some((href) => href.includes("/blob/main/") || href.includes("/blob/dev/")));
  assert.match(await read(fixture, "guides/agents"), /window\.OMEGA_ROOT="\/omega\/"/);
  await assert.rejects(build(fixture, { repoRef: "dev; rm -rf /" }), /not a branch, tag or commit/);
});

test("an image in the repository is copied into the site", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": "# Agents\n\n![Diagram](../../assets/diagram.svg)\n",
    "docs/assets/diagram.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>"
  });
  const result = await build(fixture);
  assert.deepEqual(result.problems, []);
  assert.match(await read(fixture, "guides/agents"), /<img src="\.\.\/assets\/docs\/assets\/diagram.svg"/);
  assert.ok(existsSync(path.join(fixture.out, "assets", "docs", "assets", "diagram.svg")));
});
