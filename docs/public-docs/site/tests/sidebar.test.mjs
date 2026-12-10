/**
 * The sidebar and previous/next order, from NAV.
 *
 * The case builds the fixture with its own NAV (the site's NAV before the Docs v2 tabs), so it
 * checks how the builder turns any NAV into a sidebar, whatever the site's real NAV holds; the
 * real NAV's shape is checked in tests/nav.test.mjs and tests/real-repo.test.mjs.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { build, makeFixture, outline, read } from "./_fixture.mjs";

/** A NAV over the fixture's pages: slugs, a relabel, globs, nested groups, and slugs with no page. */
const FIXTURE_NAV = [
  { title: "Start here", items: [{ page: "index", title: "Overview" }, "installation", "quickstart", "concepts"] },
  { title: "Tutorials", items: [{ page: "tutorials/index", title: "Overview" }, "tutorials/*"] },
  { title: "Guides", items: ["guides/agents-and-specs", { title: "Integrations", items: ["guides/integrations/*"] }, "guides/*"] },
  { title: "Cookbook", items: [{ page: "cookbook/index", title: "All recipes" }, "cookbook/*"] },
  { title: "Deploy", items: ["deploy/self-hosting", "deploy/docker", "deploy/*"] },
  { title: "Reference", items: ["reference/cli", "reference/*", { title: "Memory", items: [{ page: "reference/memory/index", title: "Overview" }, "reference/memory/*"] }] },
  { title: "Trust", items: ["evidence-and-receipts", { page: "portability", title: "Provider portability" }] },
  { title: "Help", items: ["troubleshooting", { page: "faq", title: "FAQ" }, "help/changelog"] },
  {
    title: "Contributing",
    items: [
      { page: "contributing/index", title: "Contributing" },
      { page: "contributing/architecture", title: "Architecture" },
      { page: "contributing/open-core-boundary", title: "Open-core boundary" },
      { page: "contributing/security", title: "Security policy" },
      { title: "Decision records", items: ["contributing/adr/*"] },
      { page: "contributing/docs-site", title: "This docs site" }
    ]
  }
];

test("the sidebar follows NAV, with unlisted pages under More", async (t) => {
  const fixture = await makeFixture(t);
  const result = await build(fixture, { nav: FIXTURE_NAV });
  assert.deepEqual(
    result.groups.map((group) => ({ [group.title]: outline(group.items) })),
    [
      { "Start here": ["index", "installation"] },
      { Tutorials: ["tutorials/index", "tutorials/01-first", "tutorials/02-second"] },
      { Guides: [{ Integrations: ["guides/integrations/gateway"] }, "guides/agents"] },
      { Cookbook: ["cookbook/index", "cookbook/01-hello", "cookbook/02-two", "cookbook/10-ten"] },
      { Deploy: ["deploy/docker"] },
      { Reference: ["reference/cli", { Memory: ["reference/memory/index", "reference/memory/01-model"] }] },
      { Trust: ["evidence-and-receipts"] },
      { Help: ["troubleshooting", "help/changelog"] },
      {
        Contributing: [
          "contributing/index",
          "contributing/architecture",
          "contributing/open-core-boundary",
          "contributing/security",
          { "Decision records": ["contributing/adr/0001-first"] },
          "contributing/docs-site"
        ]
      },
      { More: ["stray"] }
    ]
  );
  assert.deepEqual(result.more.map((page) => page.slug), ["stray"]);
  assert.ok(result.missing.includes("quickstart") && result.missing.includes("guides/agents-and-specs"));
  assert.equal(result.sequence[0].slug, "index");

  // Rendered: relative sidebar links from a nested page, the nested group opened
  // on the page inside it, and previous/next across a group boundary.
  const gateway = await read(fixture, "guides/integrations/gateway");
  assert.match(gateway, /<div class="group-title">Guides<\/div><details class="subgroup" open><summary>Integrations<\/summary><a href="gateway.html" class="current"/);
  assert.match(gateway, /<a href="\.\.\/\.\.\/index.html">Overview<\/a>/);
  assert.match(gateway, /<a class="brand" href="\.\.\/\.\.\/index.html">/);
  assert.match(gateway, /window.OMEGA_ROOT="\.\.\/\.\.\/"/);
  const tutorials = await read(fixture, "tutorials/02-second");
  assert.match(tutorials, /<a href="01-first.html"><span class="dir">Previous<\/span>1 · First<\/a>/);
  assert.match(await read(fixture, "tutorials/01-first"), /<h1 id="1--first--a-subtitle-the-sidebar-leaves-out">/);
  assert.match(tutorials, /<a class="next" href="\.\.\/guides\/integrations\/gateway.html"><span class="dir">Next<\/span>Gateway/);
  assert.doesNotMatch(await read(fixture, "index"), /<details class="subgroup" open>/);
});
