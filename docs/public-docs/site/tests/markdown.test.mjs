/**
 * The Markdown renderer: GitHub heading slugs, comments, and fences read the way the checker reads them.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderMarkdown } from "../markdown.mjs";
import { FENCE } from "./_fixture.mjs";

test("the renderer uses GitHub's heading slugs and keeps comments out of the page", () => {
  const { html, headings } = renderMarkdown(
    [
      "# The `max_tool_calls` option",
      "## Setup",
      "## Setup",
      "## See [the guide](guide.md) — **now**",
      "",
      "<!-- a note for authors",
      "spanning lines -->",
      "Text after.",
      "",
      "---",
      "",
      "> ## Quoted heading"
    ].join("\n")
  );
  assert.deepEqual(
    headings.map((heading) => heading.id),
    ["the-max_tool_calls-option", "setup", "setup-1", "see-the-guide--now", "quoted-heading"]
  );
  assert.equal(headings[3].text, "See the guide — now");
  assert.doesNotMatch(html, /note for authors/);
  assert.match(html, /<p>Text after.<\/p>\n<hr>/);
});

test("fences follow the checker: tildes, longer fences and info strings never swallow the page", () => {
  const { html } = renderMarkdown(
    [
      "~~~js",
      "const tilde = 1;",
      "~~~",
      "",
      "````md",
      `${FENCE}js`,
      "inner();",
      FENCE,
      "````",
      "",
      `${FENCE}js title="x.js"`,
      "const info = 1;",
      FENCE,
      "",
      "After the fences."
    ].join("\n")
  );
  // The text of each block's <code>, with the highlighter's spans (tests/code.test.mjs) dropped.
  const blocks = [...html.matchAll(/data-lang="([^"]*)">[\s\S]*?<pre[^>]*><code[^>]*>([\s\S]*?)<\/code>/g)].map((match) => [match[1], match[2].replace(/<[^>]*>/g, "")]);
  assert.deepEqual(blocks, [
    ["js", "const tilde = 1;"],
    ["md", "```js\ninner();\n```"],
    ["js", "const info = 1;"]
  ]);
  assert.match(html, /<p>After the fences\.<\/p>$/);
});

test("a linked code label and the same plain heading share a slug base", () => {
  const { headings, html } = renderMarkdown(
    ["## Use [`max_tool_calls`](options.md)", "## Use max_tool_calls", "## `[example](file.md)`"].join("\n")
  );
  assert.equal(headings[0].text, "Use max_tool_calls");
  assert.deepEqual(
    headings.map((heading) => heading.id),
    ["use-max_tool_calls", "use-max_tool_calls-1", "examplefilemd"]
  );
  assert.equal(headings[2].text, "[example](file.md)");
  assert.match(html, /<a href="options.md"><code>max_tool_calls<\/code><\/a>/);
});
