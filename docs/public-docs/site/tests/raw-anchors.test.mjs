/** Standalone raw anchors are link targets, not headings or general HTML. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { escapeHtml, renderMarkdown } from "../markdown.mjs";
import { pageSections } from "../search/sections.mjs";
import { tocHtml, tocInlineHtml } from "../shell/_toc.mjs";
import { BASE_TREE, build, FENCE, makeFixture, outline, read } from "./_fixture.mjs";

const ANCHOR = '<a id="source-Example_2"></a>';
const STRAY = "docs/public-docs/stray.md";

test("raw anchors: a one-line block renders only the element and collects a target", () => {
  for (const source of [ANCHOR, `\n\n${ANCHOR}\n\n`, `\r\n${ANCHOR}\r\n`]) {
    const rendered = renderMarkdown(source);
    assert.equal(rendered.html, ANCHOR);
    assert.deepEqual(rendered.anchors, ["source-Example_2"]);
    assert.deepEqual(rendered.headings, []);
  }
  const rendered = renderMarkdown(`${ANCHOR}\n<details><summary>Source</summary>\n\nEvidence.\n\n</details>`);
  assert.ok(rendered.html.startsWith(`${ANCHOR}\n<details`));
});

test("raw anchors: an anchor indented one to three spaces counts only directly above a same-indent <details>", () => {
  for (const marker of ["- ", "1. "]) {
    const indent = " ".repeat(marker.length);
    const rendered = renderMarkdown(`${marker}A claim.\n${indent}Continued.\n\n${indent}${ANCHOR}\n${indent}<details><summary>Source</summary>\n\n${indent}Evidence.\n\n${indent}</details>`);
    assert.deepEqual(rendered.anchors, ["source-Example_2"]);
    assert.ok(rendered.html.includes(`${ANCHOR}\n<details`));
    const code = renderMarkdown(`${marker}A claim.\n\n${indent}    ${ANCHOR}`);
    assert.deepEqual(code.anchors, []);
    assert.ok(!code.html.includes(ANCHOR));
  }
});

test("raw anchors: indentation never unlocks an anchor from earlier list-looking or fenced lines", async (t) => {
  const target = '<a id="source-x"></a>';
  const details = "<details><summary>Source</summary>\n\nEvidence.\n\n</details>";
  const cases = [
    `    - example code\n\n      ${target}`,
    `    1. example code\n\n       ${target}`,
    `- Parent\n\n      - example code\n\n        ${target}`,
    `1. Parent\n\n       1. example code\n\n          ${target}`,
    "```md\n- example\n  ```\n\n  " + target,
    "```text\n- Example parent\n    - Example child\n      ```\n\n      " + target,
    `${details.replace("Evidence.", "\`\`\`md\n- example\n  \`\`\`\n\n  " + target)}`,
    `- Parent.\n  Continued.\n    - Child.\n\n      ${target}\n      ${details.split("\n")[0]}\n\n      Evidence.\n\n      </details>`,
    `  ${target}`,
    `  ${target}\n   <details><summary>Source</summary>\n\n   x\n\n   </details>`
  ];
  for (const source of cases) {
    const rendered = renderMarkdown(source);
    assert.deepEqual(rendered.anchors, [], source);
    assert.ok(!rendered.html.includes(target), source);
    // Alongside a real heading with the same id: no duplicate, because nothing registers.
    const withHeading = await build(await makeFixture(t, { [STRAY]: `# Stray\n\n## source-x\n\n${source}\n` }));
    assert.equal(withHeading.ok, true, `${source}\n${JSON.stringify(withHeading.problems)}`);
    // And a link to it fails: the example is not a target.
    const ghost = await build(await makeFixture(t, { [STRAY]: `# Stray\n\n[Example](#source-x)\n\n${source}\n` }));
    assert.equal(ghost.ok, false, source);
    assert.ok(ghost.problems.some((problem) => problem.reason.includes("#source-x")), source);
  }
});

test("raw anchors: same-page, cross-page and repository Markdown links pass the gate", async (t) => {
  const fixture = await makeFixture(t, {
    [STRAY]: `# Stray\n\n[Here](#source-Example_2), [there](reference/cli.md#source-cli), [repository](../../examples/README.md#source-repo).\n\n${ANCHOR}\n`,
    "docs/public-docs/reference/cli.md": '# CLI\n\n## Commands\n\n<a id="source-cli"></a>\n',
    "examples/README.md": '# Examples\n\n<a id="source-repo"></a>\n'
  });
  const result = await build(fixture);
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  const html = await read(fixture, "stray");
  assert.ok(html.includes(ANCHOR));
  assert.ok(!html.includes(`<p>${escapeHtml(ANCHOR)}</p>`));
  assert.match(html, /href="reference\/cli.html#source-cli"/);
  assert.match(html, /href="#source-Example_2"/);
});

test("raw anchors: a missing id still fails on the same page, another page and a repository file", async (t) => {
  const fixture = await makeFixture(t, {
    [STRAY]: `# Stray\n\n${ANCHOR}\n\n[Here](#missing), [there](reference/cli.md#missing), [repository](../../examples/README.md#missing).\n`
  });
  const result = await build(fixture);
  assert.equal(result.ok, false);
  assert.equal(result.written, false);
  assert.equal(result.problems.length, 3);
  assert.ok(result.problems.every((problem) => problem.reason.includes("#missing")));
});

test("raw anchors: fenced and indented lines, table cells and paragraph content stay escaped", () => {
  for (const source of [
    `${FENCE}html\n${ANCHOR}\n${FENCE}`,
    `~~~html\n${ANCHOR}\n~~~`,
    `    ${ANCHOR}`,
    `\t${ANCHOR}`,
    `| Target |\n| --- |\n| ${ANCHOR} |`,
    `Before ${ANCHOR} after.`,
    `Before\n${ANCHOR}`,
    `${ANCHOR}\nAfter`,
    `${ANCHOR}\n${ANCHOR}`
  ]) {
    const rendered = renderMarkdown(source);
    assert.deepEqual(rendered.anchors, [], source);
    assert.ok(!rendered.html.includes(ANCHOR), source);
    // Syntax highlighting can split the escaped tag across spans, but it is code.
    if (source.startsWith(FENCE) || source.startsWith("~~~")) assert.match(rendered.html, /<pre[\s>]/);
    else assert.ok(rendered.html.includes(escapeHtml(ANCHOR)), source);
  }
});

test("raw anchors: other attributes, quotes, tags and malformed forms stay escaped", () => {
  for (const source of [
    '<a id="source-x" class="extra"></a>',
    "<a id='source-x'></a>",
    '<a id="source-x">content</a>',
    '<a id="source-x">',
    '<span id="source-x"></span>',
    '<a name="source-x"></a>',
    '<a id="9source"></a>',
    '<a id="source.x"></a>',
    '<a id="source&amp;x"></a>',
    '<a id="source-x"></a> ',
    ' <a id="source-x"></a>',
    '<a id="source-x"></a><b>other</b>'
  ]) {
    const rendered = renderMarkdown(source);
    assert.deepEqual(rendered.anchors, [], source);
    assert.equal(rendered.html, `<p>${escapeHtml(source.trim())}</p>`, source);
  }
});

for (const [name, markdown] of [
  ["heading before anchor", '# Stray\n\n## source-x\n\n<a id="source-x"></a>'],
  ["heading after anchor", '# Stray\n\n<a id="source-x"></a>\n\n## source-x'],
  ["two raw anchors", '# Stray\n\n<a id="source-x"></a>\n\n<a id="source-x"></a>'],
  ["suffixed heading", '# Stray\n\n## source\n\n## source\n\n<a id="source-1"></a>'],
  ["nested Source body", '# Stray\n\n## source-x\n\n<details><summary>Source</summary>\n\n<a id="source-x"></a>\n\n</details>']
]) {
  test(`raw anchors: duplicate with ${name} is a build problem`, async (t) => {
    const fixture = await makeFixture(t, { [STRAY]: markdown });
    await assert.rejects(build(fixture), /duplicate anchor id #source/);
    const preview = await build(fixture, { keepGoing: true });
    assert.equal(preview.ok, false);
    assert.ok(preview.problems.some((problem) => problem.source === STRAY && /duplicate anchor id/.test(problem.reason)));
  });
}

test("raw anchors: repository Markdown duplicates also fail the build", async (t) => {
  const fixture = await makeFixture(t, {
    [STRAY]: '# Stray\n\n[Repository](../../examples/README.md#source-x).\n',
    "examples/README.md": '# source-x\n\n<a id="source-x"></a>\n'
  });
  await assert.rejects(build(fixture), /duplicate anchor id #source-x/);
});

test("raw anchors: no heading count, TOC, search section, sidebar or pager changes", async (t) => {
  const original = `${BASE_TREE[STRAY]}\n## Section\n\nBody.\n`;
  const markdown = `${original}\n${ANCHOR}\n`;
  const fixture = await makeFixture(t, { [STRAY]: markdown });
  const result = await build(fixture);
  assert.equal(result.ok, true);
  const page = result.pages.find((page) => page.slug === "stray");
  const before = renderMarkdown(original);
  assert.deepEqual(page.headings, before.headings);
  assert.equal(tocHtml(page.headings), tocHtml(before.headings));
  assert.equal(tocInlineHtml(page.headings), tocInlineHtml(before.headings));
  assert.deepEqual(pageSections(page), pageSections({ ...page, markdown: original, headings: before.headings }));
  const baseline = await build(await makeFixture(t, { [STRAY]: original }));
  assert.deepEqual(outline(result.groups), outline(baseline.groups));
  assert.deepEqual(result.sequence.map((entry) => entry.slug), baseline.sequence.map((entry) => entry.slug));
});
