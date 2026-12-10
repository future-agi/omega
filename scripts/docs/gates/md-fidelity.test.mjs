import assert from "node:assert/strict";
import test from "node:test";
import { compareSections, htmlSections, markdownText, matrixRows, twinLabelLines, twinLeaks, twinSections, twinTableRows } from "./_fidelity.mjs";
import { a4Tree, assertSilent, assertWarnsThenBlocks } from "./_fixture-a4.mjs";
import { checkPage } from "./md-fidelity.mjs";

const PAGE = "docs/public-docs/how-to/leaky.md";

test("md-fidelity: the clean fixture passes (its twins carry every heading, section and row)", (t) => {
  assertSilent(a4Tree(t), "md-fidelity");
});

test("md-fidelity: leaked JSX and placeholders and an unreadable include warn, and fail --release (known positive)", (t) => {
  const root = a4Tree(t, {
    [PAGE]: [
      "# Leaky page",
      "",
      "Pick __MODEL__ and wrap it in <Tabs> for the reader.",
      "",
      "## Code",
      "",
      "<!-- include: examples/docs/how-to/retry.ts#L1-L99 -->",
      "```ts",
      "export async function main(): Promise<string> {",
      "```",
      ""
    ].join("\n")
  });
  const found = assertWarnsThenBlocks(root, "md-fidelity");
  assert.deepEqual(found, [
    [PAGE, "include-unresolved", "examples/docs/how-to/retry.ts"],
    [PAGE, "twin-jsx-leak", "<Tabs>"],
    [PAGE, "twin-placeholder-leak", "__MODEL__"]
  ]);
});

/** What a built page with a tab group, a fields table, a matrix, a diagram and a reference table shows. */
const RICH_ARTICLE = [
  '<h1 id="page"><a class="anchor" href="#page">#</a>Page</h1>',
  '<div class="tabs"><div class="tab-panel" role="tabpanel"><p class="tab-label">No API key</p><p>a</p></div>',
  '<div class="tab-panel" role="tabpanel"><p class="tab-label">Vertex AI</p><p>b</p></div></div>',
  '<div class="table-scroll fields"><table class="fields-table"><thead><tr><th>Name</th></tr></thead><tbody>',
  '<tr><td class="f-name"><code>maxTurns</code> <span class="badge badge-required">Required</span></td></tr></tbody></table></div>',
  '<table><thead><tr><th>Feature</th><th>OpenAI</th></tr></thead><tbody><tr><td>Streaming</td>',
  '<td><span class="mx mx-yes" title="Yes"><svg></svg><span class="sr-only">Yes</span></span></td></tr></tbody></table>',
  '<figure class="diagram"><svg role="img" aria-label="Run loop"><title>Run loop</title></svg></figure>'
].join("\n");

function pageFindings(twin, type = "how-to") {
  const found = [];
  const source = { lines: ["# Page"], scan: { inFence: [0], inComment: [0], markers: [] }, meta: { values: { type } }, generated: false };
  const context = { pageByFile: new Map([["docs/public-docs/page.md", source]]), readText: () => null };
  checkPage(context, { slug: "page", sourcePath: "docs/public-docs/page.md", article: RICH_ARTICLE, twin }, (_file, _line, code, _message, detail) => found.push([code, detail.key]));
  return found.sort((left, right) => left.join("\0").localeCompare(right.join("\0")));
}

test("md-fidelity: a twin that labels each tab and keeps every row, matrix word and diagram passes (clean)", () => {
  const twin = [
    "# Page",
    "",
    "#### No API key",
    "",
    "a",
    "",
    "**Vertex AI:**",
    "",
    "b",
    "",
    "| Name |",
    "| --- |",
    "| `maxTurns` |",
    "",
    "| Feature | OpenAI |",
    "| --- | --- |",
    "| Streaming | yes |",
    "",
    '```mermaid title="Run loop"',
    "flowchart LR",
    "  A --> B",
    "```",
    ""
  ].join("\n");
  assert.deepEqual(pageFindings(twin), []);
  assert.deepEqual(pageFindings(twin, "reference"), []);
});

test("md-fidelity: a twin that drops tab labels, a fields row, a matrix word and the diagram is reported (known positive)", () => {
  const twin = ["# Page", "", "a", "", "b", "", "| Feature | OpenAI |", "| --- | --- |", "| Streaming | |", ""].join("\n");
  assert.deepEqual(pageFindings(twin), [
    ["diagram-missing", "Run loop"],
    ["field-row-missing", "maxTurns"],
    ["matrix-cell-missing", "Streaming:2"],
    ["tab-unlabelled", "No API key"],
    ["tab-unlabelled", "Vertex AI"]
  ]);
  assert.ok(pageFindings(twin, "reference").some(([code, key]) => code === "row-missing" && key === "maxTurns"));
});

test("md-fidelity: a row name with punctuation between code spans matches its twin row; a dropped one is still reported", () => {
  const article = [
    '<h1 id="page"><a class="anchor" href="#page">#</a>Page</h1>',
    '<div class="table-scroll fields"><table class="fields-table"><thead><tr><th>Flag</th></tr></thead><tbody>',
    "<tr><td><code>--help</code>, <code>help</code></td></tr>",
    "<tr><td><code>--actor-user-id &lt;id&gt;</code> (<code>--reviewer</code>)</td></tr>",
    "<tr><td><code>--commit</code>/<code>--apply</code></td></tr></tbody></table></div>"
  ].join("\n");
  const findings = (twin) => {
    const found = [];
    const source = { lines: ["# Page"], scan: { inFence: [0], inComment: [0], markers: [] }, meta: { values: { type: "reference" } }, generated: false };
    const context = { pageByFile: new Map([["docs/public-docs/page.md", source]]), readText: () => null };
    checkPage(context, { slug: "page", sourcePath: "docs/public-docs/page.md", article, twin }, (_file, _line, code, _message, detail) => found.push([code, detail.key]));
    return found;
  };
  const kept = ["# Page", "", "| Flag |", "| --- |", "| `--help`, `help` |", "| `--actor-user-id <id>` (`--reviewer`) |", "| `--commit`/`--apply` |", ""].join("\n");
  assert.deepEqual(findings(kept), []);
  const dropped = ["# Page", "", "| Flag |", "| --- |", "| `--help`, `help` |", "| `--commit`/`--apply` |", ""].join("\n");
  assert.deepEqual(findings(dropped).map(([code]) => code).sort(), ["field-row-missing", "row-missing"]);
});

test("md-fidelity: a matrix label that also heads a row in another table is matched in the matrix row", () => {
  const twin = ["# Page", "", "#### No API key", "", "a", "", "**Vertex AI:**", "", "b", "", "| Name |", "| --- |", "| `maxTurns` |", "",
    "| Backend | Class |", "| --- | --- |", "| Streaming | `StreamingStore` |", "",
    "| Feature | OpenAI |", "| --- | --- |", "| Streaming | yes |", "",
    '```mermaid title="Run loop"', "flowchart LR", "  A --> B", "```", ""].join("\n");
  assert.deepEqual(pageFindings(twin), []);
  const missing = twin.replace("| Streaming | yes |", "| Streaming | |");
  assert.deepEqual(pageFindings(missing), [["matrix-cell-missing", "Streaming:2"]]);
});

test("md-fidelity: a section with content on the page and none in the twin is reported; empty in both is not", () => {
  const article = [
    '<h1 id="page"><a class="anchor" href="#page">#</a>Page</h1>',
    '<h2 id="options"><a class="anchor" href="#options">#</a>Options</h2>',
    '<div class="table-scroll"><table><tbody><tr><td>a</td></tr></tbody></table></div>',
    '<h2 id="parent"><a class="anchor" href="#parent">#</a>Parent</h2>',
    '<h3 id="child"><a class="anchor" href="#child">#</a>Child</h3><p>text</p>',
    '<h2 id="empty"><a class="anchor" href="#empty">#</a>Empty</h2>',
    '<h2 id="gone"><a class="anchor" href="#gone">#</a>Gone</h2><p>kept</p>'
  ].join("\n");
  const twin = ["# Page", "", "## Options", "", "## Parent", "", "### Child", "", "text", "", "## Empty", ""].join("\n");
  assert.deepEqual(compareSections(htmlSections(article), twinSections(twin)), [
    { code: "twin-section-empty", id: "options", text: "Options" },
    { code: "twin-heading-missing", id: "gone", text: "Gone" }
  ]);
});

test("md-fidelity: leaks are read outside fences and inline code only; matrix cells and labels are read as text", () => {
  const twin = ["Use `<Tabs>` and `__MODEL__` in code.", "", "```jsx", "<Tabs>{/* x */}</Tabs>", "```", "", "<!-- left over -->", "{/* note */}"].join("\n");
  assert.deepEqual(
    twinLeaks(twin).map((leak) => [leak.code, leak.token]),
    [
      ["twin-comment-leak", "<!--"],
      ["twin-jsx-leak", "{/*"]
    ]
  );
  assert.ok(twinLabelLines("#### No API key\n\n**Vertex AI:**\n").has("Vertex AI"));
  assert.deepEqual(twinTableRows("| Feature | OpenAI |\n| --- | --- |\n| Streaming | yes, SSE |\n")[0], ["Feature", "OpenAI"]);
  const article = '<table><tbody><tr><td>Streaming</td><td><span class="mx mx-yes" title="Yes"><svg></svg><span class="sr-only">Yes</span></span></td></tr></tbody></table>';
  assert.deepEqual(matrixRows(article), [{ label: "Streaming", marks: [{ column: 1, word: "yes" }] }]);
});

test("md-fidelity: markdownText strips links in linear time, even after a `[` listed among many code spans", () => {
  const spans = Array.from({ length: 40 }, (_, index) => `\`opt${index}\``).join(", ");
  const prose = `Any other builtin (\`printf\`, \`test\`, \`[\`, ${spans}) can evaluate an argument.`;
  const started = Date.now();
  const shown = markdownText(prose);
  assert.ok(Date.now() - started < 1000, "markdownText took more than a second");
  assert.match(shown, /opt39/);
  assert.equal(markdownText("See [the run option](a.md#run) and [plain](b.md)."), "See the run option and plain.");
});
