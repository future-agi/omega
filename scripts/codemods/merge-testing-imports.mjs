#!/usr/bin/env node
/**
 * Merge the named imports an example file takes from `@omega/core/testing` into one statement.
 *
 * `examples-use-testing-api.mjs` changes only the module specifier of a statement, so that no file gains
 * or loses a line, and a file that imported from two of the old helper modules ends up with two
 * statements from `@omega/core/testing`. This step merges them into the first one (names sorted, a
 * type-only statement kept as `import type`, a mixed list with inline `type` modifiers, a list longer
 * than one line wrapped one name per line) and removes the others. Removing lines moves the code below
 * them, so it also moves the line range of every `<!-- include: <file>#Lx-Ly -->` marker into a file it
 * changed. Then `pnpm docs:sync-snippets` re-syncs those fences and `node scripts/docs/heal-citations.mjs
 * --fix` re-points the `file:line` citations.
 *
 *   node scripts/codemods/merge-testing-imports.mjs [--root <repo>] [--write]
 *
 * Without `--write` it is a check: it lists the files with more than one such statement and exits 1
 * (0 when there are none). A namespace, default or side-effect import of the module is left alone, and
 * so is every statement of a file that has one.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MODULE = "@omega/core/testing";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const STATEMENT = /^import (type )?\{([^}]*)\} from "@omega\/core\/testing";[ \t]*$/gm;
const OTHER_IMPORT = /^import (?:\* as [\w$]+|[\w$]+(?:\s*,[^;]*)?|) ?(?:from )?"@omega\/core\/testing";/m;
const MAX_LINE = 120;

/** The specifiers of one statement, each `{ name, text, type }` (`text` keeps an `as` alias). */
function specifiers(clause, typeOnly) {
  return clause.split(",").map((part) => part.trim()).filter(Boolean).map((part) => {
    const inlineType = /^type\s+/.test(part);
    const text = part.replace(/^type\s+/, "");
    return { name: text.split(/\s+as\s+/)[0], text, type: typeOnly || inlineType };
  });
}

/** The merged statement's lines. */
function mergedStatement(all) {
  const seen = new Map();
  for (const item of all) {
    const key = item.text;
    // A name imported once as a value and once as a type is imported as a value.
    seen.set(key, seen.has(key) ? { ...item, type: seen.get(key).type && item.type } : item);
  }
  const items = [...seen.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.text.localeCompare(b.text));
  const allTypes = items.every((item) => item.type);
  const parts = items.map((item) => (item.type && !allTypes ? `type ${item.text}` : item.text));
  const head = allTypes ? "import type {" : "import {";
  const single = `${head} ${parts.join(", ")} } from "${MODULE}";`;
  if (single.length <= MAX_LINE) return [single];
  return [head, ...parts.map((part, index) => `  ${part}${index < parts.length - 1 ? "," : ""}`), `} from "${MODULE}";`];
}

/**
 * Merge every `import { ... } from "@omega/core/testing"` statement of `text` into the first one.
 * Returns the new text and `lineMap`, which takes a 1-based line of the old text to its line in the
 * new one (a removed statement's lines go to the merged statement's first line).
 */
export function mergeTestingImports(text) {
  const matches = [...text.matchAll(STATEMENT)];
  const identity = { text, lineMap: (line) => line };
  if (matches.length < 2 || OTHER_IMPORT.test(text.replace(STATEMENT, ""))) return identity;
  const lines = text.split("\n");
  const lineOf = (offset) => text.slice(0, offset).split("\n").length - 1;
  const spans = matches.map((match) => ({ start: lineOf(match.index), end: lineOf(match.index + match[0].length) }));
  const merged = mergedStatement(matches.flatMap((match) => specifiers(match[2], match[1] !== undefined)));
  const out = [];
  const map = new Array(lines.length);
  for (let index = 0; index < lines.length; index += 1) {
    const span = spans.find((item) => index >= item.start && index <= item.end);
    if (span === undefined) {
      map[index] = out.length;
      out.push(lines[index]);
    } else if (span === spans[0]) {
      if (index === span.start) {
        map[index] = out.length;
        out.push(...merged);
      } else {
        map[index] = map[span.start];
      }
    } else {
      map[index] = map[spans[0].start];
    }
  }
  return { text: out.join("\n"), lineMap: (line) => (map[line - 1] ?? line - 1) + 1 };
}

/** `markdown` with the line range of each include marker into `file` moved through `lineMap`. */
export function shiftIncludeMarkers(markdown, file, lineMap) {
  const marker = new RegExp(`(<!-- include: ${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}#L)(\\d+)(?:-L(\\d+))?( -->)`, "g");
  return markdown.replace(marker, (_all, open, from, to, close) =>
    `${open}${lineMap(Number(from))}${to !== undefined ? `-L${lineMap(Number(to))}` : ""}${close}`
  );
}

function walk(root, relative, keep, out = []) {
  const dir = path.join(root, relative);
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const child = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) walk(root, child, keep, out);
    else if (keep(child)) out.push(child);
  }
  return out;
}

/** The example files with more than one statement to merge, each with its merged text and line map. */
export function planMerge(root = REPO_ROOT) {
  return walk(root, "examples", (file) => /\.(ts|mjs)$/.test(file)).flatMap((file) => {
    const before = readFileSync(path.join(root, file), "utf8");
    const merged = mergeTestingImports(before);
    return merged.text === before ? [] : [{ file, ...merged }];
  });
}

export function main(argv = process.argv.slice(2), out = process.stdout) {
  const rootAt = argv.indexOf("--root");
  const root = rootAt >= 0 ? path.resolve(argv[rootAt + 1]) : REPO_ROOT;
  const write = argv.includes("--write");
  const plan = planMerge(root);
  if (!write) {
    out.write(`merge-testing-imports: ${plan.length} file(s) to merge\n`);
    for (const entry of plan.slice(0, 20)) out.write(`  ${entry.file}\n`);
    if (plan.length > 20) out.write(`  ... and ${plan.length - 20} more\n`);
    return plan.length > 0 ? 1 : 0;
  }
  const pages = [
    ...walk(root, "docs/public-docs", (file) => file.endsWith(".md")),
    ...walk(root, "examples", (file) => file.endsWith(".md")),
    ...walk(root, "skills", (file) => file.endsWith(".md")),
    ...(existsSync(path.join(root, "README.md")) ? ["README.md"] : [])
  ];
  let moved = 0;
  for (const page of pages) {
    const before = readFileSync(path.join(root, page), "utf8");
    const after = plan.reduce((text, entry) => shiftIncludeMarkers(text, entry.file, entry.lineMap), before);
    if (after !== before) {
      writeFileSync(path.join(root, page), after);
      moved += 1;
    }
  }
  for (const entry of plan) writeFileSync(path.join(root, entry.file), entry.text);
  out.write(`merge-testing-imports: merged ${plan.length} file(s); moved include markers on ${moved} page(s)\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
