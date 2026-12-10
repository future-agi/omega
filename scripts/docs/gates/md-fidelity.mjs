/**
 * @module gates/md-fidelity
 *
 * A page's Markdown twin (`<slug>.md`, what "Copy page", llms-full.txt and coding agents read)
 * carries what its HTML shows, and nothing a reader never sees (A4.10, AR-03, AR-18). The gate
 * builds the site (gates/_site.mjs) and compares each built page with its twin:
 *
 *   twin-missing           the page has no `<slug>.md` twin
 *   twin-heading-missing   an HTML heading has no heading with the same anchor in the twin
 *   twin-section-empty     an HTML section holds content (text, code, a table, a figure or a
 *                          sub-heading) and the twin's section under that heading holds none
 *   twin-comment-leak      `<!--` in the twin, outside fences and inline code
 *   twin-jsx-leak          a JSX-like tag (`<Tabs>`, `</Callout>`) or `{/*` in the same places
 *   twin-placeholder-leak  a `__NAME__` build placeholder in the same places
 *   include-unresolved     an `<!-- include: path#Lx-Ly -->` whose lines cannot be read, so the
 *                          twin keeps the page's own copy instead of the file's lines
 *   tab-unlabelled         a tab panel whose label is not in the twin as a line of its own
 *                          (a heading, or a bold line, optionally ending in a colon): on the
 *                          site each panel is labelled, so the twin must say which panel is which
 *   field-row-missing      a fields-table row whose name is not a table row in the twin
 *   matrix-cell-missing    a matrix mark (yes/no/partial) the twin's row does not spell out
 *   diagram-missing        a drawn diagram with no ```mermaid source or no alt text in the twin
 *   row-missing            on a reference page (type=reference, or generated), an HTML table
 *                          row whose first cell is not a table row in the twin
 *
 * Every finding is a warning (A4 rule E13.8): a development run passes, `--release` fails.
 * Keys are the heading anchor, the leaked token, the include path, the label, the row name.
 * Findings about the twin are reported on the page's source at the matching heading or token
 * when the source has it, else at line 1.
 */

import { HEADING, comparable, compareSections, diagramTitles, fieldRows, htmlSections, matrixRows, mermaidCount, shownText, tabLabels, tableFirstCells, twinLabelLines, twinLeaks, twinSections, twinTableRows, unquote } from "./_fidelity.mjs";
import { headingText, createSlugger } from "../../../docs/public-docs/site/lib/slug.mjs";
import { pagesInScope, siteOrReport } from "./_site.mjs";

const NAME = "md-fidelity";
const warn = (key) => ({ key, severity: "warning" });

/** Source line of each heading anchor (0-based), with the site's slugger. */
function sourceHeadingLines(source) {
  const slug = createSlugger();
  const lines = new Map();
  if (!source) return lines;
  source.lines.forEach((line, index) => {
    if (source.scan.inFence[index] || source.scan.inComment[index]) return;
    const match = HEADING.exec(unquote(line));
    if (match) lines.set(slug(headingText(match[2].replace(/\s+#+\s*$/, "").trim())), index);
  });
  return lines;
}

/** The first source line (0-based) containing `token` outside fences, else 0. */
function lineOf(source, token) {
  if (!source) return 0;
  const at = source.lines.findIndex((line, index) => !source.scan.inFence[index] && line.includes(token));
  return Math.max(0, at);
}

/** Include markers whose lines the twin could not read (the twin's own rule, emit/_twin.mjs). */
function unresolvedIncludes(context, source) {
  if (!source) return [];
  const out = [];
  for (const marker of source.scan.markers) {
    if (marker.kind !== "include" || marker.malformed || !marker.fence) continue;
    const text = context.readText(marker.path.replace(/^\.\//, ""));
    const count = text === null ? 0 : text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").length;
    const fits = text !== null && (marker.start === null || (marker.start >= 1 && marker.end >= marker.start && marker.end <= count));
    if (!fits) out.push(marker);
  }
  return out;
}

const rowNames = (rows) => new Set(rows.map((cells) => comparable(cells[0] ?? "")).filter(Boolean));

/** Every md-fidelity finding for one built page (`{ slug, sourcePath, article, twin }`). */
export function checkPage(context, page, report) {
  const file = page.sourcePath;
  const source = context.pageByFile?.get(file) ?? null;
  if (page.twin === null) {
    report(file, 0, "twin-missing", `${page.slug} has no Markdown twin (${page.slug}.md): coding agents and "Copy page" read nothing for it`, warn("twin"));
    return;
  }
  const headingLine = sourceHeadingLines(source);
  for (const problem of compareSections(htmlSections(page.article), twinSections(page.twin))) {
    const message =
      problem.code === "twin-heading-missing"
        ? `the HTML heading "${problem.text}" (#${problem.id}) is not in the Markdown twin`
        : `the section "${problem.text}" (#${problem.id}) has content on the page but none in the Markdown twin`;
    report(file, headingLine.get(problem.id) ?? 0, problem.code, message, warn(problem.id));
  }
  for (const leak of twinLeaks(page.twin)) {
    report(file, lineOf(source, leak.token), leak.code, `the Markdown twin carries ${leak.what}, \`${leak.token}\`, which no reader of the page sees`, warn(leak.token));
  }
  for (const marker of unresolvedIncludes(context, source)) {
    const range = marker.start === null ? "" : `#L${marker.start}-L${marker.end}`;
    report(file, marker.line, "include-unresolved", `\`${marker.path}${range}\` cannot be read, so the twin shows the page's copy of the code, not the file's`, warn(marker.path));
  }
  const labels = twinLabelLines(page.twin);
  for (const label of tabLabels(page.article)) {
    if (!labels.has(label)) report(file, lineOf(source, `tab: ${label}`), "tab-unlabelled", `the tab "${label}" is not labelled in the Markdown twin (a heading or a bold line naming it)`, warn(label));
  }
  const twinRows = twinTableRows(page.twin);
  const names = rowNames(twinRows);
  for (const name of fieldRows(page.article)) {
    if (!names.has(comparable(name))) report(file, lineOf(source, name), "field-row-missing", `the fields-table row \`${name}\` is not a table row in the Markdown twin`, warn(name));
  }
  for (const row of matrixRows(page.article)) {
    // A label can head a row in more than one table (a catalogue and a feature matrix): any of them may carry the word.
    const candidates = twinRows.filter((cells) => comparable(cells[0]) === comparable(row.label));
    for (const mark of row.marks) {
      if (candidates.some((cells) => new RegExp(`^${mark.word}\\b`, "i").test(cells[mark.column] ?? ""))) continue;
      report(file, lineOf(source, row.label), "matrix-cell-missing", `the matrix row "${row.label}" shows "${mark.word}" in column ${mark.column + 1}; the Markdown twin does not say it`, warn(`${row.label}:${mark.column + 1}`));
    }
  }
  const titles = diagramTitles(page.article);
  if (titles.length > 0) {
    const fences = mermaidCount(page.twin);
    titles.forEach((title, position) => {
      if (position < fences && page.twin.includes(title)) return;
      report(file, lineOf(source, title), "diagram-missing", `the diagram "${title}" is not in the Markdown twin as mermaid source with its alt text`, warn(title));
    });
  }
  const reference = source?.meta?.values.type === "reference" || source?.generated;
  if (reference) {
    const inTwin = rowNames(twinRows);
    for (const cell of tableFirstCells(page.article)) {
      const text = shownText(cell);
      if (text && !inTwin.has(comparable(text))) report(file, lineOf(source, text), "row-missing", `the reference row "${text}" is on the page but not in the Markdown twin`, warn(text));
    }
  }
}

export const gate = {
  name: NAME,
  description: "every page's Markdown twin carries its headings, sections, tabs, table rows and diagrams, and leaks no directive or JSX syntax",
  async check(context, report) {
    const site = await siteOrReport(context, report, NAME);
    if (!site) return;
    for (const page of pagesInScope(context, site)) checkPage(context, page, report);
  }
};

