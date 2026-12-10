/**
 * The spec 4.1 blocks: one test per directive, the GitHub view of each (strip the
 * comments and plain Markdown is left), and the client script and styles as drop-in
 * asset parts.
 *
 *   NODE_NO_WARNINGS=1 node --test docs/public-docs/site/blocks.test.mjs   (these tests alone)
 *   node --test docs/public-docs/site/build.test.mjs                      (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EVIDENCE } from "../blocks/_badges.mjs";
import { DIRECTIVE_NAMES } from "../blocks/directive.mjs";
import { parsePageMeta } from "../blocks/directives/page.mjs";
import { BLOCKS } from "../blocks/index.mjs";
import { renderMarkdown } from "../markdown.mjs";
import { build, FENCE as F, makeFixture, read } from "./_fixture.mjs";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const md = (...rows) => rows.join("\n");

/** Render with resolvers that record what they were asked, so a test sees the link gate's view. */
function render(source) {
  const seen = [];
  const { html, headings } = renderMarkdown(source, {
    linkResolver: (href) => (seen.push(href), `R(${href})`),
    sourceResolver: (_kind, target) => `S(${target})`
  });
  return { html, headings, seen };
}

/** The HTML from the first `from` up to the first `to` (to the end when `to` is omitted). */
const between = (html, from, to) => html.slice(html.indexOf(from), to ? html.indexOf(to) : undefined);
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
const words = (html) => new Set(text(html).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

test("the directive block reads before comments, callouts before quotes, and every directive is discovered", () => {
  const order = (name) => BLOCKS.find((block) => block.name === name).order;
  assert.ok(order("directive") < order("comment"));
  assert.ok(order("callout") < order("blockquote"));
  assert.ok(order("details") < order("paragraph"));
  for (const name of ["page", "evidence", "hero", "tabs", "tab", "steps", "cards", "fields", "table", "prompt"]) {
    assert.ok(DIRECTIVE_NAMES.includes(name), `no directive module reads <!-- ${name} -->`);
  }
});

test("callout: the five GitHub alert kinds, an optional bold title, and a plain quote for anything else", () => {
  for (const kind of ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"]) {
    const { html } = render(md(`> [!${kind}]`, "> Body with `code`."));
    const name = kind.toLowerCase();
    assert.match(html, new RegExp(`^<div class="callout callout-${name}" role="note"><p class="callout-title"><svg[^>]*aria-hidden="true"`));
    assert.match(html, new RegExp(`<span>${name[0].toUpperCase()}${name.slice(1)}</span></p><p>Body with <code>code</code>.</p></div>$`));
  }
  const limits = render(md("> [!warning]", "> **Limits.**", "> - The export is not filtered.")).html;
  assert.match(limits, /<span>Limits<\/span><\/p><ul><li>The export is not filtered.<\/li><\/ul><\/div>$/);
  const lead = render(md("> [!NOTE]", "> **Heads up** read this.")).html;
  assert.match(lead, /<span>Note<\/span><\/p><p><strong>Heads up<\/strong> read this.<\/p>/);
  assert.match(render(md("> [!DANGER]", "> x")).html, /^<blockquote>/);
  assert.match(render("> [!NOTE] on the same line").html, /^<blockquote>/);
});

test("tabs: ARIA tabs, sync groups, markers that still caption their fence, and hash targets inside panels", () => {
  const source = md(
    "<!-- tabs sync=run -->",
    "<!-- tab: No API key -->",
    "<!-- include: examples/x.mjs#L1-L2 -->",
    `${F}js`,
    "const a = 1; // <!-- /tabs --> in a fence is text",
    F,
    "<!-- tab: Vertex AI -->",
    `${F}bash`,
    "OMEGA=1 node x.mjs",
    F,
    "<!-- /tabs -->",
    "",
    "<!-- tabs -->",
    "<!-- tab: Local -->",
    "### Local setup",
    "Run it here.",
    "<!-- tab: Docker -->",
    `${F}md`,
    "<!-- tab: Not a tab -->",
    F,
    "<!-- /tabs -->"
  );
  const { html, headings } = render(source);
  assert.match(html, /^<div class="tabs tabs-code" data-sync="run"><div class="tab-list" role="tablist" hidden>/);
  assert.match(html, /<button type="button" role="tab" id="Tab-1-1" aria-controls="Panel-1-1" aria-selected="true" tabindex="0">No API key<\/button>/);
  assert.match(html, /<button type="button" role="tab" id="Tab-1-2" aria-controls="Panel-1-2" aria-selected="false" tabindex="-1">Vertex AI<\/button>/);
  assert.match(html, /<div class="tab-panel" role="tabpanel" id="Panel-1-1" aria-labelledby="Tab-1-1" tabindex="0"><p class="tab-label">No API key<\/p>/);
  assert.doesNotMatch(html, /role="tabpanel"[^>]* hidden/, "panels must be visible without the client script");
  const first = between(html, 'id="Panel-1-1"', 'id="Panel-1-2"');
  assert.match(first, /class="code-source">Source: <a href="S\(examples\/x\.mjs#L1-L2\)"/, "the include marker under the tab directive captions its fence");
  assert.match(first, /&lt;!-- \/tabs --&gt; in a fence is text/);
  assert.match(html, /<div class="tabs"><div class="tab-list" role="tablist" hidden><button [^>]*id="Tab-2-1"/);
  assert.match(html, /id="Panel-2-2"[^>]*><p class="tab-label">Docker<\/p><div class="code-block"[^]*&lt;!-- tab: Not a tab --&gt;/);
  assert.deepEqual(headings.map((heading) => heading.id), ["local-setup"]);
  assert.match(between(html, 'id="Panel-2-1"', 'id="Panel-2-2"'), /<h3 id="local-setup">/);
});

test("tabs: a broken group fails the build with the page and the reason", () => {
  const fails = (source, pattern) => assert.throws(() => render(md("# Guide", "", source)), pattern);
  fails(md("<!-- tabs -->", "<!-- tab: A -->", "text"), /page "Guide": <!-- tabs --> has no <!-- \/tabs -->/);
  fails("<!-- tab: Stray -->", /<!-- tab: Stray --> is not inside a <!-- tabs -->/);
  fails("<!-- /tabs -->", /<!-- \/tabs --> closes nothing/);
  fails(md("<!-- tabs -->", `${F}js`, "x", F, "<!-- tab: A -->", "a", "<!-- /tabs -->"), /must start with <!-- tab: Label -->, not "```js"/);
  fails(md("<!-- tabs -->", "<!-- tab: A -->", "a", "<!-- tab: A -->", "b", "<!-- /tabs -->"), /two tabs in one group are labelled "A"/);
  fails(md("<!-- tabs -->", "<!-- tab: A -->", "<!-- include: x.mjs#L1-L2 -->", "<!-- tab: B -->", `${F}js`, "x", F, "<!-- /tabs -->"), /captions nothing/);
  fails(md("<!-- tabs sink=run -->", "<!-- tab: A -->", "a", "<!-- /tabs -->"), /has no attribute "sink" \(it takes sync\)/);
});

test("steps: an ordered rail split at the first heading level, headings keep their anchors", () => {
  const { html, headings } = render(
    md("<!-- steps -->", "Before you begin.", "", "### Install", "Run the installer.", "#### A detail", "", `${F}md`, "### Not a step", F, "### Run", "Start it.", "<!-- /steps -->")
  );
  assert.match(html, /^<p>Before you begin.<\/p>\n<ol class="steps"><li class="step"><h3 id="install">/);
  assert.equal((html.match(/<li class="step">/g) ?? []).length, 2);
  assert.match(html, /<h4 id="a-detail">[^]*### Not a step[^]*<\/li><li class="step"><h3 id="run">/);
  assert.deepEqual(headings.map((heading) => [heading.depth, heading.id]), [[3, "install"], [4, "a-detail"], [3, "run"]]);
  assert.throws(() => render(md("<!-- steps -->", "No headings.", "<!-- /steps -->")), /needs a heading/);
});

test("cards: a grid of links that go through the link resolver, with icons", () => {
  const { html, seen } = render(
    md("<!-- cards cols=3 icons=rocket,wrench -->", "- [Quickstart](get-started/quickstart.md): Your first agent, see [tools](tools.md).", "  Wrapped line.", "- [Tools](tools.md)", "<!-- /cards -->")
  );
  assert.deepEqual(seen, ["get-started/quickstart.md", "tools.md", "tools.md"]);
  assert.match(html, /^<ul class="cards cols-3"><li><a class="card" href="R\(get-started\/quickstart\.md\)"><span class="card-icon"><svg class="icon icon-rocket"/);
  assert.match(html, /<span class="card-title">Quickstart<\/span><span class="card-desc">Your first agent, see tools. Wrapped line.<\/span><\/a><\/li>/);
  assert.match(html, /<a class="card" href="R\(tools\.md\)"><span class="card-icon"><svg class="icon icon-wrench"[^]*<span class="card-title">Tools<\/span><\/a>/);
  assert.throws(() => render(md("<!-- cards -->", "Just prose.", "<!-- /cards -->")), /each card is "- \[Title\]\(link\): description"/);
  assert.throws(() => render(md("<!-- cards icons=unicorn -->", "- [A](a.md)", "<!-- /cards -->")), /no icon "unicorn" \(known: book,/);
  assert.throws(() => render(md("<!-- cards cols=5 -->", "- [A](a.md)", "<!-- /cards -->")), /cols is 1, 2, 3 or 4/);
});

test("cards: a card to a page that does not exist fails the site build, like any link", async (t) => {
  const index = md("# Welcome", "", "<!-- cards -->", "- [Agents](guides/agents.md): The guide.", "- [Nowhere](guides/missing.md)", "<!-- /cards -->");
  const fixture = await makeFixture(t, { "docs/public-docs/index.md": index });
  const result = await build(fixture);
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems.map((problem) => problem.href), ["guides/missing.md"]);

  const fine = await makeFixture(t, { "docs/public-docs/index.md": index.replace("- [Nowhere](guides/missing.md)\n", "") });
  assert.equal((await build(fine)).ok, true);
  assert.match(await read(fine, "index"), /<a class="card" href="guides\/agents\.html">/);
});

test("hero: the H1 stays the page title, a link list becomes buttons, code stays code", () => {
  const { html, headings, seen } = render(
    md("<!-- hero -->", "# Omega", "", "Governed agents.", "", "- [Quickstart](quickstart.md)", "- [Why Omega](why.md)", "", `${F}md`, "- [Not](a-button.md)", F, "<!-- /hero -->")
  );
  assert.deepEqual(headings, [{ depth: 1, text: "Omega", id: "omega" }]);
  assert.match(html, /^<div class="hero"><h1 id="omega">[^]*<\/h1>\n<p>Governed agents.<\/p>\n<div class="hero-actions">/);
  assert.match(html, /<a class="button primary" href="R\(quickstart\.md\)">Quickstart<\/a><a class="button" href="R\(why\.md\)">Why Omega<\/a>/);
  assert.match(html, /- \[Not\]\(a-button\.md\)/);
  assert.deepEqual(seen, ["quickstart.md", "why.md"]);
  const described = render(md("<!-- hero -->", "# Omega", "", "- [Quickstart](quickstart.md): Build and run your first agent.", "- [Why](why.md)", "<!-- /hero -->")).html;
  assert.match(described, /<a class="button primary" href="R\(quickstart\.md\)" title="Build and run your first agent\.">Quickstart<\/a><a class="button" href="R\(why\.md\)">Why<\/a>/);
});

test("details: Source blocks with the summary on either line, nesting, and fences that hold the closer", () => {
  const { html } = render(
    md("<details><summary>Source</summary>", "", "- `packages/core/src/models.ts:683`", "", "<details open>", "<summary>How it works</summary>", "", "Inner.", `${F}html`, "</details>", F, "</details>", "</details>")
  );
  assert.match(html, /^<details class="details"><summary>Source<\/summary><div class="details-body"><ul><li><code>packages\/core\/src\/models\.ts:683<\/code><\/li><\/ul>/);
  assert.match(html, /<details class="details" open><summary>How it works<\/summary><div class="details-body"><p>Inner.<\/p>\n<div class="code-block"[^]*&lt;\/details&gt;[^]*<\/div><\/details><\/div><\/details>$/);
  assert.match(render(md("<details>", "Body.", "</details>")).html, /<summary>Details<\/summary>/);
  const cited = render(md("Prose that cites a line.", "<details><summary>Source</summary>", "", "- `a.ts:1`", "", "</details>")).html;
  assert.match(cited, /^<p>Prose that cites a line.<\/p>\n<details class="details"><summary>Source<\/summary>/, "a Source block may sit right under its prose, as on GitHub");
  assert.throws(() => render(md("<details>", "Body.")), /<details> has no <\/details>/);
  assert.throws(() => render("</details>"), /<\/details> closes nothing/);
  assert.throws(() => render(md('<details class="x">', "Body.", "</details>")), /write <details> or <details open>/);
  assert.throws(() => render("</details> trailing"), /<\/details> must be alone on its line/);
});

test("fields: the bare marker decorates the table below it (Name, Type, Default, Description, Requires)", () => {
  const { html } = render(
    md("<!-- fields -->", "| Name | Type | Default | Description | Requires |", "| --- | --- | --- | --- | --- |", "| model | `string` | required | The model id. | |", "| `seats` | number | `1` | Seats. | Hosted |")
  );
  assert.match(html, /^<div class="table-scroll fields"[^>]*><table class="fields-table"><thead><tr><th class="f-name">Name<\/th><th class="f-type">Type<\/th><th class="f-default">Default<\/th>/);
  assert.match(html, /<td class="f-name"><code>model<\/code> <span class="badge badge-required">Required<\/span><\/td><td class="f-type"><code>string<\/code><\/td>/);
  assert.match(html, /<td class="f-name"><code>seats<\/code><\/td><td class="f-type"><code>number<\/code><\/td><td class="f-default"><code>1<\/code><\/td>/);
  assert.match(html, /<td class="f-requires"><span class="pill pill-ee"[^>]*>Hosted<\/span><\/td>/);
  assert.throws(() => render(md("<!-- fields -->", "", "No table.")), /needs a table directly below it/);
});

test("fields: the A1 markers render whatever table the generator wrote between them", () => {
  const { html, seen } = render(
    md(
      "<!-- fields: DefineAgentOptions -->",
      "<!-- generated by scripts/docs/generate-options-tables.mjs -->",
      "| Name | Type | Required | Default | Description |",
      "| --- | --- | --- | --- | --- |",
      "| `model` | `string` | yes | — | Provider id. |",
      "| `memory` | [`MemoryPolicy`](#memorypolicy) | no | — | Memory. |",
      "<!-- /fields -->",
      "",
      "<!-- fields: NotGeneratedYet -->",
      "<!-- /fields -->"
    )
  );
  assert.match(html, /^<div class="fields-group" data-type="DefineAgentOptions"><div class="table-scroll fields"[^>]*>/);
  assert.doesNotMatch(html, /<th[^>]*>Required<\/th>/, "the Required column becomes the badge");
  assert.match(html, /<code>model<\/code> <span class="badge badge-required">Required<\/span><\/td><td class="f-type"><code>string<\/code><\/td><td class="f-default">—<\/td>/);
  assert.match(html, /<td class="f-name"><code>memory<\/code><\/td><td class="f-type"><a href="R\(#memorypolicy\)"><code>MemoryPolicy<\/code><\/a><\/td>/);
  assert.deepEqual(seen, ["#memorypolicy"]);
  assert.doesNotMatch(html, /NotGeneratedYet/, "an empty block renders nothing");
});

test("table: stack labels each body cell with its column header and keeps a plain table plain", () => {
  const table = ["| Location | Written by | Contents |", "| --- | --- | --- |", "| `~/.omega/` | `omega chat` | State & **keys** |"];
  const stacked = render(md("<!-- table: stack -->", ...table)).html;
  assert.match(stacked, /^<div class="table-scroll stack"[^>]*><table>/);
  assert.match(stacked, /<td data-label="Location"><code>~\/\.omega\/<\/code><\/td><td data-label="Written by">[^]*<td data-label="Contents">State &amp; <strong>keys<\/strong><\/td>/);
  const plain = render(md(...table)).html;
  assert.doesNotMatch(plain, /data-label|stack/);
});

test("table: filter adds a filter box, matrix turns yes/no/partial into marks with words", () => {
  const table = ["| Provider | Tools | Streaming |", "| --- | --- | --- |", "| OpenAI | yes | Partial, via SSE |", "| Yes-man | No | n/a |"];
  const filtered = render(md("<!-- table: filter -->", ...table)).html;
  assert.match(filtered, /^<div class="table-filter"><input type="search" class="filter-input"[^>]* hidden><div class="table-scroll"[^>]*><table><thead>/);
  assert.match(filtered, /<p class="filter-count" aria-live="polite" hidden><\/p><\/div>$/);
  assert.match(filtered, /<td>OpenAI<\/td><td>yes<\/td>/);

  const matrix = render(md("<!-- table: matrix -->", ...table)).html;
  assert.match(matrix, /^<div class="table-scroll" tabindex="0" role="region" aria-label="[^"]*"><table class="matrix">/);
  assert.match(matrix, /<td><span class="mx mx-yes" title="Yes"><svg[^>]*aria-hidden="true"[^]*?<span class="sr-only">Yes<\/span><\/span><\/td>/);
  assert.match(matrix, /<span class="sr-only">Partial<\/span><\/span> <span class="mx-note">via SSE<\/span>/);
  assert.match(matrix, /<td>Yes-man<\/td><td><span class="mx mx-no"/, "the first column is a label, never a mark");
  assert.match(matrix, /<td>n\/a<\/td>/);
  assert.match(render(md("<!-- table: matrix filter -->", ...table)).html, /^<div class="table-filter">[^]*<table class="matrix">/);
  assert.throws(() => render(md("<!-- table: sortable -->", ...table)), /no table kind "sortable"/);
  assert.throws(() => render(md("<!-- table: filter -->", "", "Prose.")), /needs a table directly below it/);
});

test("prompt: a titled box around the fence, with markers still captioning it", () => {
  const { html } = render(md("<!-- prompt: Migrate this project from <framework> to Omega -->", "<!-- verified-by: scripts/t.test.mjs -->", `${F}text`, "Port one path at a time.", F, "After."));
  assert.match(html, /^<div class="prompt" role="group" aria-label="Prompt: Migrate this project from &lt;framework&gt; to Omega"><div class="prompt-head">/);
  assert.match(html, /<span class="prompt-title">Migrate this project from &lt;framework&gt; to Omega<\/span><button class="prompt-copy" type="button" hidden>Copy prompt<\/button><\/div>/);
  assert.match(html, /Port one path at a time\.[^]*class="code-source">Verified by: <a href="S\(scripts\/t\.test\.mjs\)"[^]*<\/div><\/div>\n<p>After.<\/p>$/);
  assert.throws(() => render(md("<!-- prompt: Title -->", "No fence.")), /needs a code fence directly below it/);
  assert.throws(() => render(md("<!-- prompt -->", `${F}text`, "x", F)), /needs a title/);
});

test("page metadata: the badge row under the title, and parsePageMeta for everyone else", () => {
  for (const [evidence, entry] of Object.entries(EVIDENCE)) {
    const { html } = render(md("# P", `<!-- page: type=integration status=ready evidence=${evidence} -->`));
    assert.ok(html.includes(`<span class="badge badge-evidence" data-evidence="${evidence}"`) && html.includes(`>${entry.text}</span>`), evidence);
  }
  const source = md("# Postgres", "<!-- page: type=integration status=stub evidence=daemon requires=hosted package=@omega/memory import=@omega/memory/pg backed-by=examples/x -->", "", "Lead.");
  const { html } = render(source);
  assert.match(html, /<\/h1>\n<div class="page-badges" data-type="integration" data-status="stub" data-evidence="daemon" data-requires="hosted"[^>]* data-backed-by="examples\/x">/);
  assert.match(html, /<span class="badge badge-stub"[^>]*>Draft<\/span><span class="badge badge-evidence" data-evidence="daemon"[^>]*>Tested live outside CI<\/span><span class="pill pill-ee"[^>]*>Needs a hosted server<\/span>/);
  assert.match(render(md("# H", "<!-- page: type=how-to status=ready requires=hosted -->")).html, /data-requires="hosted"[\s\S]*<span class="pill pill-ee"[^>]*>Needs a hosted server<\/span>/);
  assert.match(html, /<span class="chip-label">Package<\/span> <code>@omega\/memory<\/code><\/span><span class="chip"><span class="chip-label">Import<\/span> <code>@omega\/memory\/pg<\/code>/);
  assert.equal(render(md("# How", "<!-- page: type=how-to status=ready backed-by=examples/cookbook/12-x -->", "", "Lead.")).html, '<h1 id="how"><a class="anchor" href="#how" aria-label="Link to this section">#</a>How</h1>\n<p>Lead.</p>');
  assert.deepEqual(parsePageMeta(source), { type: "integration", status: "stub", evidence: "daemon", requires: "hosted", package: "@omega/memory", import: "@omega/memory/pg", "backed-by": "examples/x" });
  assert.equal(parsePageMeta(md("# X", "", "## Later", "<!-- page: type=meta -->")), null);
  assert.throws(() => render("<!-- page: evidence=tested -->"), /evidence=tested is not one of ci, ci-replay, daemon, fake-live, unit, none/);
  assert.throws(() => render("<!-- page: requires=cloud -->"), /requires=cloud is not one of hosted/);
  assert.throws(() => render("<!-- page: status=done -->"), /status=done is not one of ready, stub/);
  assert.throws(() => render("<!-- page: a how-to page -->"), /page metadata is key=value pairs/);
});

test("page metadata on line 2 leaves the lead paragraph as the page's meta description", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": md("# Agents", "<!-- page: type=core-component status=ready -->", "", "Agents call models and tools.", "", "## Next")
  });
  const result = await build(fixture);
  assert.deepEqual(result.problems, []);
  assert.match(await read(fixture, "guides/agents"), /<meta name="description" content="Agents call models and tools.">/);
});

test("evidence chip: a badge at the end of the heading below it, with the heading's id untouched", () => {
  const { html, headings } = render(md("<!-- evidence: unit -->", "## Harness sandbox providers", "", "Text."));
  assert.match(html, /^<h2 id="harness-sandbox-providers">[^]*Harness sandbox providers <span class="badge badge-evidence" data-evidence="unit"[^>]*>Unit tests only<\/span><\/h2>\n<p>Text.<\/p>$/);
  assert.deepEqual(headings, [{ depth: 2, text: "Harness sandbox providers", id: "harness-sandbox-providers" }]);
  assert.throws(() => render(md("<!-- evidence: beta -->", "## X")), /the class is one of ci, ci-replay/);
  assert.throws(() => render(md("<!-- evidence: ci -->", "Not a heading.")), /must sit directly above a heading/);
});

test("inline: <kbd> is kept, other tags are text, and comments that only look like directives are dropped", () => {
  assert.equal(render("Press <kbd>Ctrl</kbd>+<kbd>K</kbd>, not <b>this</b> or `<kbd>code</kbd>`.").html, "<p>Press <kbd>Ctrl</kbd>+<kbd>K</kbd>, not &lt;b&gt;this&lt;/b&gt; or <code>&lt;kbd&gt;code&lt;/kbd&gt;</code>.</p>");
  assert.equal(render(md("<!-- steps below were checked by hand -->", "<!-- tabs are next -->", "Kept.")).html, "<p>Kept.</p>");
});

/** Each directive's source, for the GitHub-view test below. `dropped`: words the site shows as a mark instead. */
const GITHUB_VIEW = {
  tabs: { source: md("<!-- tabs sync=run -->", "<!-- tab: No API key -->", `${F}bash`, "node a.mjs", F, "<!-- tab: Vertex AI -->", "Set a key.", "<!-- /tabs -->"), plain: /<div class="code-block"/ },
  steps: { source: md("<!-- steps -->", "### Install", "Run it.", "### Use", "Call it.", "<!-- /steps -->"), plain: /<h3 id="install">/ },
  cards: { source: md("<!-- cards cols=2 icons=book -->", "- [Guide](guide.md): Read it.", "<!-- /cards -->"), plain: /^<ul><li><a href="R\(guide\.md\)">Guide<\/a>: Read it.<\/li><\/ul>$/ },
  hero: { source: md("<!-- hero -->", "# Omega", "", "Lead.", "", "- [Start](start.md)", "<!-- /hero -->"), plain: /^<h1 id="omega">/ },
  fields: { source: md("<!-- fields: T -->", "| Name | Type | Required | Description |", "| --- | --- | --- | --- |", "| a | string | yes | The a. |", "<!-- /fields -->"), plain: /^<div class="table-scroll"[^>]*><table>/, dropped: ["yes"] },
  filter: { source: md("<!-- table: filter -->", "| A | B |", "| --- | --- |", "| x | y |"), plain: /^<div class="table-scroll"[^>]*><table>/ },
  matrix: { source: md("<!-- table: matrix -->", "| A | B |", "| --- | --- |", "| x | partial |"), plain: /<td>partial<\/td>/ },
  prompt: { source: md("<!-- prompt: Port it -->", `${F}text`, "Port it.", F), plain: /^<div class="code-block"/ },
  page: { source: md("# T", "<!-- page: type=integration status=ready evidence=ci -->", "", "Lead."), plain: /^<h1 id="t">[^]*<p>Lead.<\/p>$/ },
  evidence: { source: md("<!-- evidence: ci -->", "## Section"), plain: /^<h2 id="section">[^]*Section<\/h2>$/ }
};

test("stripping the directive comments leaves plain Markdown, and the site loses none of its words", () => {
  for (const [name, { source, plain, dropped = [] }] of Object.entries(GITHUB_VIEW)) {
    const stripped = source.replace(/<!--[^]*?-->/g, "").replace(/\n{3,}/g, "\n\n");
    assert.doesNotMatch(stripped, /<!--|-->/, name);
    const github = render(stripped).html;
    assert.match(github, plain, `${name}: the GitHub view is plain Markdown`);
    assert.doesNotMatch(github, /class="(tabs|steps|cards|hero|fields-table|table-filter|matrix|prompt|page-badges|badge)/, name);
    const site = words(render(source).html);
    const missing = [...words(github)].filter((word) => !site.has(word) && !dropped.includes(word));
    assert.deepEqual(missing, [], `${name}: the site drops words the GitHub view shows`);
  }
});

test("the client script and styles (assets/js/85-blocks.js, assets/css/85-blocks.css) reach every page", async (t) => {
  const js = await readFile(path.join(SITE, "assets", "js", "85-blocks.js"), "utf8");
  assert.doesNotThrow(() => new Function(js), "blocks.js must parse as the body of the site's one function");
  assert.ok(Buffer.byteLength(js) <= 3 * 1024, `blocks.js is ${Buffer.byteLength(js)} bytes; its share of the 12 KB site budget is 3 KB`);
  for (const hook of ["tab-list", "data-sync", "tabpanel", "DETAILS", "hashchange", "table-filter", "filter-count", "prompt-copy"]) {
    assert.ok(js.includes(hook), `blocks.js does not handle ${hook}`);
  }

  const root = await mkdtemp(path.join(os.tmpdir(), "omega-docs-b4-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // At the same depth as in the repo, with the repo's scripts beside it: emitters import ../../../../scripts.
  const builder = path.join(root, "docs", "public-docs", "site");
  await symlink(path.resolve(SITE, "..", "..", "..", "scripts"), path.join(root, "scripts"), "dir");
  const copy = async (from, to) => {
    await mkdir(to, { recursive: true });
    for (const entry of await readdir(from, { withFileTypes: true })) {
      if (entry.name === "tests" || entry.name.endsWith(".test.mjs")) continue;
      if (entry.isDirectory()) await copy(path.join(from, entry.name), path.join(to, entry.name));
      else if (entry.isFile()) await copyFile(path.join(from, entry.name), path.join(to, entry.name));
    }
  };
  await copy(SITE, builder);
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": md("# Agents", "<!-- page: type=core-component status=ready evidence=ci -->", "", "<!-- tabs -->", "<!-- tab: A -->", "a", "<!-- tab: B -->", "b", "<!-- /tabs -->")
  });
  const run = spawnSync(process.execPath, [path.join(builder, "build.mjs"), "--repo-root", fixture.root, "--out", fixture.out], {
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1" }
  });
  assert.equal(run.status, 0, run.stderr);
  const page = await read(fixture, "guides/agents");
  assert.match(page, /\.tabs\.ready>\.tab-panel>\.tab-label\{display:none\}/);
  assert.match(page, /var bkReveal=function/);
  assert.match(page, /<div class="page-badges"[^>]*><span class="badge badge-evidence" data-evidence="ci"/);
});
