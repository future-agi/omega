/**
 * Code blocks (spec 4.1): syntax highlighting, the title bar, the "Tested" and
 * "Checked in CI" chips, output blocks, line numbers and highlights, and annotations.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 *
 * The rule every test here leans on: the text of a rendered `<code>` is the fence body
 * (less annotation markers), byte for byte, so the copy button copies what the page shows.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { EXCLUDE, INCLUDES } from "../build.mjs";
import { fenceOpener, isFenceCloser } from "../blocks/code.mjs";
import { highlight, LANGUAGES, textOf } from "../highlight/index.mjs";
import { parseInfo, parseOutputOf, runnerFor } from "../highlight/_frame.mjs";
import { readAnnotations, stripMarkers } from "../highlight/_lines.mjs";
import { TOKEN_CLASSES } from "../highlight/_scan.mjs";
import { renderMarkdown } from "../markdown.mjs";
import { diffText } from "../blocks/directives/diff-of.mjs";
import { treeText } from "../blocks/directives/tree.mjs";
import { discoverSources, globToRegExp } from "../pages.mjs";
import { build, FENCE, makeFixture, read, REAL_ROOT, REPO } from "./_fixture.mjs";

const SITE = path.resolve(REAL_ROOT, "docs", "public-docs", "site");

/**
 * Every fence in a Markdown source, as [language, body], including fences inside blockquotes.
 * An annotated fence (followed by `<!-- annotations -->`) is listed twice: as written, and
 * with its `// (n)` markers taken out, which is the text the site renders.
 */
function fencesOf(markdown) {
  const found = [];
  const scan = (lines) => {
    for (let at = 0; at < lines.length; at += 1) {
      const fence = fenceOpener(lines[at]);
      if (!fence) continue;
      const body = [];
      let end = at + 1;
      while (end < lines.length && !isFenceCloser(lines[end], fence)) body.push(lines[end++].slice(fence.indent));
      found.push([fence.language || "text", body.join("\n")]);
      try {
        const annotations = readAnnotations(lines, end + 1);
        if (annotations) found.push([fence.language || "text", stripMarkers(body.join("\n"), annotations.notes.length).code]);
      } catch {
        // a malformed annotation fails the real build, with its own message; not this scan's job
      }
      at = end;
    }
  };
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  scan(lines);
  if (lines.some((line) => /^\s*>/.test(line))) scan(lines.filter((line) => /^\s*>/.test(line)).map((line) => line.replace(/^\s*(?:>\s?)+/, "")));
  return found;
}

/** Problems with highlighted HTML: text not equal to the source, a span crossing a line, an unknown class. */
function htmlProblems(html, code) {
  const problems = [];
  if (textOf(html) !== code) problems.push("text differs from the source");
  html.split("\n").forEach((line, index) => {
    if ((line.match(/<span\b/g) ?? []).length !== (line.match(/<\/span>/g) ?? []).length) problems.push(`unbalanced spans on line ${index + 1}`);
  });
  for (const [, cls] of html.matchAll(/<span class="([^"]*)">/g)) if (!TOKEN_CLASSES.includes(cls)) problems.push(`unknown class ${cls}`);
  if (/<(?!\/?span[\s>])/.test(html)) problems.push("a tag other than <span>");
  return problems;
}

/** The pages the real site builds, with their Markdown. */
async function realPages() {
  const excluded = EXCLUDE.map(globToRegExp);
  const sources = await discoverSources({ repoRoot: REAL_ROOT, docsDir: path.join(REAL_ROOT, "docs", "public-docs"), includes: INCLUDES });
  const pages = sources.filter((source) => !excluded.some((pattern) => pattern.test(source.slug) || pattern.test(source.sourcePath)));
  return Promise.all(pages.map(async (page) => ({ ...page, markdown: await readFile(path.join(REAL_ROOT, page.sourcePath), "utf8") })));
}

/**
 * The text of the blocks a page's `diff-of` and `tree` directives draw. They are generated from
 * repository files at build time, so they are no fence of the page; each must still match exactly.
 */
function directiveBodies(markdown) {
  const bodies = [];
  for (const [, before, after] of markdown.matchAll(/^<!--\s*diff-of:\s*(\S+)\s+(\S+)\s*-->\s*$/gm)) {
    const diff = diffText(REAL_ROOT, before, after);
    if (diff.text !== undefined) bodies.push(diff.text);
  }
  for (const [, dir] of markdown.matchAll(/^<!--\s*tree:\s*(\S+)\s*-->\s*$/gm)) {
    const tree = treeText(REAL_ROOT, dir);
    if (tree.text !== undefined) bodies.push(tree.text);
  }
  return bodies;
}

/** The `<code>` of every code block in rendered HTML, as [language, text]. */
function renderedBlocks(html) {
  return [...html.matchAll(/<pre[^>]*><code class="language-([^"]*)">([\s\S]*?)<\/code><\/pre>/g)].map((match) => [match[1], textOf(match[2])]);
}

test("REAL REPO: every highlighted block on the site keeps its source text byte for byte", async () => {
  const pages = await realPages();
  let blocks = 0;
  const failures = [];
  const languages = new Set();
  for (const page of pages) {
    for (const [language, code] of fencesOf(page.markdown)) {
      if (!LANGUAGES.includes(language)) continue;
      languages.add(language);
      blocks += 1;
      const problems = htmlProblems(highlight(code, language), code);
      if (problems.length > 0) failures.push(`${page.sourcePath} (${language}): ${problems.join(", ")}`);
    }
  }
  assert.deepEqual(failures, []);
  assert.ok(blocks > 100, `only ${blocks} highlighted blocks found; the scan is reading the wrong tree`);
  for (const language of ["js", "ts", "bash", "json"]) assert.ok(languages.has(language), `no ${language} block found`);
});

test("REAL REPO: every rendered code block's text is a fence of its page", async () => {
  const pages = await realPages();
  const failures = [];
  let blocks = 0;
  for (const page of pages) {
    const bodies = new Set([...fencesOf(page.markdown).map(([, body]) => body), ...directiveBodies(page.markdown)]);
    const { html } = renderMarkdown(page.markdown, {
      linkResolver: (href) => href,
      sourceResolver: (kind, target) => `${REPO}/blob/dev/${target.split("#")[0]}${target.includes("#") ? `#${target.split("#")[1]}` : ""}`
    });
    for (const [language, text] of renderedBlocks(html)) {
      blocks += 1;
      if (!bodies.has(text)) failures.push(`${page.sourcePath}: a ${language} block renders text that is no fence of the page: ${JSON.stringify(text.slice(0, 80))}`);
    }
  }
  assert.deepEqual(failures, []);
  assert.ok(blocks > 100, `only ${blocks} rendered blocks found; the scan is reading the wrong tree`);
});

const TRICKY = {
  js: [
    "const s = `a ${b ? `c ${d}` : \"}\"} e`;",
    "const r = /[/\\]]+/g.test(x) / 2; // a / b",
    "a = b\n/ c / d;",
    "`unterminated ${ x",
    "'unterminated\nnext",
    "/* open comment",
    "#!/usr/bin/env node\nimport { a } from \"b\";",
    "obj?.method?.(1)?.[k] ?? 0x1F_FFn",
    "\\",
    "<div>{x}</div> & \"q\" 'q'",
    "label: for (;;) { break label; }\nswitch (x) {\n  case 1:\n  default:\n}"
  ],
  ts: ["interface A<T> { readonly x?: string; [k: string]: T }", "type U = keyof A | `t-${string}`;", "@Decorator() class C implements I { #p = 1; }"],
  bash: [
    "echo \"a $HOME ${X:-\"y\"} $(date +%s)\" 'it''s' # c",
    "cat <<-'EOF' | grep x\n\tbody $X\n\tEOF\necho after",
    "cat <<EOF\nnever closed",
    "X=1 Y=\"a b\" node --flag=v -abc -- file#1 2>&1 >> out.log &",
    "if [ -f x ]; then echo y; elif true; then :; else exit 1; fi",
    "echo $(( 1 + 2 )) `date` \\\n  --next",
    "echo \"unterminated",
    "$",
    "a|b||c&&d;e&"
  ],
  console: ["$ omega run --json\n{\"ok\": true}\n$ echo \\\n  $OMEGA_HOME\nout", "$", "not a prompt $ x"],
  json: ["{\"a\": [1, -2.5e3, true, null], \"b\": \"x\\\"y\"} // c", "{ bare: 'single', /* c */ }", "\"unterminated"],
  python: ["@decorator.x\ndef f(a: int = 3, *args) -> None:\n    return f\"{a}\" + rb'x' + '''multi\nline'''  # c", "'''open", "x = 1_000j if y else None"],
  yaml: ["a: 1 # c\nb: \"x # y\"\n- &anc {k: v, n: [1, 2]}\nc: |\n  block # not comment\nd: *anc\n---", "key:\n  - !Ref x\n  - 'it''s'", ": weird\n-\n  -"],
  diff: ["diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n+b\n c", "+\n-\n@@"]
};

test("each highlighter keeps the text on tricky input, never lets a span cross a line, and uses only known classes", () => {
  for (const [language, samples] of Object.entries(TRICKY)) {
    assert.ok(LANGUAGES.includes(language), `${language} has no highlighter`);
    for (const code of samples) assert.deepEqual(htmlProblems(highlight(code, language), code), [], `${language}: ${JSON.stringify(code)}`);
  }
});

test("each highlighter keeps the text of random input (seeded, so a failure reproduces)", () => {
  const alphabet = ["a", "Z", "_", "$", "1", ".", " ", "\t", "\n", "'", '"', "`", "\\", "/", "*", "#", "{", "}", "(", ")", "[", "]", "<", ">", "&", "-", "=", ":", ",", "|", ";", "@", "!", "?", "%", "é", "😀", "${", "<<", "--", "$(", "/*", "*/", "'''", "EOF"];
  let seed = 20260924;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (const language of LANGUAGES) {
    for (let round = 0; round < 150; round += 1) {
      const code = Array.from({ length: Math.floor(random() * 60) }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
      assert.deepEqual(htmlProblems(highlight(code, language), code), [], `${language}: ${JSON.stringify(code)}`);
    }
  }
});

test("highlighters tell apart what a reader looks for", () => {
  const classes = (code, language) => [...highlight(code, language).matchAll(/<span class="([^"]*)">([^<]*)<\/span>/g)].map((match) => `${match[1]}:${textOf(match[2])}`);
  assert.deepEqual(classes('const x = { model: "m", run() {} }; x.run(); // c', "js"), [
    "t-k:const", "t-o:=", "t-p:model", "t-o::", "t-s:\"m\"", "t-f:run", "t-f:run", "t-c:// c"
  ]);
  assert.deepEqual(classes("event.type; const type = 1;", "ts"), ["t-k:const", "t-k:type", "t-o:=", "t-n:1"]);
  assert.deepEqual(classes('OMEGA_OFFLINE=1 omega run --trace-out "$HOME/x" -v | tee y', "bash"), [
    "t-v:OMEGA_OFFLINE", "t-o:=", "t-f:omega", "t-fl:--trace-out", 't-s:"', "t-v:$HOME", 't-s:/x"', "t-fl:-v", "t-o:|", "t-f:tee"
  ]);
  assert.deepEqual(classes("$ omega doctor\nOMEGA_HOME is set", "console"), ["t-p:$", "t-f:omega"]);
  assert.deepEqual(classes('{"a": "b", "n": -1, "t": true}', "json"), ['t-p:"a"', 't-s:"b"', 't-p:"n"', "t-n:-1", 't-p:"t"', "t-n:true"]);
  assert.deepEqual(classes("def run(x):\n    return None  # done", "python"), ["t-k:def", "t-f:run", "t-k:return", "t-n:None", "t-c:# done"]);
  assert.deepEqual(classes("image: x # c\nport: 80", "yaml"), ["t-p:image", "t-c:# c", "t-p:port", "t-n:80"]);
  assert.deepEqual(classes("@@ -1 +1 @@\n-a\n+b", "diff"), ["t-o:@@ -1 +1 @@", "t-del:-a", "t-add:+b"]);
  assert.equal(highlight("<b> & 'x'", "text"), "&lt;b&gt; &amp; &#39;x&#39;", "an unclaimed language is escaped, not coloured");
});

test("every token class has a light and a dark colour in assets/css/61-code-tokens.css", () => {
  const css = readFileSync(path.join(SITE, "assets", "css", "61-code-tokens.css"), "utf8");
  const blocks = [/^:root\{([^}]*)\}/m, /prefers-color-scheme: dark\)\{\s*:root\{([^}]*)\}/, /:root\[data-theme="light"\]\{([^}]*)\}/, /:root\[data-theme="dark"\]\{([^}]*)\}/].map(
    (pattern) => pattern.exec(css)?.[1] ?? ""
  );
  for (const cls of TOKEN_CLASSES) {
    const token = `--tok-${cls.slice(2)}`;
    assert.match(css, new RegExp(`\\.${cls}\\{[^}]*var\\(${token}\\)`), `.${cls} is not styled from ${token}`);
    for (const block of blocks) assert.match(block, new RegExp(`${token}:`), `${token} is missing from a theme block`);
  }
});

test("the info string: title, line highlights and bare words; output-of attributes are read like the gate", () => {
  assert.deepEqual(parseInfo('ts title="agent.ts" {3,5-7} screen'), { title: "agent.ts", lines: "3,5-7", words: new Set(["screen"]) });
  assert.deepEqual(parseInfo("js{2}"), { title: null, lines: "2", words: new Set() });
  assert.deepEqual(parseInfo("sh title='run it.sh'"), { title: "run it.sh", lines: null, words: new Set() });
  assert.deepEqual(parseOutputOf("node x.mjs --flag timeout=90 cwd=examples"), { command: "node x.mjs --flag", cwd: "examples" });
});

test("the Tested chip follows the include-tested runners of spec 4.4, and nothing else", () => {
  assert.equal(runnerFor("examples/cookbook/01-first-agent/index.mjs"), "examples/cookbook/01-first-agent/index.test.mjs");
  assert.equal(runnerFor("examples/cookbook/03-cli-spec-agent/agent.json"), "examples/cookbook/03-cli-spec-agent/index.test.mjs");
  assert.equal(runnerFor("docs/developer-guide/examples/03-tools.mjs"), "docs/developer-guide/examples/run-all.mjs");
  assert.equal(runnerFor("examples/docs/get-started/hello.ts"), "examples/docs/get-started/hello.test.ts");
  assert.equal(runnerFor("examples/docs/get-started/hello.test.ts"), "examples/docs/get-started/hello.test.ts");
  for (const untested of [
    "examples/cookbook/_shared/model.mjs",
    "examples/docs/_shared/models.ts",
    "examples/docs/migrate/from-langchain/before/agent.ts",
    "examples/multinode/node.mjs",
    "Dockerfile",
    "packages/core/src/framework.ts",
    "docs/developer-guide/examples/run-all.mjs"
  ]) {
    assert.equal(runnerFor(untested), null, untested);
  }
});

/**
 * The HTML of the one `.code-block` on a built page that contains `marker`. Blocks are
 * joined by newlines, and a block's own newlines are all inside its <pre>, so a block runs
 * to the first newline after its </pre>.
 */
async function blockOn(fixture, slug, marker) {
  const html = await read(fixture, slug);
  const blocks = [];
  for (let at = html.indexOf('<div class="code-block'); at >= 0; at = html.indexOf('<div class="code-block', at + 1)) {
    const end = html.indexOf("\n", html.indexOf("</pre>", at));
    blocks.push(html.slice(at, end < 0 ? undefined : end));
  }
  const found = blocks.filter((block) => block.includes(marker));
  assert.equal(found.length, 1, `expected one block with ${marker} on ${slug}, found ${found.length}`);
  return found[0];
}

const PAGE = [
  "# Code",
  "",
  "<!-- include: examples/cookbook/01-hello/index.mjs#L2-L3 -->",
  `${FENCE}js`,
  "const two = 2; // (1)",
  "console.log(one + two); // (2)",
  FENCE,
  "",
  "<!-- annotations -->",
  "1. The `second` constant.",
  "2. Prints three,",
  "   the sum.",
  "",
  "<!-- include: packages/x/src/file.ts#L1-L2 -->",
  `${FENCE}ts`,
  "export const a = 1;",
  "export const b = 2;",
  FENCE,
  "",
  "<!-- verified-by: examples/cookbook/01-hello/index.test.mjs -->",
  `${FENCE}bash`,
  "node examples/cookbook/01-hello/index.mjs",
  FENCE,
  "",
  "<!-- output-of: node examples/cookbook/01-hello/index.mjs timeout=30 -->",
  "",
  `${FENCE}text`,
  "3",
  FENCE,
  "",
  `${FENCE}ts title="agent.ts" {2}`,
  "const a = 1;",
  "const b = <T>(x: T) => x;",
  FENCE
].join("\n");

test("a built page: title bars, chips, output blocks, line numbers and highlights", async (t) => {
  const fixture = await makeFixture(t, { "docs/public-docs/guides/agents.md": PAGE });
  const result = await build(fixture);
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  // The chip's link is derived, not resolved again: the fixture's own 2 markers plus this
  // page's 3 are 5 sources; resolving each chip's test would make it 7.
  assert.equal(result.checked.sources, 5);
  const blob = `${REPO}/blob/dev`;

  const included = await blockOn(fixture, "guides/agents", "01-hello/index.mjs#L2-L3");
  assert.match(included, new RegExp(`<span class="code-source">Source: <a href="${blob}/examples/cookbook/01-hello/index.mjs#L2-L3"[^>]*>examples/cookbook/01-hello/index.mjs</a></span><span class="code-range">L2–L3</span>`));
  // Built without --evidence: the chip names the test CI runs, and says this build ran none (A4.6 item 10).
  assert.match(included, new RegExp(`<a class="code-chip code-tested" data-evidence="not-run" href="${blob}/examples/cookbook/01-hello/index.test.mjs"[^>]*>Not run in this build</a>`));
  // Each numbered line is a line anchor (B7, blocks/_line-anchors.mjs): an id and a self-link.
  assert.match(included, /<button class="copy"[^>]*>Copy<\/button><span class="copy-status sr-only" role="status" aria-live="polite" aria-atomic="true"><\/span><pre class="numbered ln-w1" tabindex="0" role="region" aria-label="Code \(js\)"><code class="language-js"><a class="ln" id="examples-cookbook-01-hello-index-mjs-L2" href="#examples-cookbook-01-hello-index-mjs-L2" data-n="2" aria-hidden="true" tabindex="-1"><\/a>/);
  assert.match(included, /<a class="ln" id="examples-cookbook-01-hello-index-mjs-L3" href="#examples-cookbook-01-hello-index-mjs-L3" data-n="3" aria-hidden="true" tabindex="-1"><\/a>/);

  const other = await blockOn(fixture, "guides/agents", "packages/x/src/file.ts");
  assert.doesNotMatch(other, /code-tested/, "a file no CI runner covers gets no Tested chip");
  assert.match(other, /data-n="1" aria-hidden="true" tabindex="-1"><\/a>.*\n.*data-n="2"/s);

  const shell = await blockOn(fixture, "guides/agents", "Verified by:");
  assert.match(shell, new RegExp(`<a class="code-chip code-tested" data-evidence="not-run" href="${blob}/examples/cookbook/01-hello/index.test.mjs"`));
  assert.match(shell, new RegExp(`<div class="code-source">Verified by: <a href="${blob}/examples/cookbook/01-hello/index.test.mjs"`));
  assert.match(shell, /<span class="t-f">node<\/span>/);

  const output = await blockOn(fixture, "guides/agents", "code-output");
  assert.match(output, /^<div class="code-block code-output" data-lang="text"><div class="code-head"><span class="code-title">Output · <code>node examples\/cookbook\/01-hello\/index.mjs<\/code><\/span>/);
  assert.match(output, /<span class="code-chip code-checked"[^>]*>Checked in CI<\/span>/);
  assert.doesNotMatch(output, /class="copy"/, "an output block has no copy button");
  assert.doesNotMatch(output, /timeout=/);

  // assets/js/30-copy.js copies the first <code> in the copy button's parent: on every block
  // with a button, that must be the block's code, not something in the title bar.
  for (const block of [included, other, shell]) assert.ok(block.indexOf("<code") > block.indexOf("<pre"), block.slice(0, 200));

  const titled = await blockOn(fixture, "guides/agents", "agent.ts");
  assert.match(titled, /<span class="code-title">agent\.ts<\/span>/);
  assert.match(titled, /<pre tabindex="0" role="region" aria-label="Code: [^"]*"><code class="language-ts">[^\n]*\n<span class="ln hl" aria-hidden="true"><\/span><span class="t-k">const<\/span> b/);
});

test("annotations: markers become badges, the list becomes notes, and the copied text has no markers", async (t) => {
  const fixture = await makeFixture(t, { "docs/public-docs/guides/agents.md": PAGE });
  assert.equal((await build(fixture)).ok, true);
  const page = await read(fixture, "guides/agents");
  const html = page.slice(page.indexOf("<article"), page.indexOf("</article>"));
  const block = html.slice(html.indexOf('<div class="code-block'), html.indexOf("</div>", html.indexOf('<ol class="code-notes">')) + 6);

  // assets/js/30-copy.js copies the textContent of the first <code> in the button's parent.
  const firstCode = /<code[^>]*>([\s\S]*?)<\/code>/.exec(block.slice(block.indexOf("</div>")));
  assert.equal(textOf(firstCode[1]), "const two = 2;\nconsole.log(one + two);");
  assert.match(block, /<span class="code-anno" data-n="1" role="img" aria-label="note 1"><\/span>\n/);
  assert.match(block, /<span class="code-anno" data-n="2" role="img" aria-label="note 2"><\/span><\/code>/);
  assert.match(block, /<ol class="code-notes"><li data-n="1">The <code>second<\/code> constant\.<\/li><li data-n="2">Prints three, the sum\.<\/li><\/ol><\/div>/);
  assert.doesNotMatch(html, /annotations|\/\/ \(1\)/, "the directive and the markers are gone from the page");
  assert.equal((html.match(/<ol/g) ?? []).length, 1, "the list is the notes, not a second list");
});

test("a code block the page gets wrong fails the build and names the page", async (t) => {
  const cases = [
    [[`${FENCE}js {3}`, "one();", FENCE], /page "Code": code block: line highlights \{3\}: line 3 is past the end of the block \(1 lines\)/],
    [[`${FENCE}js {x}`, "one();", FENCE], /"x" is not a line number/],
    [[`${FENCE}js`, "one(); // (1)", FENCE, "", "<!-- annotations -->", "", "Not a list."], /must be followed by an ordered list/],
    [[`${FENCE}js`, "one(); // (1)", "two(); // (2)", FENCE, "<!-- annotations -->", "1. Only one."], /annotation marker \(2\) has no note/],
    [[`${FENCE}js`, "one(); // (1)", FENCE, "<!-- annotations -->", "1. One.", "2. Two."], /annotation 2 is not marked in the code/]
  ];
  for (const [lines, message] of cases) {
    const fixture = await makeFixture(t, { "docs/public-docs/guides/agents.md": ["# Code", "", ...lines].join("\n") });
    await assert.rejects(build(fixture), message);
  }
});

test("a marker may open a trailing comment: the badge is drawn and the comment stays, without its number", () => {
  const code = ['const now = "2026-09-08"; // (1) one week later', "run(now); // (2)", 'print("#(1) not a marker")', "x = 1  # (1) python too"].join("\n");
  const { code: stripped, marks } = stripMarkers(code, 2);
  assert.equal(stripped, ['const now = "2026-09-08"; // one week later', "run(now);", 'print("#(1) not a marker")', "x = 1  # python too"].join("\n"));
  assert.deepEqual([...marks], [[0, [1]], [1, [2]], [3, [1]]], "a `#(1)` inside a string (no space before it) is code, not a marker");
  assert.throws(() => stripMarkers("run(); // (3) too far", 2), /annotation marker \(3\) has no note/);

  const { html } = renderMarkdown([`${FENCE}ts`, 'const now = "2026-09-08"; // (1) one week later', FENCE, "", "<!-- annotations -->", "1. One week after the events."].join("\n"));
  const code0 = /<code[^>]*>([\s\S]*?)<\/code>/.exec(html.slice(html.indexOf("<pre")))[1];
  assert.equal(textOf(code0), 'const now = "2026-09-08"; // one week later', "the copy button copies the comment, not the number");
  assert.match(html, /<span class="code-anno" data-n="1" role="img" aria-label="note 1"><\/span><\/code>/);
});

test("--keep-going: a page the renderer refuses is a problem, not a crash; its anchors still resolve", async (t) => {
  const broken = ["# Broken", "", "## Kept heading", "", `${FENCE}js`, "one();", FENCE, "", "<!-- annotations -->", "1. No marker in the code."].join("\n");
  const linker = ["# Linker", "", "See [the kept heading](broken.md#kept-heading) and [a missing one](broken.md#gone)."].join("\n");
  const fixture = await makeFixture(t, { "docs/public-docs/guides/broken.md": broken, "docs/public-docs/guides/linker.md": linker });
  await assert.rejects(build(fixture), /page "Broken", after "Kept heading": code block: annotation 1 is not marked in the code/, "without --keep-going the build still stops");

  const result = await build(fixture, { keepGoing: true });
  assert.equal(result.ok, false);
  assert.equal(result.written, true);
  assert.deepEqual(
    result.problems.map((problem) => [problem.kind ?? "link", problem.source, problem.href]),
    [
      ["render", "docs/public-docs/guides/broken.md", ""],
      ["link", "docs/public-docs/guides/linker.md", "broken.md#gone"]
    ],
    "the render problem comes first; the link to a heading the page really has is not reported"
  );
  assert.match(result.problems[0].reason, /annotation 1 is not marked in the code/);
  const page = await read(fixture, "guides/broken");
  assert.match(page, /This page did not render\./);
  assert.match(page, /<span id="kept-heading"><\/span>/);
  assert.match(await read(fixture, "guides/linker"), /<article/, "every other page is still written");
});

test("without the annotations directive, // (n) is ordinary code; with no include or title, the block is plain", () => {
  const { html } = renderMarkdown([`${FENCE}js`, "run(); // (1)", FENCE, "", "1. A list after the code."].join("\n"));
  assert.match(html, /<span class="t-c">\/\/ \(1\)<\/span>/);
  assert.match(html, /<ol><li>A list after the code\.<\/li><\/ol>/);
  assert.match(html, /^<div class="code-block" data-lang="js"><div class="code-head"><span class="code-fill"><\/span><span class="code-lang">js<\/span><\/div><button class="copy"[^>]*>Copy<\/button><span class="copy-status sr-only" role="status" aria-live="polite" aria-atomic="true"><\/span><pre tabindex="0" role="region" aria-label="Code \(js\)"><code class="language-js"><span class="t-f">run<\/span>/);
});
