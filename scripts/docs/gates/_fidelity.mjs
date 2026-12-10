/**
 * @module gates/_fidelity
 *
 * What a page's HTML shows and what its Markdown twin says, as plain data, so md-fidelity can
 * compare them (A4.10, AR-03). Pure functions over strings; a helper, not a gate.
 *
 *   htmlSections(article)   the headings of the rendered article with whether each section holds
 *                           anything (text, code, a table, a figure, or a child heading)
 *   twinSections(twin)      the same for the twin, with ids from the site's own slugger
 *   compareSections(a, b)   every HTML heading the twin lacks, and every one whose content the
 *                           twin dropped (a section empty in both is not a fidelity problem)
 *   twinLeaks(twin)         syntax that must not reach an agent: `<!--`, JSX-like tags,
 *                           `{/*`, `__PLACEHOLDER__` tokens (outside fences and inline code)
 *   tabLabels, fieldRows, matrixRows, diagramTitles, tableFirstCells   what the HTML shows
 *   twinTableRows, twinLabelLines, mermaidCount                         what the twin holds
 */

import { createSlugger, headingText } from "../../../docs/public-docs/site/lib/slug.mjs";
import { htmlText } from "./_site.mjs";

const FENCE = /^(\s*)(`{3,}|~{3,})(.*)$/;

/** Twin lines with a flag for "inside a fenced block" (fence lines included), and each opener's info string. */
export function fencedLines(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const fenced = new Uint8Array(lines.length);
  const openers = [];
  let open = null;
  lines.forEach((line, index) => {
    if (open) {
      fenced[index] = 1;
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1][0] === open[0] && close[1].length >= open.length) open = null;
      return;
    }
    const fence = FENCE.exec(line);
    if (fence && !(fence[2][0] === "`" && fence[3].includes("`"))) {
      open = fence[2];
      fenced[index] = 1;
      openers.push({ line: index, info: fence[3].trim() });
    }
  });
  return { lines, fenced, openers };
}

const HAS_CONTENT = /<(?:img|svg|pre|table|figure|hr|iframe|video)\b/i;

/** `[{ depth, id, text, content }]`: `content` is true when the section holds anything. */
export function htmlSections(article) {
  const found = [...article.matchAll(/<h([1-6]) id="([^"]*)"[^>]*>([\s\S]*?)<\/h\1>/g)];
  return found.map((match, index) => {
    const depth = Number(match[1]);
    const next = found[index + 1];
    const own = article.slice(match.index + match[0].length, next ? next.index : article.length);
    const child = next !== undefined && Number(next[1]) > depth;
    return { depth, id: match[2], text: htmlText(match[3].replace(/<a class="anchor"[\s\S]*?<\/a>/, "")), content: child || htmlText(own) !== "" || HAS_CONTENT.test(own) };
  });
}

/** An ATX heading, after any blockquote markers (`> ## Title` is a heading inside a quote). */
export const HEADING = /^ {0,3}(#{1,6})\s+(.*)$/;

/** A line with its blockquote markers removed. */
export function unquote(line) {
  return line.replace(/^\s{0,3}(?:>\s?)+/, "");
}

/** The twin's ATX headings outside fences: `[{ depth, id, text, line, content }]`. */
export function twinSections(twin) {
  const { lines, fenced } = fencedLines(twin);
  const slug = createSlugger();
  const heads = [];
  lines.forEach((line, index) => {
    if (fenced[index]) return;
    const match = HEADING.exec(unquote(line));
    if (!match) return;
    const text = headingText(match[2].replace(/\s+#+\s*$/, "").trim());
    heads.push({ depth: match[1].length, id: slug(text), text, line: index });
  });
  return heads.map((head, index) => {
    const next = heads[index + 1];
    const end = next ? next.line : lines.length;
    const child = next !== undefined && next.depth > head.depth;
    const body = lines.slice(head.line + 1, end).some((line) => unquote(line).trim() !== "");
    return { ...head, content: child || body };
  });
}

/** `[{ code, id, text }]` for headings missing from the twin or emptied in it. */
export function compareSections(html, twin) {
  const byId = new Map(twin.map((section) => [section.id, section]));
  const problems = [];
  for (const section of html) {
    const match = byId.get(section.id);
    if (!match) problems.push({ code: "twin-heading-missing", id: section.id, text: section.text });
    else if (section.content && !match.content) problems.push({ code: "twin-section-empty", id: section.id, text: section.text });
  }
  return problems;
}

const CODE_SPAN = /(`+)(.+?)\1(?!`)/g;
const LEAKS = [
  { code: "twin-comment-leak", pattern: /<!--/g, what: "an HTML comment" },
  { code: "twin-jsx-leak", pattern: /<\/?[A-Z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*(?=[\s/>])[^<>]*>/g, what: "a JSX-like tag" },
  { code: "twin-jsx-leak", pattern: /\{\/\*/g, what: "a JSX comment" },
  { code: "twin-placeholder-leak", pattern: /(?<![\w])__[A-Z][A-Z0-9_]*__(?![\w])/g, what: "a build placeholder" }
];

/** Leaked syntax in the twin, outside fences and inline code: `[{ code, token, what, line }]`. */
export function twinLeaks(twin) {
  const { lines, fenced } = fencedLines(twin);
  const out = [];
  lines.forEach((line, index) => {
    if (fenced[index]) return;
    const prose = line.replace(CODE_SPAN, (span) => " ".repeat(span.length));
    for (const leak of LEAKS) {
      for (const match of prose.matchAll(leak.pattern)) out.push({ code: leak.code, token: match[0], what: leak.what, line: index });
    }
  });
  return out;
}

/** Tab labels the HTML shows (blocks/directives/tabs.mjs writes each as `<p class="tab-label">`). */
export function tabLabels(article) {
  return [...article.matchAll(/<p class="tab-label">([\s\S]*?)<\/p>/g)].map((match) => htmlText(match[1]));
}

/** Body rows of every `<table>` whose class matches `tableClass` (any table when omitted): cell texts. */
export function htmlTableRows(article, tableClass = null) {
  const rows = [];
  for (const table of article.matchAll(/<table\b([^>]*)>([\s\S]*?)<\/table>/g)) {
    if (tableClass && !new RegExp(`class="[^"]*\\b${tableClass}\\b`).test(table[1])) continue;
    const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(table[2]);
    if (!body) continue;
    for (const row of body[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
      rows.push([...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((cell) => cell[1]));
    }
  }
  return rows;
}

/** A table cell's reader text, without the badges and pills the renderer adds (Required, Hosted). */
export function cellText(html) {
  return htmlText((html ?? "").replace(/<span class="(?:badge|pill)[^"]*">[\s\S]*?<\/span>/g, ""));
}

/** Names in the first column of every fields table (blocks/directives/fields.mjs). */
export function fieldRows(article) {
  return htmlTableRows(article, "fields-table").map((cells) => cellText(cells[0]));
}

/** Matrix rows (blocks/directives/table.mjs): `{ label, marks: [{ column, word }] }`. */
export function matrixRows(article) {
  return htmlTableRows(article)
    .filter((cells) => cells.some((cell) => /class="mx mx-/.test(cell)))
    .map((cells) => ({
      label: htmlText(cells[0] ?? ""),
      marks: cells.flatMap((cell, column) => {
        const mark = /class="mx mx-(yes|no|partial)"/.exec(cell);
        return mark ? [{ column, word: mark[1] }] : [];
      })
    }));
}

/** The accessible names of the drawn diagrams (diagram/_common.mjs: a figure with role=img). */
export function diagramTitles(article) {
  return [...article.matchAll(/<figure class="diagram">[\s\S]*?aria-label="([^"]*)"/g)].map((match) => htmlText(match[1]));
}

/** The first-cell text of every table body row in the HTML. */
export function tableFirstCells(article) {
  return htmlTableRows(article).map((cells) => cellText(cells[0]));
}

/**
 * Text read from the built page (already free of markup) in the form `markdownText` gives the twin:
 * emphasis marks at word edges and runs of spaces normalised the same way.
 */
export function shownText(text) {
  return (text ?? "")
    .replace(/(^|\s)[*_]{1,2}|[*_]{1,2}(?=\s|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Inline Markdown reduced to the text a reader sees (for comparing table cells and labels). HTML tags
 * are dropped outside code spans only: `<id>` in `--actor-user-id <id>` is text the page shows.
 */
export function markdownText(text) {
  // Each character of a link text is matched one way only: a backtick opens a code span, or stands alone when no
  // backtick follows. Overlapping branches here backtracked exponentially on prose that lists `[` among code spans.
  const links = text.replace(/\\\|/g, "|").replace(/!?\[((?:[^\[\]`]|`[^`]*`|`(?![^`]*`))*)\]\([^)]*\)/g, "$1");
  const untagged = links
    .split(/(`[^`]+`)/)
    .map((part, position) => (position % 2 === 1 ? part : part.replace(/<[^>]+>/g, " ")))
    .join("");
  return headingText(untagged)
    .replace(/(^|\s)[*_]{1,2}|[*_]{1,2}(?=\s|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Text in the form both sides of a comparison can meet: no space before closing punctuation, after
 * an opening bracket or around a slash. The page side is read from HTML, where each tag becomes a space, so
 * `<code>--help</code>, <code>help</code>` reads "--help , help" while the twin reads "--help, help".
 */
export function comparable(text) {
  return (text ?? "").replace(/\s+([,.;:!?)\]}])/g, "$1").replace(/([(\[{])\s+/g, "$1").replace(/\s*\/\s*/g, "/");
}

/** Table rows in the twin, outside fences: each row's cells as reader text. */
export function twinTableRows(twin) {
  const { lines, fenced } = fencedLines(twin);
  const rows = [];
  lines.forEach((line, index) => {
    if (fenced[index] || !/^\s*\|/.test(line) || /^\s*\|[\s|:-]+\|?\s*$/.test(line)) return;
    const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((cell) => markdownText(cell));
    rows.push(cells);
  });
  return rows;
}

/** Twin lines outside fences as bare labels: heading marks, emphasis and a trailing colon removed. */
export function twinLabelLines(twin) {
  const { lines, fenced } = fencedLines(twin);
  return new Set(
    lines
      .filter((_line, index) => !fenced[index])
      .map((line) =>
        markdownText(line.replace(/^ {0,3}#{1,6}\s+/, "").replace(/^\s*(?:\*\*|__)(.*?)(?:\*\*|__)\s*:?\s*$/, "$1"))
          .replace(/:$/, "")
          .trim()
      )
      .filter(Boolean)
  );
}

/** How many ```mermaid fences the twin holds. */
export function mermaidCount(twin) {
  return fencedLines(twin).openers.filter((opener) => /^mermaid\b/i.test(opener.info)).length;
}
