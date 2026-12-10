import assert from "node:assert/strict";
import test from "node:test";
import { HOW_TO, assertClean, check, fence, found, tree } from "./_fixture.mjs";

const PAGE = "docs/public-docs/how-to/retry.md";
const words = (count) => Array.from({ length: count }, (_, index) => `word${index}`).join(" ");
const codes = (result) => found(result, "page-meta").map(([file, code, key]) => `${file} ${code} ${key}`);

test("page-meta: the clean fixture passes (landing, how-to, recipe)", (t) => {
  assertClean(t, "page-meta");
});

test("page-meta: a site page without metadata, and bad metadata, fail (known positive)", (t) => {
  const root = tree(t, {
    "docs/public-docs/guides/old.md": "# Old guide\n\nNo metadata.\n",
    "docs/public-docs/concepts/x.md": "# X\n\n<!-- page: type=meta status=done colour=blue -->\n",
    "docs/public-docs/contributing/guide.md": "# Contributing\n\nExempt (CR5.9).\n"
  });
  assert.deepEqual(codes(check(root, ["--only", "page-meta"])), [
    "docs/public-docs/concepts/x.md meta-invalid the page metadata is on line #; it must be line #, right under the H1",
    "docs/public-docs/concepts/x.md meta-invalid `status=done` is not a valid value",
    "docs/public-docs/concepts/x.md meta-invalid unknown key `colour` (known: type, status, requires, evidence, backed-by, toc, layout, applies-to, replaced-by, vendor, review-by, package, import)",
    "docs/public-docs/concepts/x.md meta-invalid `status=` is required (ready or stub)",
    "docs/public-docs/guides/old.md meta-missing meta-missing"
  ]);
});

test("page-meta: the A4 keys the builder reads are accepted, and bad values or a retired page without a replacement fail", (t) => {
  const meta = (line) => `# Page\n${line}\n\nText.\n`;
  const root = tree(t, {
    "docs/public-docs/reference/ok.md": meta("<!-- page: type=reference status=stub applies-to=sdk,cli review-by=2026-12-31 vendor=open-ai package=@omega/memory import=@omega/memory/store -->"),
    "docs/public-docs/reference/old.md": meta("<!-- page: type=reference status=retired replaced-by=ok.md -->"),
    "docs/public-docs/get-started/from-x.md": meta("<!-- page: type=migration status=stub layout=concept-map -->"),
    "docs/public-docs/reference/bad.md": meta("<!-- page: type=reference status=stub applies-to=sdk,desktop review-by=2026-02-30 vendor=Open_AI -->"),
    "docs/public-docs/reference/gone.md": meta("<!-- page: type=reference status=retired -->"),
    "docs/public-docs/reference/moved.md": meta("<!-- page: type=reference status=ready replaced-by=ok.md -->")
  });
  const invalid = codes(check(root, ["--only", "page-meta"])).filter((line) => line.includes("meta-invalid"));
  assert.deepEqual(invalid, [
    "docs/public-docs/reference/bad.md meta-invalid `applies-to=sdk,desktop` is not a valid value",
    "docs/public-docs/reference/bad.md meta-invalid `review-by=2026-02-30` is not a valid value",
    "docs/public-docs/reference/bad.md meta-invalid `vendor=Open_AI` is not a valid value",
    "docs/public-docs/reference/gone.md meta-invalid a retired page names its replacement: `replaced-by=<path to the page's .md>`",
    "docs/public-docs/reference/moved.md meta-invalid `replaced-by=` is for a retired page: add `status=retired`"
  ]);
});

test("page-meta: template sections must be present and in order", (t) => {
  const reordered = HOW_TO.replace("## Before you start", "## Scratch").replace("## Related", "## Before you start\n\nMoved.\n\n## Related");
  const missing = HOW_TO.replace("## Check that it works", "## Verify");
  const result = check(tree(t, { [PAGE]: reordered, "docs/public-docs/how-to/other.md": missing.replace("retry.ts -->", "retry.ts -->") }), ["--only", "page-meta"]);
  assert.deepEqual(codes(result), [
    "docs/public-docs/how-to/other.md section-missing section:Check that it works",
    `${PAGE} section-order order:Steps`,
    `${PAGE} section-order order:Check that it works`,
    `${PAGE} section-order order:If something goes wrong`
  ]);
});

test("page-meta: the word budget counts prose, not fences, tables or the Options section (A1.5)", (t) => {
  const over = HOW_TO.replace("- A built checkout.", `- A built checkout. ${words(850)}`);
  const options = HOW_TO.replace("## Related", `## Options\n\n${words(850)}\n\n| a | b |\n| - | - |\n| ${words(50)} | x |\n\n## Related`);
  assert.deepEqual(codes(check(tree(t, { [PAGE]: over }), ["--only", "page-meta"])), [`${PAGE} over-budget over-budget`]);
  assert.deepEqual(codes(check(tree(t, { [PAGE]: options }), ["--only", "page-meta"])), []);
  const huge = HOW_TO.replace("## Related", `## Options\n\n${words(4100)}\n\n## Related`);
  assert.deepEqual(codes(check(tree(t, { [PAGE]: huge }), ["--only", "page-meta"])), [`${PAGE} options-over-budget options-over-budget`]);
  // A bare `<!-- fields -->` marks a hand-written table and never closes: the prose after its table still counts.
  const hand = "<!-- fields -->\n\n| Name | Type |\n| --- | --- |\n| `a` | `string` |\n";
  const bare = HOW_TO.replace("- A built checkout.", `- A built checkout.\n\n${hand}\n${words(850)}`);
  assert.deepEqual(codes(check(tree(t, { [PAGE]: bare }), ["--only", "page-meta"])), [`${PAGE} over-budget over-budget`]);
  // A generated region (`<!-- fields: Type -->` … `<!-- /fields -->`) is left out, and the prose after it counts.
  const typed = HOW_TO.replace("- A built checkout.", `- A built checkout.\n\n<!-- fields: RetryOptions -->\n\n| Name | Type |\n| --- | --- |\n| \`${words(900)}\` | x |\n\n<!-- /fields -->\n`);
  assert.deepEqual(codes(check(tree(t, { [PAGE]: typed }), ["--only", "page-meta"])), []);
  // A generated `<!-- gallery -->` … `<!-- /gallery -->` block (the retired gallery generator wrote one) is left out too.
  const gallery = HOW_TO.replace("- A built checkout.", `- A built checkout.\n\n<!-- gallery -->\n\n<!-- cards -->\n- [A team](guide.md): ${words(900)}\n<!-- /cards -->\n\n<!-- /gallery -->\n`);
  assert.deepEqual(codes(check(tree(t, { [PAGE]: gallery }), ["--only", "page-meta"])), []);
  const after = gallery.replace("<!-- /gallery -->\n", `<!-- /gallery -->\n\n${words(850)}\n`);
  assert.deepEqual(codes(check(tree(t, { [PAGE]: after }), ["--only", "page-meta"])), [`${PAGE} over-budget over-budget`], "the prose after the region counts");
});

test("page-meta: backed-by must exist and be run by CI", (t) => {
  const none = HOW_TO.replace(" backed-by=examples/docs/how-to/retry.ts", "");
  const gone = HOW_TO.replace("backed-by=examples/docs/how-to/retry.ts", "backed-by=examples/docs/how-to/gone.ts");
  const untested = HOW_TO.replace("backed-by=examples/docs/how-to/retry.ts", "backed-by=examples/docs/how-to/orphan.ts");
  const result = check(tree(t, { [PAGE]: none, "docs/public-docs/how-to/b.md": gone, "docs/public-docs/how-to/c.md": untested, "examples/docs/how-to/orphan.ts": "export {};\n" }), ["--only", "page-meta"]);
  assert.deepEqual(codes(result), [
    "docs/public-docs/how-to/b.md backed-by-not-found not-found:examples/docs/how-to/gone.ts",
    "docs/public-docs/how-to/c.md backed-by-untested untested:examples/docs/how-to/orphan.ts",
    `${PAGE} backed-by-missing backed-by-missing`
  ]);
});

test("page-meta: integration badge, evidence=none without code, Limits callout", (t) => {
  const integration = (meta, extra = "") =>
    [`# Vendor`, `<!-- page: type=integration status=ready${meta} -->`, "", "Lead.", "", "## At a glance", "", "## Set up", "", "## Minimal example", "", extra, "", "## Options", "", "## Limits", "", "> [!WARNING]", "> **Limits.**", "> - One.", "", "## Related", ""].join("\n");
  const result = check(
    tree(t, {
      "docs/public-docs/integrations/a.md": integration(""),
      "docs/public-docs/integrations/b.md": integration(" evidence=none", `<!-- include: examples/docs/how-to/retry.ts#L1-L3 -->\n${fence("ts", ["export async function main(): Promise<string> {", "  return retryModel(3);", "}"])}`),
      "docs/public-docs/integrations/c.md": integration(" evidence=unit").replace("> **Limits.**", "> Nothing titled.")
    }),
    ["--only", "page-meta"]
  );
  assert.deepEqual(codes(result), [
    "docs/public-docs/integrations/a.md evidence-missing evidence-missing",
    "docs/public-docs/integrations/b.md evidence-none-has-code code:ts",
    "docs/public-docs/integrations/c.md limits-callout limits-callout"
  ]);
});

test("page-meta: fences in blockquotes and hosted-product callouts fail on every page, metadata or not", (t) => {
  const root = tree(t, {
    "docs/public-docs/guides/old.md": "# Old\n\n> [!NOTE]\n> Needs the hosted Future AGI product.\n\n> ```ts\n> const x = 1;\n> ```\n",
    "docs/public-docs/concepts/open-core.md": "# Open core\n<!-- page: type=meta status=ready -->\n\n> [!NOTE]\n> The hosted Future AGI product runs the server.\n"
  });
  assert.deepEqual(codes(check(root, ["--only", "page-meta"])), [
    "docs/public-docs/guides/old.md meta-missing meta-missing",
    "docs/public-docs/guides/old.md hosted-callout hosted-callout",
    "docs/public-docs/guides/old.md fence-in-blockquote fence:> ```ts"
  ]);
});
