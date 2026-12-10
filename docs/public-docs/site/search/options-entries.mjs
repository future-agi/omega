/**
 * @module search/options-entries
 *
 * Option entries (docs v2 A4.11, SE-03): every row of a generated fields table is its
 * own search entry, named `Type.field`, so a search for `RunAgentOptions.maxTurns` lands
 * on that row instead of on every page that mentions the option. Build time only.
 *
 * A generated table sits between `<!-- fields: <Type> -->` and `<!-- /fields -->`
 * (scripts/docs/generate-options-tables.mjs writes it; blocks/directives/fields.mjs
 * renders it). Markers inside a fence or an HTML comment are text. The columns are read
 * by their header names, as the fields directive reads them: Name (or Field, Option,
 * Property, Parameter, Key), Type, Default and Description. A row whose name is not an
 * identifier, such as `[key: string]`, is skipped. `<Type>` may be qualified
 * (`@omega/core/harness-os-sdk#ToolDefinition`); an entry uses the name after the `#`.
 *
 * An entry has the shape of a search/sections.mjs section, plus `scores` (term to posting
 * score), which search/extended.mjs indexes in place of scoring `fields`:
 *   heading  `Type.field`;
 *   id       the row's own anchor, optionAnchor(type, field), when the rendered page has
 *            an element with that id; otherwise the id of the heading the table sits
 *            under ("" when the table comes before the first heading);
 *   parents  the headings that enclose the table;
 *   lead     "<type> · default <default> · <description>", at most 140 characters.
 *
 * Scores, using the weights of search/index.mjs:
 *   - `Type.field`, the field name and the field name's camelCase parts score as a name
 *     the row defines: identifiers 5 + definitions 3 = 8;
 *   - the bare type name scores as an identifier, 5, WITHOUT its camelCase parts, so a
 *     search for `agent` is not answered by every row of RunAgentOptions;
 *   - the description's words score as body text (1, or 2 at three or more uses).
 */

import { fenceOpener, isFenceCloser } from "../blocks/code.mjs";
import { readTable } from "../blocks/table.mjs";
import { escapeHtml } from "../lib/html.mjs";
import { headingText } from "../lib/slug.mjs";
import { FIELD_WEIGHTS } from "./index.mjs";
import { leadOf, readableText } from "./sections.mjs";
import { expandWord, keepTerm, wordsOf } from "./tokenize.mjs";

const OPEN = /^\s*<!--\s*fields:\s*(\S+)\s*-->\s*$/;
const CLOSE = /^\s*<!--\s*\/fields\s*-->\s*$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const ROLES = [
  ["name", /^(name|field|option|property|parameter|key)s?$/],
  ["type", /^types?$/],
  ["default", /^default( value)?$/],
  ["description", /^description$/]
];
const NO_VALUE = /^(—|-|–)?$/;

/** The unqualified name of a fields region's type: `pkg/path#ToolDefinition` -> ToolDefinition. */
export function shortType(type) {
  return type.slice(type.lastIndexOf("#") + 1);
}

/**
 * The anchor of one fields-table row: `RunAgentOptions.maxTurns`. A heading's id never
 * holds a dot or a capital, so the two cannot collide. blocks/directives/fields.mjs does
 * not write it yet; until it does, an entry points at the table's heading.
 */
export function optionAnchor(type, field) {
  return `${shortType(type)}.${field}`;
}

/** A table cell as plain text: links reduced to their text, code marks and emphasis dropped. */
function cellText(cell) {
  return cell
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`+\s?([^`]*?)\s?`+/g, "$1")
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function roleColumns(header) {
  const columns = {};
  header.forEach((cell, column) => {
    const text = cellText(cell).toLowerCase();
    const role = ROLES.find(([, pattern]) => pattern.test(text));
    if (role && !(role[0] in columns)) columns[role[0]] = column;
  });
  return columns;
}

/** The posting scores of one row: see the module comment. */
export function optionScores(type, field, description) {
  const scores = new Map();
  const bump = (term, weight) => scores.set(term, (scores.get(term) ?? 0) + weight);
  const named = new Set([`${shortType(type)}.${field}`.toLowerCase(), ...expandWord(field)]);
  for (const term of named) if (keepTerm(term)) bump(term, FIELD_WEIGHTS.idents + FIELD_WEIGHTS.defs);
  const typeTerm = shortType(type).toLowerCase();
  if (keepTerm(typeTerm)) bump(typeTerm, FIELD_WEIGHTS.idents);
  const counts = new Map();
  for (const term of wordsOf(description).flatMap(expandWord)) counts.set(term, (counts.get(term) ?? 0) + 1);
  for (const [term, count] of counts) bump(term, FIELD_WEIGHTS.body * (count >= 3 ? 2 : 1));
  return scores;
}

function entryLead(typeText, defaultText, description) {
  const parts = [];
  if (!NO_VALUE.test(typeText)) parts.push(typeText);
  if (!NO_VALUE.test(defaultText)) parts.push(`default ${defaultText}`);
  if (!NO_VALUE.test(description)) parts.push(description);
  return leadOf(parts.join(" · "));
}

/** The entries of every row of `table`, read under the given heading context. */
function rowEntries(table, type, context, page) {
  const columns = roleColumns(table.header);
  if (!("name" in columns)) return [];
  const entries = [];
  for (const row of table.rows) {
    const field = cellText(row[columns.name] ?? "");
    if (!IDENTIFIER.test(field)) continue;
    const typeText = "type" in columns ? cellText(row[columns.type] ?? "") : "";
    const defaultText = "default" in columns ? cellText(row[columns.default] ?? "") : "";
    const description = "description" in columns ? readableText(cellText(row[columns.description] ?? "")) : "";
    const anchor = optionAnchor(type, field);
    const ownRow = typeof page.html === "string" && page.html.includes(`id="${escapeHtml(anchor)}"`);
    entries.push({
      depth: 7,
      heading: anchor,
      id: ownRow ? anchor : context.id,
      parents: context.parents,
      lead: entryLead(typeText, defaultText, NO_VALUE.test(description) ? "" : description),
      fields: null,
      scores: optionScores(type, field, NO_VALUE.test(description) ? "" : description)
    });
  }
  return entries;
}

/**
 * The option entries of a rendered page (`page.markdown`, `page.headings`, and
 * `page.html` when it has been rendered), in page order.
 */
export function optionEntries(page) {
  const lines = page.markdown.replace(/\r\n/g, "\n").split("\n");
  const entries = [];
  const open = [];
  let fence = null;
  let inComment = false;
  let region = null;
  let nextHeading = 0;
  let titleSeen = false;
  const headingId = (text) => {
    for (let at = nextHeading; at < page.headings.length; at += 1) {
      if (page.headings[at].text === text) {
        nextHeading = at + 1;
        return page.headings[at].id;
      }
    }
    return "";
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (fence) {
      if (isFenceCloser(line, fence)) fence = null;
      continue;
    }
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    const opener = fenceOpener(line);
    if (opener) {
      fence = opener;
      continue;
    }
    if (region) {
      if (CLOSE.test(line)) {
        region = null;
        continue;
      }
      const table = readTable(lines, index);
      if (table) {
        const top = open[open.length - 1];
        const context = { id: top ? top.id : "", parents: open.map((entry) => entry.text) };
        entries.push(...rowEntries(table, region, context, page));
        index = table.next - 1;
        continue;
      }
    } else {
      const marker = OPEN.exec(line);
      if (marker) {
        region = marker[1];
        continue;
      }
    }
    if (/^\s*<!--/.test(line) && !line.includes("-->")) {
      inComment = true;
      continue;
    }
    const heading = HEADING.exec(line);
    if (!heading) continue;
    const depth = heading[1].length;
    const text = headingText(heading[2].replace(/\s+#+\s*$/, "").trim());
    const id = headingId(text);
    if (depth === 1 && !titleSeen && open.length === 0) {
      titleSeen = true;
      continue;
    }
    while (open.length > 0 && open[open.length - 1].depth >= depth) open.pop();
    open.push({ depth, text, id });
  }
  return entries;
}
