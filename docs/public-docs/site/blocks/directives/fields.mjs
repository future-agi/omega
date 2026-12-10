/**
 * @module blocks/directives/fields
 *
 * Option tables (spec 4.1 and owner amendment A1). Two forms:
 *
 *   <!-- fields -->                     the table directly below
 *   | Name | Type | Default | Description | Requires |
 *   …
 *
 *   <!-- fields: DefineAgentOptions --> everything up to the closer; the generator
 *   …                                   (scripts/docs/generate-options-tables.mjs, G3)
 *   <!-- /fields -->                    writes the table between the markers
 *
 * On GitHub either form is a plain table. On the site each table between the markers
 * (or the one table below the bare marker) is read by its header names, whatever their
 * order or number:
 *
 *   Name (also Field, Option, Property, Parameter, Flag, Key, Variable): a code chip,
 *     plus a "Required" badge when the row is required;
 *   Type: a code chip (a link in it, to a nested type's table, is kept and checked);
 *   Required: yes / true / required / y / ✓ mark the row required. The column itself
 *     is not drawn, because the badge carries it;
 *   Default: as written. With no Required column, a Default of `required` marks the row;
 *   Description: inline Markdown;
 *   Requires: `Hosted` (any case) becomes the pill, with the cell's own words;
 *   any other column: inline Markdown.
 *
 * The named form wraps its output in `<div class="fields-group" data-type="<Type>">`.
 * A named block with nothing between its markers renders nothing: the generator has not
 * filled it yet. Other Markdown between the markers (a heading, the generator's comment)
 * renders as usual.
 *
 * Fails the build: a bare `<!-- fields -->` with no table directly below it.
 */

import { escapeHtml } from "../../lib/html.mjs";
import { eePill } from "../_badges.mjs";
import { fenceOpener, isFenceCloser } from "../code.mjs";
import { checkAttributes, directiveError, parseDirective, scan } from "../_directive.mjs";
import { readTable, tableHtml } from "../table.mjs";

const ROLES = [
  ["name", /^(name|field|option|property|parameter|flag|key|variable)s?$/],
  ["type", /^types?$/],
  ["required", /^required\??$/],
  ["default", /^default( value)?$/],
  ["description", /^description$/],
  ["requires", /^requires$/]
];
const YES = /^(yes|true|required|y|✓|✔)$/i;

/** A cell's text without Markdown emphasis or code marks, for comparing. */
const plain = (text) => text.replace(/[`*_]/g, "").trim();

function roleOf(header) {
  const text = plain(header).toLowerCase();
  return ROLES.find(([, pattern]) => pattern.test(text))?.[0] ?? "other";
}

/** Inline Markdown shown as a code chip, unless it already holds code or a link. */
function chip(text, inline) {
  const html = inline(text);
  if (plain(text) === "" || /<code|<a /.test(html)) return html;
  return `<code>${html}</code>`;
}

/** A table read as a fields table. */
export function fieldsTableHtml(table, inline) {
  const roles = table.header.map(roleOf);
  const requiredColumn = roles.indexOf("required");
  const defaultColumn = roles.indexOf("default");
  const required = table.rows.map((row) =>
    requiredColumn >= 0 ? YES.test(plain(row[requiredColumn] ?? "")) : defaultColumn >= 0 && /^required$/i.test(plain(row[defaultColumn] ?? ""))
  );
  const keep = (_value, column) => column !== requiredColumn;
  const kept = roles.filter(keep);
  const view = { header: table.header.filter(keep), rows: table.rows.map((row) => row.filter(keep)) };

  const cell = (text, column, row) => {
    const role = kept[column];
    if (role === "name") return `${chip(text, inline)}${required[row] ? ' <span class="badge badge-required">Required</span>' : ""}`;
    if (role === "type") return chip(text, inline);
    if (role === "requires" && /^hosted$/i.test(plain(text))) return eePill(plain(text));
    return inline(text);
  };
  const columnClass = (column) => (kept[column] === "other" ? "" : `f-${kept[column]}`);
  return tableHtml(view, inline, { cell, columnClass, tableClass: "fields-table", wrapperClass: "table-scroll fields" });
}

/** Lines that hold tables and other Markdown: each table as a fields table, the rest as usual. */
function renderRegion(lines, ctx) {
  const parts = [];
  let run = [];
  const flush = () => {
    const html = run.length > 0 ? ctx.renderBlocks(run) : "";
    if (html) parts.push(html);
    run = [];
  };
  for (let at = 0; at < lines.length; at += 1) {
    const fence = fenceOpener(lines[at]);
    if (fence) {
      run.push(lines[at]);
      while (at + 1 < lines.length) {
        at += 1;
        run.push(lines[at]);
        if (isFenceCloser(lines[at], fence)) break;
      }
      continue;
    }
    const table = readTable(lines, at);
    if (!table) {
      run.push(lines[at]);
      continue;
    }
    flush();
    parts.push(fieldsTableHtml(table, ctx.inline));
    at = table.next - 1;
  }
  flush();
  return parts.join("\n");
}

/** The `<!-- /fields -->` that closes the opener at `from`, or -1 when the next fields marker is another opener (or there is none). */
function closerOf(lines, from) {
  let found = -1;
  scan(lines, from + 1, lines.length, (at, line) => {
    const directive = parseDirective(line);
    if (!directive || directive.name !== "fields") return false;
    if (directive.closing) found = at;
    return true;
  });
  return found;
}

export const directive = {
  names: ["fields"],
  read(ctx, parsed) {
    const { lines, index } = ctx;
    if (!parsed.colon) checkAttributes(ctx, parsed, []);
    const type = parsed.colon ? parsed.text : "";
    const wrap = (html) => (type && html ? `<div class="fields-group" data-type="${escapeHtml(type)}">${html}</div>` : html || null);

    const close = closerOf(lines, index);
    if (close >= 0) return { html: wrap(renderRegion(lines.slice(index + 1, close), ctx)), next: close + 1 };

    let at = index + 1;
    while (at < lines.length && lines[at].trim() === "") at += 1;
    const table = at < lines.length ? readTable(lines, at) : null;
    if (!table) {
      throw directiveError(ctx, `<!-- fields${type ? `: ${type}` : ""} --> needs a table directly below it, or a <!-- /fields --> closer`);
    }
    return { html: wrap(fieldsTableHtml(table, ctx.inline)), next: table.next };
  }
};
