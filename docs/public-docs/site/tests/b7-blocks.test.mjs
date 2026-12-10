/**
 * Packet B7 (A4.5, A4.12, A4-CR2/CR3), the blocks: `learn`, `glance`, `model-view`, count
 * tokens (`<!-- n: … -->`), `tree`, `diff-of`; the page-metadata extras (applies-to chips,
 * retired banner); glossary definitions for term links; line-anchor ids. The page chrome and
 * the client code are in tests/b7.test.mjs.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { lineAnchorId, lineAnchorPrefix, lineAnchors } from "../blocks/_line-anchors.mjs";
import { appliesToChips, pageExtrasProblem, pageMetaExtras, statusChip } from "../blocks/_page-extras.mjs";
import { createTermIndex, glossaryDefinitions, termDefHtml } from "../blocks/_terms.mjs";
import { stripCountTokens } from "../blocks/count.mjs";
import { diffLines } from "../blocks/directives/diff-of.mjs";
import { treeText } from "../blocks/directives/tree.mjs";
import { renderInline } from "../blocks/_inline.mjs";
import { renderMarkdown } from "../markdown.mjs";
import { build, FENCE, makeFixture, REPO } from "./_fixture.mjs";

const render = (markdown, options = {}) => renderMarkdown(markdown, { linkResolver: (href) => href, ...options }).html;
const githubView = (markdown) => markdown.replace(/<!--[\s\S]*?-->\n?/g, "");

async function tempRepo(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-docs-b7-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, ...relative.split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }
  return root;
}

// ---------------------------------------------------------------- blocks

test("learn: a 'You will learn' box around one list; plain list on GitHub; anything else fails", () => {
  const source = ["# T", "", "<!-- learn -->", "- How a run works", "- How to read a trace", "<!-- /learn -->"].join("\n");
  assert.match(render(source), /<div class="learn" role="note" aria-label="You will learn"><p class="learn-title">You will learn<\/p><ul><li>How a run works<\/li><li>How to read a trace<\/li><\/ul><\/div>/);
  assert.match(render(githubView(source)), /<ul><li>How a run works<\/li><li>How to read a trace<\/li><\/ul>/);
  assert.throws(() => render("<!-- learn -->\n- x\n"), /no <!-- \/learn -->/);
  assert.throws(() => render("<!-- learn -->\nProse is not an outcome.\n<!-- /learn -->"), /holds one list/);
  assert.throws(() => render("<!-- learn cols=2 -->\n- x\n<!-- /learn -->"), /has no attribute "cols"/);
});

test("glance: Label: value items become a key-value box; evidence and requires draw the site's badges", () => {
  const source = [
    "<!-- glance -->",
    "- Import: `import { tool } from \"@omega/sdk\"`",
    "- **Package:** `@omega/sdk`",
    "- Evidence: ci-replay",
    "- Requires: hosted",
    "- Errors: [Tool errors](../reference/errors/tools.md)",
    "<!-- /glance -->"
  ].join("\n");
  const seen = [];
  const html = render(source, { linkResolver: (href) => (seen.push(href), `resolved:${href}`) });
  assert.match(html, /^<dl class="glance" aria-label="At a glance">/);
  assert.match(html, /<dt>Import<\/dt><dd><code>import \{ tool \} from &quot;@omega\/sdk&quot;<\/code><\/dd>/);
  assert.match(html, /<dt>Package<\/dt><dd><code>@omega\/sdk<\/code><\/dd>/);
  assert.match(html, /<dt>Evidence<\/dt><dd><span class="badge badge-evidence" data-evidence="ci-replay"/);
  assert.match(html, /<dt>Requires<\/dt><dd><span class="pill pill-ee"/);
  assert.match(html, /<a href="resolved:\.\.\/reference\/errors\/tools\.md">Tool errors<\/a>/);
  assert.deepEqual(seen, ["../reference/errors/tools.md"], "links in values go through the link gate");
  assert.throws(() => render("<!-- glance -->\n- no label here\n<!-- /glance -->"), /items are "- Label: value"/);
  assert.throws(() => render("<!-- glance -->\n<!-- /glance -->"), /is empty/);
});

test("model-view: the output block the marker makes, in a captioned figure; the marker stays last above its fence", () => {
  const source = ["<!-- model-view -->", "<!-- output-of: node examples/docs/x.ts -->", `${FENCE}text`, "system: be brief", FENCE].join("\n");
  const html = render(source);
  assert.match(html, /^<figure class="model-view"><figcaption class="model-view-caption"><span class="model-view-title">What the model sees<\/span> · captured from the scripted model in CI<\/figcaption><div class="code-block code-output"/);
  assert.match(html, /Output · <code>node examples\/docs\/x\.ts<\/code>/);
  assert.match(html, /Checked in CI/);
  assert.match(html, /system: be brief/);
  assert.doesNotMatch(html, /class="copy"/, "an output block has no copy button");
  assert.throws(() => render(["<!-- model-view -->", `${FENCE}text`, "x", FENCE].join("\n")), /directly above an <!-- output-of/);
  assert.throws(() => render(["<!-- model-view -->", "<!-- output-of: x -->", `${FENCE}ts`, "x", FENCE].join("\n")), /text or console fence/);
});

test("count tokens: the number is left wherever prose is, and inline code or fences that show the syntax keep it", () => {
  const source = [
    "Omega ships <!-- n: recipes -->74<!-- /n --> recipes.",
    "",
    "- first item",
    "- and <!-- n: backends -->30<!-- /n --> backends in a later item",
    "",
    "| Thing | Count |",
    "| --- | --- |",
    "| MCP servers | <!-- n: mcp-servers -->19<!-- /n --> |",
    "",
    "> [!NOTE]",
    "> Tested on Node <!-- n: node-tested -->22<!-- /n -->.",
    "",
    "Write `<!-- n: recipes -->74<!-- /n -->` to say it.",
    "",
    `${FENCE}text`,
    "<!-- n: recipes -->74<!-- /n -->",
    FENCE
  ].join("\n");
  const html = render(source);
  assert.match(html, /<p>Omega ships 74 recipes\.<\/p>/);
  assert.match(html, /<li>and 30 backends in a later item<\/li>/);
  assert.match(html, /<td>19<\/td>/);
  assert.match(html, /Tested on Node 22\./);
  assert.match(html, /<code>&lt;!-- n: recipes --&gt;74&lt;!-- \/n --&gt;<\/code> to say it/, "inline code keeps the syntax");
  assert.match(html, /<code class="language-text">&lt;!-- n: recipes --&gt;74&lt;!-- \/n --&gt;<\/code>/, "a fence keeps it too");
  assert.doesNotMatch(html.replace(/<code[^>]*>[\s\S]*?<\/code>/g, ""), /&lt;!--/, "no token markup reaches the prose");
  assert.equal(stripCountTokens("a <!-- n: x -->1<!-- /n --> b <!-- n: y -->2<!-- /n -->"), "a 1 b 2");
  assert.throws(() => render("Only <!-- n: recipes -->74 recipes."), /has no <!-- \/n --> on the same line/);
  assert.throws(() => render("Empty <!-- n: recipes --><!-- /n --> here."), /has no value/);
  assert.throws(() => render("Bad <!-- n: two words -->1<!-- /n --> key."), /is not a plain name/);
  assert.equal(stripCountTokens("v<!-- n: version:@omega/core -->0.0.1<!-- /n -->"), "v0.0.1", "claims.json keys such as version:@omega/core");
});

test("tree: the directory's files at build time, directories first, as a copyable text block", async (t) => {
  const root = await tempRepo(t, {
    "examples/docs/tutorials/desk/README.md": "# Desk\n",
    "examples/docs/tutorials/desk/desk.ts": "export {};\n",
    "examples/docs/tutorials/desk/desk.test.ts": "export {};\n",
    "examples/docs/tutorials/desk/challenges/escalate.ts": "export {};\n",
    "examples/docs/tutorials/desk/challenges/escalate.test.ts": "export {};\n"
  });
  const expected = ["desk/", "├── challenges/", "│   ├── escalate.test.ts", "│   └── escalate.ts", "├── desk.test.ts", "├── desk.ts", "└── README.md"].join("\n");
  assert.deepEqual(treeText(root, "examples/docs/tutorials/desk"), { text: expected, count: 5 });
  const html = render("<!-- tree: examples/docs/tutorials/desk -->", { repoRoot: root });
  assert.match(html, /^<figure class="file-tree" aria-label="5 files in examples\/docs\/tutorials\/desk"><div class="code-block" data-lang="text">/);
  assert.match(html, /<span class="code-title">examples\/docs\/tutorials\/desk\/<\/span>/);
  assert.match(html, /<button class="copy"/);
  assert.ok(html.includes("│   └── escalate.ts"));
  assert.throws(() => render("<!-- tree: examples/nowhere -->", { repoRoot: root }), /is not a directory/);
  assert.throws(() => render("<!-- tree: ../outside -->", { repoRoot: root }), /inside the repository/);
  assert.throws(() => render("<!-- tree -->", { repoRoot: root }), /needs a directory/);
});

test("diff-of: a line diff of two files computed at build time, both files checked through the gate", async (t) => {
  assert.deepEqual(diffLines("a\nb\nc\n", "a\nc\nd\n"), [" a", "-b", " c", "+d"]);
  assert.deepEqual(diffLines("same\n", "same\n"), [" same"]);
  const root = await tempRepo(t, {
    "examples/docs/up/before.ts": "const agent = createAgent();\nrun(agent);\n",
    "examples/docs/up/after.ts": "const app = createOmega();\nrun(agent);\n"
  });
  const resolved = [];
  const sourceResolver = (kind, target) => (resolved.push([kind, target]), `${REPO}/blob/dev/${target}`);
  const html = render("<!-- diff-of: examples/docs/up/before.ts examples/docs/up/after.ts -->", { repoRoot: root, sourceResolver });
  assert.deepEqual(resolved, [["include", "examples/docs/up/before.ts"], ["include", "examples/docs/up/after.ts"]]);
  assert.match(html, /^<figure class="diff-of"><div class="code-block" data-lang="diff">/);
  assert.match(html, /<span class="code-title">before\.ts → after\.ts<\/span>/);
  assert.match(html, /<span class="t-del">-const agent = createAgent\(\);<\/span>\n<span class="t-add">\+const app = createOmega\(\);<\/span>\n run\(agent\);/);
  assert.match(html, /Before: <a href="https:\/\/github\.com\/future-agi\/omega\/blob\/dev\/examples\/docs\/up\/before\.ts"/);
  // A file the gate cannot resolve is its problem to report; the directive writes nothing.
  assert.equal(render("<!-- diff-of: examples/docs/up/before.ts missing.ts -->", { repoRoot: root, sourceResolver: (kind, target) => (target === "missing.ts" ? null : "x") }), "");
  assert.throws(() => render("<!-- diff-of: only-one.ts -->", { repoRoot: root }), /names two files/);
  assert.throws(() => render("<!-- diff-of: examples/docs/up/before.ts nope.ts -->", { repoRoot: root }), /nope\.ts is not a file/);
});

test("diff-of and a missing file fail the whole build through the link gate", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": "# Agents\n\n<!-- diff-of: packages/x/src/file.ts packages/x/src/missing.ts -->\n"
  });
  const result = await build(fixture);
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((problem) => /missing\.ts/.test(problem.href) && problem.reason === "no such file"));
});

test("page metadata extras: applies-to chips, the retired banner with a gated link, and the checks on the new keys", () => {
  const seen = [];
  const inline = (text) => renderInline(text, { linkResolver: (href) => (seen.push(href), href.replace(/\.md$/, ".html")) });
  const retired = pageMetaExtras({ status: "retired", "replaced-by": "../how-to/models/cap-spend.md", "applies-to": "sdk,cli" }, inline);
  assert.match(retired.before, /^<div class="retired-banner" role="note"><strong>Retired\.<\/strong> .*Read <a href="\.\.\/how-to\/models\/cap-spend\.html">Cap spend<\/a> instead\.<\/div>$/);
  assert.deepEqual(seen, ["../how-to/models/cap-spend.md"]);
  assert.deepEqual(retired.badges, [appliesToChips("sdk,cli")]);
  assert.match(appliesToChips("sdk,web"), /<span class="chip-label">Applies to<\/span> <span class="chip-surface" data-surface="sdk">SDK<\/span><span class="chip-surface" data-surface="web">Web console<\/span>/);
  assert.deepEqual(pageMetaExtras({ type: "how-to" }, inline), { badges: [], before: "" });
  for (const [meta, problem] of [
    [{ "applies-to": "sdk,desktop" }, /applies-to=desktop is not one of/],
    [{ "applies-to": "sdk,sdk" }, /names a surface twice/],
    [{ "review-by": "2026-13-01" }, /not a date/],
    [{ vendor: "Open AI" }, /not a lowercase slug/],
    [{ status: "retired" }, /names its replacement/],
    [{ "replaced-by": "x.md" }, /is for a retired page/]
  ]) {
    assert.match(pageExtrasProblem(meta), problem);
    assert.throws(() => pageMetaExtras(meta, inline), problem);
  }
  assert.match(statusChip("new"), /<span class="chip-status chip-new" title="[^"]+">New<\/span>/);
  assert.match(statusChip("deprecated"), />Deprecated<\/span>/);
  assert.throws(() => statusChip("beta"), /not one of new, deprecated/);
});

test("term definitions come from the glossary's ### entries, first sentence, for links into it", () => {
  const glossary = [
    "# Glossary",
    "<!-- page: type=meta status=ready -->",
    "",
    "### Receipt",
    "",
    "A durable record of one governed action that can be checked later. It is written by the runtime.",
    "",
    "Also called: evidence record.",
    "",
    "### `runAgent`",
    "",
    "Runs one [agent](#agent) once and returns its **output**.",
    "",
    "### Receipt",
    "",
    "- a list is not a definition"
  ].join("\n");
  const definitions = glossaryDefinitions(glossary);
  assert.equal(definitions.get("receipt"), "A durable record of one governed action that can be checked later.");
  assert.equal(definitions.get("runagent"), "Runs one agent once and returns its output.");
  assert.equal(definitions.has("receipt-1"), false);
  const pages = [
    { sourcePath: "docs/public-docs/reference/glossary.md", markdown: glossary },
    { sourcePath: "docs/public-docs/guides/tools.md", markdown: "# Tools\n" }
  ];
  const index = createTermIndex(pages);
  const onTools = index.forPage(pages[1]);
  assert.equal(onTools("../reference/glossary.md#receipt"), "A durable record of one governed action that can be checked later.");
  assert.equal(onTools("../reference/glossary.md#nope"), null);
  assert.equal(onTools("../reference/glossary.md"), null, "a link to the page, not a term");
  assert.equal(onTools("https://example.com/glossary.md#receipt"), null);
  assert.equal(index.forPage(pages[0])("#receipt"), null, "the glossary's own links stay plain");
  assert.equal(createTermIndex([pages[1]]).forPage(pages[1])("../reference/glossary.md#receipt"), null, "no glossary, no definitions");
  assert.equal(termDefHtml("A <b> & c."), '<span class="term-def">A &lt;b&gt; &amp; c.</span>');
});

test("line anchors: one id per repository line, from the include's path, handed out once per page", () => {
  assert.equal(lineAnchorPrefix("examples/docs/get-started/hello.ts#L3-L9"), "examples-docs-get-started-hello-ts");
  assert.equal(lineAnchorId("examples/cookbook/01-first-agent/index.mjs", 12), "examples-cookbook-01-first-agent-index-mjs-L12");
  const state = {};
  const anchors = lineAnchors(state);
  assert.equal(lineAnchors(state), anchors, "one registry per page render");
  assert.equal(anchors.take("a-L1"), "a-L1");
  assert.equal(anchors.take("a-L1"), null, "an overlapping second include does not repeat an id");
  assert.equal(lineAnchors({}).take("a-L1"), "a-L1", "another page starts fresh");
});
