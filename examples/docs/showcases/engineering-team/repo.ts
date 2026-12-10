// Showcase "An engineering team of agents": the repository the team works on. A small blog
// package whose src/share-card.js already calls three helpers that do not exist yet. The tests
// under test/ and the docs check under scripts/ are the maintainers': the team can read them,
// never change them, and the CI runner runs them to decide whether a subtask's work counts.
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** The helpers the feature needs, by file name under src/ and docs/, with their function names. */
export const HELPERS: Readonly<Record<string, string>> = {
  slugify: "slugify",
  truncate: "truncate",
  "reading-time": "readingTime"
};

const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The docs crew writes docs/<key>.md for each helper key, so a planner's docs path that spells the
 * name another way (docs/readingTime.md) is aligned to the key the maintainers' check reads. */
export function alignDocPaths(files: readonly string[]): string[] {
  const aligned = files.map((file) => {
    const stem = /^docs\/(.+)\.md$/.exec(file)?.[1];
    const key = stem === undefined ? undefined : Object.keys(HELPERS).find((helper) =>
      squash(helper) === squash(stem) || squash(HELPERS[helper]!) === squash(stem));
    return key === undefined ? file : `docs/${key}.md`;
  });
  return [...new Set(aligned)];
}

/** The maintainers' part of the repository: agents can read it, never change it. */
export const MAINTAINED = ["test", "scripts"];

const lines = (...text: string[]) => `${text.join("\n")}\n`;
const header = (fn: string, file: string) => [
  'import { test } from "node:test";',
  'import assert from "node:assert/strict";',
  `import { ${fn} } from "../src/${file}.js";`,
  ""
];

/** Every file of the repository before the team starts: the code, the tests and the docs check. */
export const REPO_FILES: Readonly<Record<string, string>> = {
  "package.json": lines('{ "name": "blog-kit", "type": "module" }'),
  "src/share-card.js": lines(
    'import { slugify } from "./slugify.js";',
    'import { truncate } from "./truncate.js";',
    'import { readingTime } from "./reading-time.js";',
    "",
    "export function shareCard(post) {",
    "  return {",
    "    url: `/posts/${slugify(post.title)}`,",
    "    preview: truncate(post.body, 40),",
    "    minutes: readingTime(post.body)",
    "  };",
    "}"
  ),
  "test/slugify.test.js": lines(
    ...header("slugify", "slugify"),
    'test("lowercases and joins words with dashes", () => {',
    '  assert.equal(slugify("Hello, World!"), "hello-world");',
    "});",
    'test("strips accents", () => {',
    '  assert.equal(slugify("Crème Brûlée"), "creme-brulee");',
    "});",
    'test("never starts, ends or doubles a dash", () => {',
    '  assert.equal(slugify("  --Ship it--  now "), "ship-it-now");',
    "});"
  ),
  "test/truncate.test.js": lines(
    ...header("truncate", "truncate"),
    'test("leaves short text alone", () => {',
    '  assert.equal(truncate("Short post", 20), "Short post");',
    "});",
    'test("keeps the result within max, ellipsis included", () => {',
    '  const out = truncate("Agents that work together", 12);',
    "  assert.ok(out.length <= 12, `${JSON.stringify(out)} has ${out.length} characters`);",
    "});",
    'test("cuts at a word boundary", () => {',
    '  assert.equal(truncate("Agents that work together", 12), "Agents that…");',
    "});"
  ),
  "test/reading-time.test.js": lines(
    ...header("readingTime", "reading-time"),
    'test("is at least one minute", () => {',
    '  assert.equal(readingTime(""), 1);',
    "});",
    'test("rounds up at 200 words a minute", () => {',
    '  assert.equal(readingTime("word ".repeat(450)), 3);',
    "});"
  ),
  "test/share-card.test.js": lines(
    ...header("shareCard", "share-card"),
    'test("builds the card a post is shared with", () => {',
    '  const card = shareCard({ title: "Agents that work together", body: "word ".repeat(450) });',
    '  assert.equal(card.url, "/posts/agents-that-work-together");',
    '  assert.ok(card.preview.length <= 40 && card.preview.endsWith("…"));',
    "  assert.equal(card.minutes, 3);",
    "});"
  ),
  "scripts/check-docs.js": lines(
    'import { existsSync, readFileSync } from "node:fs";',
    "",
    `const helpers = ${JSON.stringify(HELPERS)};`,
    "let failed = 0;",
    "for (const [file, fn] of Object.entries(helpers)) {",
    "  const path = `docs/${file}.md`;",
    '  const text = existsSync(path) ? readFileSync(path, "utf8") : "";',
    '  const problem = text === "" ? "is missing"',
    '    : !/^## Example$/m.test(text) ? "has no ## Example section"',
    "    : !text.includes(`${fn}(`) ? `never calls ${fn}()` : undefined;",
    "  if (problem === undefined) console.log(`ok - ${path}`);",
    "  else {",
    "    failed += 1;",
    "    console.log(`not ok - ${path} ${problem}`);",
    "  }",
    "}",
    "console.log(`# pass ${Object.keys(helpers).length - failed}`);",
    "console.log(`# fail ${failed}`);",
    "process.exitCode = failed === 0 ? 0 : 1;"
  )
};

/** A new directory under the OS temp directory, with symlinks resolved. */
export function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** Write the repository into `root`, once: a second call finds it there and leaves it alone. */
export function createRepo(root: string): string {
  if (existsSync(join(root, "package.json"))) return root;
  for (const [path, text] of Object.entries(REPO_FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** A fresh copy of the repository at `dest`: a checkout a worker or the CI runner can use. */
export function checkout(base: string, dest: string): string {
  mkdirSync(dest, { recursive: true });
  cpSync(base, dest, { recursive: true });
  return dest;
}

export async function main(root = tempDir("omega-blog-kit-")) {
  return createRepo(root);
}

if (process.argv[1] === import.meta.filename) console.log(await main());
