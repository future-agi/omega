#!/usr/bin/env node
/**
 * @module gates/options-coverage
 *
 * Every public option type is documented field by field (docs v2, Owner amendment A1 §4).
 *
 * The list is scripts/docs/options-types.json, computed by scripts/docs/generate-options-tables.mjs,
 * which also writes the tables into `<!-- fields: TypeName -->` … `<!-- /fields -->` regions. That
 * generator's `--check` owns staleness (a table or the list out of date, a type used by a seed symbol
 * missing from the list). This gate reads only the list and the pages, so it needs no TypeScript:
 *
 *   options-no-table           a listed type has no fields region on any page (full runs only;
 *                              reported at its entry in options-types.json)
 *   options-field-unexplained  a field of a type with a region on a page is not named on that page
 *                              outside the fields regions, fenced blocks and HTML comments (A1 §2:
 *                              every option is explained in prose under its table)
 *   options-tsdoc-gap          a table row shows no description ("—"), reported at the field's
 *                              declaration: the fix is the TSDoc (the R-packets), not the page
 *   options-unlisted           a region names a type the list does not hold. A full generator run
 *                              lists every type a region names that public API reaches, so after one
 *                              this means no public API reaches the type (or the list is stale)
 *   options-region             a malformed region: nested, unclosed, or a stray `<!-- /fields -->`
 *
 * Severity (spec CR5.7): options-no-table and options-tsdoc-gap are warnings until the R-packets
 * have written the TSDoc, and `--release` makes them fail. A page's own obligations (prose for every
 * field, well-formed regions, listed types) fail at once, except on `status=stub` pages.
 *
 * Runs as a gate of scripts/check-public-docs.mjs (gates/_runner.mjs discovers it), or alone:
 *   node scripts/docs/gates/options-coverage.mjs [--release] [--json] [--paths a.md,b.md]
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT } from "../lib.mjs";
import { NO_VALUE, TYPES_FILE, byCodeUnit, findRegions, sitePages } from "../generate-options-tables.mjs";

const NAME = "options-coverage";

const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const fieldName = (field) => (typeof field === "string" ? field : field.name);

/** The list, with a lookup by region ref and the 0-based line of each type's entry. */
export function readList(root) {
  const file = path.join(root, TYPES_FILE);
  if (!existsSync(file)) return { missing: true };
  const text = readFileSync(file, "utf8");
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { error: `${TYPES_FILE} is not JSON (${error.message})` };
  }
  const types = Array.isArray(data.types) ? data.types : [];
  const lines = text.split("\n");
  const lineOf = (id) => Math.max(0, lines.findIndex((line) => line.includes(`"id": ${JSON.stringify(id)}`)));
  const lookup = (ref) => {
    const hash = ref.lastIndexOf("#");
    if (hash > 0) return types.find((type) => type.id === ref || (type.module === ref.slice(0, hash) && type.name === ref.slice(hash + 1)));
    return types.find((type) => type.id === ref);
  };
  return { types, lineOf, lookup };
}

/** Rows of a generated table inside a region: `{ name, description, index }` (0-based line). */
export function tableRows(lines, region) {
  const rows = [];
  for (let index = region.start + 1; index < region.end; index += 1) {
    const line = lines[index].trim();
    if (!line.startsWith("|") || /^\|[\s|:-]+\|$/.test(line)) continue;
    const cells = line.replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim());
    const name = cells[0].replace(/^`+\s?|\s?`+$/g, "");
    if (name === "Name" && cells.at(-1) === "Description") continue;
    rows.push({ name, description: cells.at(-1), index });
  }
  return rows;
}

/** The page's text a reader sees as prose: outside regions, fences and HTML comments. */
export function proseOutside(lines, kinds, regions) {
  const inRegion = (index) => regions.some((region) => index >= region.start && index <= region.end);
  return lines
    .filter((line, index) => kinds[index] === "text" && !inRegion(index))
    .map((line) => line.replace(/<!--.*?-->/g, " ").replace(/<!--.*$/, " "))
    .join("\n");
}

/**
 * Whether the prose names a field. A member keyed by a unique symbol is listed as `[SYMBOL]` (the
 * way its declaration writes it); prose names the symbol, so `SYMBOL` counts.
 */
export function mentions(prose, name) {
  const spoken = /^\[([\w$.]+)\]$/.exec(name)?.[1] ?? name;
  return new RegExp(`(?<![\\w$])${escapeRe(spoken)}(?![\\w$])`).test(prose);
}

/** 1-based line of `field` inside the declaration of `typeName` in `file`, else of the declaration. */
export function declarationLine(root, file, typeName, field) {
  const absolute = path.join(root, file);
  if (!existsSync(absolute)) return 1;
  const lines = readFileSync(absolute, "utf8").split("\n");
  const start = lines.findIndex((line) => new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:interface|type)\\s+${escapeRe(typeName)}\\b`).test(line));
  if (start < 0) return 1;
  const property = new RegExp(`^\\s*(?:readonly\\s+)?["']?${escapeRe(field)}["']?\\??\\s*[:(<]`);
  for (let index = start; index < lines.length; index += 1) {
    if (index > start && /^(?:export\s+)?(?:declare\s+)?(?:interface|type|class|function|const|let|enum)\s/.test(lines[index])) break;
    if (property.test(lines[index])) return index + 1;
  }
  return start + 1;
}

function isStub(text) {
  return /^<!--\s*page:[^>]*\bstatus=stub\b/m.test(text.split("\n").slice(0, 3).join("\n"));
}

async function check(context, report) {
  const list = readList(context.root);
  if (list.missing) {
    // A tree with no list has no option-types contract (a fixture tree). In this repository the list
    // cannot go missing unnoticed: the generator's --check (docs:generated-check) fails without it.
    context.note?.(`${TYPES_FILE} does not exist: options-coverage skipped`);
    return;
  }
  if (list.error) {
    report(TYPES_FILE, 0, "options-list-unreadable", list.error, { key: "options-types.json" });
    return;
  }
  const warn = { severity: "warning" };
  const covered = new Set();
  const gaps = new Map();
  const checked = new Set(context.pages.map((page) => page.file));
  for (const page of context.allPages ?? context.pages) {
    if (!page.text.includes("fields")) continue;
    const { lines, kinds, regions, problems } = findRegions(page.text);
    const own = checked.has(page.file);
    const pageSeverity = (page.stub ?? isStub(page.text)) ? warn : {};
    if (own) for (const problem of problems) report(page.file, problem.line - 1, "options-region", problem.message, { key: problem.message, ...pageSeverity });
    const prose = proseOutside(lines, kinds, regions);
    for (const region of regions) {
      const type = list.lookup(region.ref);
      if (!type) {
        if (own) report(page.file, region.start, "options-unlisted", `<!-- fields: ${region.ref} --> names a type ${TYPES_FILE} does not list. Run node scripts/docs/generate-options-tables.mjs without --paths: it lists every type a fields region names that public API reaches. If the type is still unlisted, no documented API reaches it; add a seed to \`seeds.types\` (with a \`why\`) only if that is wrong`, { key: region.ref, ...pageSeverity });
        continue;
      }
      covered.add(type.id);
      if (!own) continue;
      const rows = tableRows(lines, region);
      for (const field of type.fields ?? []) {
        const name = fieldName(field);
        if (mentions(prose, name)) continue;
        const row = rows.find((candidate) => candidate.name === name);
        report(page.file, row?.index ?? region.start, "options-field-unexplained", `\`${type.name}.${name}\` is in the fields table but not explained on this page: say what it does, its default, when to change it and how it fails, in the prose under the table`, { key: `${type.id}.${name}`, ...pageSeverity });
      }
      for (const row of rows) {
        if (row.description !== "" && row.description !== NO_VALUE) continue;
        const field = (type.fields ?? []).find((candidate) => fieldName(candidate) === row.name);
        const owner = typeof field === "object" ? { file: field.in, type: field.from } : { file: type.declaredIn, type: type.name };
        const key = `${owner.file}#${owner.type}.${row.name}`;
        if (!gaps.has(key)) gaps.set(key, { ...owner, field: row.name, line: declarationLine(context.root, owner.file, owner.type, row.name), pages: [] });
        gaps.get(key).pages.push(`${page.file}:${row.index + 1}`);
      }
    }
  }
  for (const gap of gaps.values()) {
    report(gap.file, gap.line - 1, "options-tsdoc-gap", `\`${gap.type}.${gap.field}\` has no TSDoc summary, so its row shows "${NO_VALUE}" on ${gap.pages.join(", ")}; write the summary here`, { key: `${gap.type}.${gap.field}`, ...warn });
  }
  if (!context.full) return;
  for (const type of list.types) {
    if (covered.has(type.id)) continue;
    report(TYPES_FILE, list.lineOf(type.id), "options-no-table", `${type.id} (${type.module ?? type.declaredIn}, ${(type.fields ?? []).length} fields) has no <!-- fields: ${type.id} --> region on any page`, { key: type.id, ...warn });
  }
}

export const gate = {
  name: NAME,
  description: "every listed public option type has a generated fields table, each field is explained in prose, and every row has a TSDoc summary",
  check
};

// ── Standalone run (the check-public-docs runner is the usual way in) ─────────────────────────────

/** Run the gate with a minimal context of its own. Returns the violations, sorted. */
export async function runOptionsCoverage({ root = REPO_ROOT, paths, includes, release = false } = {}) {
  const files = await sitePages(root, { includes });
  const allPages = files.map((file) => ({ file, text: readFileSync(path.join(root, file), "utf8") }));
  const selected = paths ? new Set(paths) : null;
  const pages = selected ? allPages.filter((page) => selected.has(page.file)) : allPages;
  const violations = [];
  const report = (file, index, code, message, detail = {}) =>
    violations.push({ file, line: index + 1, check: NAME, code, message, severity: detail.severity === "warning" && !release ? "warning" : "error", key: detail.key });
  await check({ root, release, full: !selected, pages, allPages }, report);
  const inScope = (violation) => !selected || selected.has(violation.file) || !violation.file.endsWith(".md");
  return violations.filter(inScope).sort((left, right) => byCodeUnit(left.file, right.file) || left.line - right.line || byCodeUnit(left.code, right.code));
}

async function main(argv) {
  const at = argv.indexOf("--paths");
  const paths = at >= 0 ? (argv[at + 1] ?? "").split(",").filter(Boolean) : undefined;
  const violations = await runOptionsCoverage({ paths, release: argv.includes("--release") });
  if (argv.includes("--json")) process.stdout.write(`${JSON.stringify(violations, null, 2)}\n`);
  else for (const violation of violations) process.stdout.write(`${violation.file}:${violation.line}: ${violation.severity} ${violation.code}: ${violation.message}\n`);
  const counts = {};
  for (const violation of violations) counts[`${violation.severity} ${violation.code}`] = (counts[`${violation.severity} ${violation.code}`] ?? 0) + 1;
  process.stderr.write(`${NAME}: ${Object.entries(counts).map(([code, count]) => `${count} ${code}`).join(", ") || "no violations"}\n`);
  if (violations.some((violation) => violation.severity === "error")) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${NAME}: ${error.stack ?? error}\n`);
    process.exitCode = 2;
  });
}
