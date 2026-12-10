import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { scanMarkdown, stripInlineCode } from "../../check-public-docs.mjs";

// The docs site compiles every page as MDX. A bare `<NAME>` placeholder inside a table cell opens a JSX
// tag that never closes, and the site sync refuses the page. Write placeholders in backticks.
const HTML = new Set("a b br code details div em h1 h2 h3 h4 hr i img kbd li ol p pre span strong sub summary sup table tbody td th thead tr ul picture source video".split(" "));
const GENERATED = "reference/packages/";

export function bareTableTags(text) {
  const scan = scanMarkdown(text);
  const found = [];
  scan.lines.forEach((line, index) => {
    if (scan.inFence[index] || scan.inComment[index] || !/^\s*\|/.test(line)) return;
    const visible = stripInlineCode(line).replace(/<!--.*?-->/g, "");
    for (const match of visible.matchAll(/<([A-Za-z_][\w.-]*)>/g)) {
      if (!HTML.has(match[1].toLowerCase())) found.push({ line: index + 1, tag: match[0] });
    }
  });
  return found;
}

test("bareTableTags flags a placeholder in a table cell and ignores code spans, fences and html", () => {
  assert.deepEqual(bareTableTags("| a | https://x/<ID>/y |"), [{ line: 1, tag: "<ID>" }]);
  assert.deepEqual(bareTableTags("| a | `https://x/<ID>/y` |"), []);
  assert.deepEqual(bareTableTags("```\n| a | <ID> |\n```"), []);
  assert.deepEqual(bareTableTags("| a | x<br>y |"), []);
  assert.deepEqual(bareTableTags("prose with <ID> outside a table"), []);
});

test("public docs tables hold no bare <placeholder> that breaks the MDX site build", () => {
  const root = fileURLToPath(new URL("../../../docs/public-docs/", import.meta.url));
  const walk = (dir) => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : path.endsWith(".md") ? [path] : [];
  });
  const bad = [];
  for (const file of walk(root)) {
    const rel = relative(root, file);
    if (rel.startsWith(GENERATED)) continue;
    for (const hit of bareTableTags(readFileSync(file, "utf8"))) bad.push(`${rel}:${hit.line} ${hit.tag}`);
  }
  assert.deepEqual(bad, []);
});
