/**
 * Packet B7, the parts that need the lines listed in the B7 report in files other packets own
 * (blocks/directives/page.mjs, highlight/_lines.mjs, blocks/code.mjs, blocks/_inline.mjs,
 * build.mjs). Add this file together with that patch: before it, these cases fail.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { build, FENCE, makeFixture, read } from "./_fixture.mjs";

test("page metadata: applies-to chips in the badge row, a retired page's banner linking its replacement, and bad keys fail", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": "# Agents\n<!-- page: type=core-component status=ready evidence=ci applies-to=sdk,cli -->\n\nBody.\n",
    "docs/public-docs/deploy/docker.md": "# Docker\n<!-- page: type=how-to status=retired replaced-by=../guides/agents.md -->\n\nOld.\n"
  });
  const result = await build(fixture);
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  const agents = await read(fixture, "guides/agents");
  assert.match(agents, /<div class="page-badges"[^>]*data-applies-to="sdk,cli"[^>]*><span class="badge badge-evidence" data-evidence="ci"[^>]*>Tested in CI<\/span><span class="applies-to"><span class="chip-label">Applies to<\/span> <span class="chip-surface" data-surface="sdk">SDK<\/span><span class="chip-surface" data-surface="cli">CLI<\/span><\/span><\/div>/);
  const docker = await read(fixture, "deploy/docker");
  assert.match(docker, /<div class="retired-banner" role="note"><strong>Retired\.<\/strong> [^<]*Read <a href="\.\.\/guides\/agents\.html">Agents<\/a> instead\.<\/div>/);

  const broken = await makeFixture(t, { "docs/public-docs/deploy/docker.md": "# Docker\n<!-- page: status=retired replaced-by=../guides/nowhere.md -->\n" });
  const failed = await build(broken);
  assert.equal(failed.ok, false, "the replacement link goes through the link gate");
  assert.ok(failed.problems.some((problem) => /nowhere\.md/.test(problem.href)));
  const typo = await makeFixture(t, { "docs/public-docs/guides/agents.md": "# Agents\n<!-- page: applies-to=sdk,desktop -->\n" });
  await assert.rejects(build(typo), /applies-to=desktop is not one of/);
});

test("line anchors: each numbered line of an include has an id and a self-link, once per page", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": [
      "# Agents",
      "",
      "<!-- include: examples/cookbook/01-hello/index.mjs#L1-L2 -->",
      `${FENCE}js`,
      "const one = 1;",
      "const two = 2;",
      FENCE,
      "",
      "<!-- include: examples/cookbook/01-hello/index.mjs#L2-L3 -->",
      `${FENCE}js`,
      "const two = 2;",
      "console.log(one + two);",
      FENCE
    ].join("\n")
  });
  assert.equal((await build(fixture)).ok, true);
  const html = await read(fixture, "guides/agents");
  const ids = [...html.matchAll(/<a class="ln" id="([^"]+)" href="#\1" data-n="(\d+)" aria-hidden="true" tabindex="-1"><\/a>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(ids, [
    ["examples-cookbook-01-hello-index-mjs-L1", "1"],
    ["examples-cookbook-01-hello-index-mjs-L2", "2"],
    ["examples-cookbook-01-hello-index-mjs-L3", "3"]
  ]);
  assert.match(html, /<span class="ln" data-n="2" aria-hidden="true"><\/span>/, "the repeated line keeps its number without a second id");
});

test("glossary links carry the term's one-line definition; the glossary's own links do not", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/reference/glossary.md": "# Glossary\n\n### Receipt\n\nA durable record of one governed action. More text.\n\nSee [receipt](#receipt).\n",
    "docs/public-docs/guides/agents.md": "# Agents\n\nEvery call leaves a [receipt](../reference/glossary.md#receipt) behind.\n"
  });
  assert.equal((await build(fixture)).ok, true);
  assert.match(
    await read(fixture, "guides/agents"),
    /<a class="term" href="\.\.\/reference\/glossary\.html#receipt">receipt<span class="term-def">A durable record of one governed action\.<\/span><\/a> behind/
  );
  assert.doesNotMatch(await read(fixture, "reference/glossary"), /class="term"/);
  assert.doesNotMatch(await readTwin(fixture, "guides/agents"), /term-def/, "the twin keeps the plain link");
});

test("tree and diff-of read the build's --repo-root, not the builder's checkout", async (t) => {
  const fixture = await makeFixture(t, {
    "examples/docs/demo/a.ts": "export const a = 1;\n",
    "examples/docs/demo/b.ts": "export const a = 2;\n",
    "docs/public-docs/guides/agents.md": "# Agents\n\n<!-- tree: examples/docs/demo -->\n\n<!-- diff-of: examples/docs/demo/a.ts examples/docs/demo/b.ts -->\n"
  });
  assert.equal((await build(fixture)).ok, true);
  const html = await read(fixture, "guides/agents");
  assert.ok(html.includes("demo/\n├── a.ts\n└── b.ts"));
  assert.match(html, /<span class="t-del">-export const a = 1;<\/span>\n<span class="t-add">\+export const a = 2;<\/span>/);
});

async function readTwin(fixture, slug) {
  const { readFile } = await import("node:fs/promises");
  const path = await import("node:path");
  return readFile(path.join(fixture.out, ...`${slug}.md`.split("/")), "utf8");
}
