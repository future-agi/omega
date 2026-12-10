/**
 * @module gates/diagram-ids
 *
 * A diagram that names an API names a real one (spec 4.4, packet B5). Every ```mermaid fence
 * is read with the site renderer's own parser (docs/public-docs/site/diagram/_diagram.mjs), so
 * "a label" means exactly what the site draws, and every backticked identifier in a node, link,
 * subgraph, participant, message or note label must be an export:
 *
 *   - a value export: `sdk[].name` or any `core[].values` entry of
 *     scripts/docs/sdk-reference.exports.json (the SDK plus every @omega/core entry point,
 *     which re-exports @omega/memory);
 *   - or an exported type: a name declared `export interface|type|class|enum` in a non-test
 *     `packages/<pkg>/src/**` file (the export list holds values only, so `RunOutput`-style
 *     types are looked up in the source).
 *
 * An identifier is a bare name or a call, `` `runAgent` `` or `` `runAgent()` ``. Anything
 * else in backticks (`app.run`, `omega run`, `--flag`, `a/b.ts`) is not checked. An option
 * field such as `maxTurns` is not an export: write it without backticks, or name the export
 * that owns it.
 *
 *   diagram-unknown-id    a backticked identifier that is not an export (key: the identifier)
 *   diagram-unsupported   the fence does not parse: a construct outside the drawn subset, or no
 *                         alt text. The site build fails on the same fence; this points at the
 *                         page and line (key: the parser's message)
 *
 * Contract: the gate module of scripts/docs/gates/_runner.mjs. `check` is synchronous; with no
 * export list in the checked tree it notes that and checks nothing.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { codeSpans } from "../../../docs/public-docs/site/diagram/_text.mjs";
import { diagramLabels, parseDiagram } from "../../../docs/public-docs/site/diagram/_diagram.mjs";

export const EXPORTS_FILE = "scripts/docs/sdk-reference.exports.json";
const IDENTIFIER = /^([A-Za-z_$][\w$]*)(?:\(\))?$/;
const TYPE_DECLARATION = /^\s*export\s+(?:declare\s+)?(?:abstract\s+)?(?:interface|type|class|enum|const\s+enum)\s+([A-Za-z_$][\w$]*)/gm;

/** Value exports from the export list, or null when the tree has none. */
export function valueExports(root) {
  let data;
  try {
    data = JSON.parse(readFileSync(path.join(root, EXPORTS_FILE), "utf8"));
  } catch {
    return null;
  }
  const names = new Set();
  for (const entry of data.sdk ?? []) if (entry?.name) names.add(entry.name);
  for (const entry of data.core ?? []) for (const name of entry?.values ?? []) names.add(name);
  return names;
}

/** Type names exported from package sources (`packages/<pkg>/src/**`, tests and .d.ts skipped). */
export function typeExports(root) {
  const names = new Set();
  const visit = (directory) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && !entry.name.startsWith(".")) visit(full);
      } else if (/\.(?:ts|tsx|mts)$/.test(entry.name) && !/\.(?:test|spec)\.\w+$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        for (const match of readFileSync(full, "utf8").matchAll(TYPE_DECLARATION)) names.add(match[1]);
      }
    }
  };
  let packages = [];
  try {
    packages = readdirSync(path.join(root, "packages"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return names;
  }
  for (const entry of packages) visit(path.join(root, "packages", entry.name, "src"));
  return names;
}

/**
 * The problems in one mermaid fence body. `known(name)` says whether a name is an export.
 * Returns `[{ line, code, message, key }]`, `line` 1-based within the body.
 */
export function checkDiagram(body, info, known) {
  let parsed;
  try {
    parsed = parseDiagram(body, info);
  } catch (error) {
    if (error?.name !== "DiagramError") throw error;
    return [{ line: Math.max(1, error.line), code: "diagram-unsupported", message: `the site cannot draw this diagram: ${error.message}`, key: error.message }];
  }
  const problems = [];
  for (const label of diagramLabels(parsed)) {
    for (const span of codeSpans(label.lines)) {
      const name = IDENTIFIER.exec(span.trim())?.[1];
      if (!name || known(name)) continue;
      problems.push({
        line: label.line,
        code: "diagram-unknown-id",
        message:
          `\`${span}\` in a diagram label is not an export of @omega/sdk or @omega/core (${EXPORTS_FILE}) ` +
          "or an exported type in packages/*/src; name a real export, or drop the backticks if it is not an API name (an option field, a concept)",
        key: name
      });
    }
  }
  return problems;
}

/** The mermaid fences of a page as the checker scanned them: `{ open, body, info }`. */
export function mermaidFences(page) {
  return page.scan.fences
    .filter((fence) => fence.lang === "mermaid")
    .map((fence) => ({
      open: fence.open,
      info: fence.info,
      body: page.lines
        .slice(fence.open + 1, fence.close ?? page.lines.length)
        .map((line) => (line.startsWith(fence.indent) ? line.slice(fence.indent.length) : line.trimStart()))
        .join("\n")
    }));
}

export const gate = {
  name: "diagram-ids",
  description: "mermaid diagrams parse in the site's subset, and backticked identifiers in their labels are real exports",
  check(context, report) {
    const pages = context.pages.map((page) => ({ page, fences: mermaidFences(page) })).filter((entry) => entry.fences.length > 0);
    if (pages.length === 0) return;
    const values = valueExports(context.root);
    if (!values) {
      context.note?.(`${EXPORTS_FILE} is missing or unreadable: diagram-ids checked nothing`);
      return;
    }
    let types = null;
    const known = (name) => values.has(name) || (types ??= typeExports(context.root)).has(name);
    for (const { page, fences } of pages) {
      for (const fence of fences) {
        for (const problem of checkDiagram(fence.body, fence.info, known)) {
          report(page.file, fence.open + problem.line, problem.code, problem.message, { key: problem.key });
        }
      }
    }
  }
};
