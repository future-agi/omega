/**
 * @module blocks/_directive
 *
 * Shared by the directive blocks (blocks/directive.mjs and blocks/directives/*), the
 * callout and the details block: reading a directive comment, and scanning a run of
 * lines for the structure inside it without being fooled by code fences.
 *
 * A directive is ONE line holding one HTML comment, in one of three forms:
 *
 *   <!-- name -->                 <!-- steps -->, <!-- hero -->
 *   <!-- name key=value ... -->   <!-- tabs sync=run -->, <!-- cards cols=3 icons=rocket,book -->
 *   <!-- name: text -->           <!-- tab: No API key -->, <!-- page: type=how-to status=ready -->
 *
 * and a container closes with `<!-- /name -->`. On GitHub the comment vanishes and the
 * Markdown around it reads as a list, table, heading or code block, which is the point.
 * A comment whose words after the name are not `key=value` pairs is prose, not a
 * directive (`<!-- steps below were checked by hand -->` stays an ordinary comment).
 *
 * Scanning skips fenced code, so a page that SHOWS directive syntax inside a fence (the
 * docs-writing guide does) never has its example read as a directive, and it tracks
 * nesting, so a `<!-- tab: -->` or `### Step` inside a nested container belongs to that
 * container, not to the one around it.
 */

import { fenceOpener, isFenceCloser } from "./code.mjs";

const DIRECTIVE = /^\s*<!--\s*(\/?)([a-z][a-z0-9-]*)(:?)(.*?)\s*-->\s*$/;
const ATTRIBUTE = /\s*([a-z][a-z0-9-]*)=(?:"([^"]*)"|'([^']*)'|([^\s"']+))\s*/y;
const PROVENANCE = /^\s*<!--\s*(include|verified-by|output-of):/;

/** Directives whose content runs to a `<!-- /name -->` closer. */
export const CONTAINERS = new Set(["tabs", "steps", "cards", "hero"]);

/** `key=value` pairs (values may be quoted); null when the text is anything else. */
export function parseAttributes(text) {
  const attributes = {};
  ATTRIBUTE.lastIndex = 0;
  let at = 0;
  const source = text.trim();
  while (at < source.length) {
    ATTRIBUTE.lastIndex = at;
    const match = ATTRIBUTE.exec(source);
    if (!match) return null;
    attributes[match[1]] = match[2] ?? match[3] ?? match[4];
    at = ATTRIBUTE.lastIndex;
  }
  return attributes;
}

/**
 * The directive on a line, or null.
 *
 * @returns {{ closing: boolean, name: string, colon: boolean, text: string,
 *             attributes: Record<string, string> | null } | null}
 *   `text` is what follows the name (after the colon, when there is one). `attributes`
 *   is `text` read as `key=value` pairs, or null when it is not.
 */
export function parseDirective(line) {
  if (!line.includes("<!--")) return null;
  const match = DIRECTIVE.exec(line);
  if (!match) return null;
  const [, slash, name, colon, rest] = match;
  if (!colon && rest !== "" && !/^\s/.test(rest)) return null;
  const text = rest.trim();
  const attributes = parseAttributes(text);
  if (!colon && text !== "" && !attributes) return null; // prose after a directive-like word
  if (slash && (colon || text !== "")) return null;
  return { closing: Boolean(slash), name, colon: Boolean(colon), text, attributes };
}

/** A provenance marker (`include`, `verified-by`, `output-of`) that must sit right above its fence. */
export function isProvenanceMarker(line) {
  return PROVENANCE.test(line);
}

/** A structural change a line makes: +1 opens a container, -1 closes one, 0 neither. */
function nesting(line) {
  if (/^\s*<details(\s+open)?\s*>/i.test(line)) return 1;
  if (/^\s*<\/details>\s*$/i.test(line)) return -1;
  const directive = parseDirective(line);
  if (!directive || !CONTAINERS.has(directive.name)) return 0;
  return directive.closing ? -1 : 1;
}

/**
 * Visit the lines in [from, to) that are outside fenced code, with their nesting depth
 * relative to `from`. A container's opener and closer are reported at the depth outside
 * it, so the closer of the container that ENCLOSES the range arrives at depth -1.
 * `visit` may return true to stop. Fence lines are skipped, not visited.
 */
export function scan(lines, from, to, visit) {
  let depth = 0;
  for (let at = from; at < to; at += 1) {
    const fence = fenceOpener(lines[at]);
    if (fence) {
      at += 1;
      while (at < to && !isFenceCloser(lines[at], fence)) at += 1;
      continue;
    }
    const change = nesting(lines[at]);
    if (change < 0) depth -= 1;
    if (visit(at, lines[at], depth)) return;
    if (change > 0) depth += 1;
  }
}

/** The index of the `<!-- /name -->` that closes the opener at `from`, or -1. */
export function findClose(lines, from, name) {
  let depth = 0;
  let found = -1;
  scan(lines, from + 1, lines.length, (at, line) => {
    const directive = parseDirective(line);
    if (!directive || directive.name !== name) return false;
    if (!directive.closing) depth += 1;
    else if (depth === 0) {
      found = at;
      return true;
    } else depth -= 1;
    return false;
  });
  return found;
}

/** The lines that are neither blank nor an HTML comment line. */
export function contentLines(lines) {
  return lines.filter((line) => line.trim() !== "" && !/^\s*<!--.*-->\s*$/.test(line));
}

/**
 * An Error that says where it happened. A block cannot see the page's file name, so the
 * message names the page title (its first H1) and the last heading before the problem.
 */
export function directiveError(ctx, message) {
  const headings = ctx.state?.headings ?? [];
  const title = headings.find((heading) => heading.depth === 1);
  const last = headings.at(-1);
  const where = [];
  if (title) where.push(`page "${title.text}"`);
  if (last && last !== title) where.push(`after "${last.text}"`);
  return new Error(`${where.length > 0 ? `${where.join(", ")}: ` : ""}${message}`);
}

/** Reject attributes a directive does not define, so a typo fails instead of being ignored. */
export function checkAttributes(ctx, directive, allowed) {
  for (const key of Object.keys(directive.attributes ?? {})) {
    if (!allowed.includes(key)) {
      const known = allowed.length > 0 ? `it takes ${allowed.join(", ")}` : "it takes none";
      throw directiveError(ctx, `<!-- ${directive.name} --> has no attribute "${key}" (${known})`);
    }
  }
  return directive.attributes ?? {};
}
