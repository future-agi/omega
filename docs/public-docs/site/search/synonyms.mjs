/**
 * @module search/synonyms
 *
 * Search synonyms (docs v2 A4.11, SE-06): the other names a reader searches for, each
 * pointing at the section that answers it. They are read from two kinds of page and
 * nowhere else, so nobody maintains a list by hand:
 *
 *   The glossary (`reference/glossary`). Under each term's heading, one line
 *     `Also called: checkpointer, checkpoint store`. The label may be bold
 *     (`**Also called:**`) and the line may be a list item. Names are split at commas,
 *     semicolons, " / " and " or ", and may be in backticks. "none" and "—" are ignored.
 *     Target: that heading.
 *   Migration pages (line-2 `type=migration`, or any page under `get-started/migrate/`).
 *     The first table under the `## Concept map` heading, whose columns are the other
 *     framework's concept, the Omega equivalent and the page (spec 3.9). Column 1 is the
 *     synonym. The target is the first link in the column headed Page (or Read, See,
 *     Guide, Docs), else in the third column; the link's #anchor, when it has one, picks
 *     the section. A row whose link is not to a built page is skipped.
 *
 * synonymsFrom(pages) is pure: `pages` are { slug, sourcePath, markdown }, the list the
 * site builds. search/extended.mjs indexes its result at build time, and
 * scripts/docs/generators/search-synonyms.mjs writes the same list to
 * scripts/docs/search-synonyms.json for gates and tools (the orphans gate checks each
 * target). Anchors are GitHub heading ids (lib/slug.mjs), as the renderer writes them.
 *
 * In the index, a synonym's words (whole words, as a query reads them: synonymTerms)
 * raise their posting on the target section to SYNONYM_SCORE, unless the section already
 * scores the word higher. Identifiers score 5 (search/index.mjs), so an exact identifier
 * match always ranks above a synonym match.
 */

import path from "node:path";
import { fenceOpener, isFenceCloser } from "../blocks/code.mjs";
import { parsePageMeta } from "../blocks/directives/page.mjs";
import { readTable } from "../blocks/table.mjs";
import { createSlugger, headingText } from "../lib/slug.mjs";
import { queryTerms } from "./tokenize.mjs";

/** The posting score a synonym gives the target section's copy of each of its words. */
export const SYNONYM_SCORE = 4;

/** The glossary page, by slug. */
export const GLOSSARY_SLUG = "reference/glossary";

const MIGRATION_DIR = /^get-started\/migrate\//;
const ALSO_CALLED = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?also called(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.*)$/i;
const PAGE_COLUMN = /^(page|read|see|guide|docs?)$/i;
const NOTHING = /^(none|n\/a|—|–|-)$/i;
const LINK = /\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/;

/** The words of a synonym that the index raises on its target: the terms a query of it would search. */
export function synonymTerms(phrase) {
  return queryTerms(phrase);
}

/** Inline Markdown as the plain words a reader sees. */
function plain(text) {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`+\s?([^`]*?)\s?`+/g, "$1")
    .replace(/\*\*|__|\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The lines of a page outside fences and HTML comments, with blockquote markers read
 * through, each heading carrying the id the renderer gives it.
 */
function readLines(markdown) {
  const slug = createSlugger();
  const out = [];
  let fence = null;
  let inComment = false;
  markdown
    .replace(/\r\n/g, "\n")
    .split("\n")
    .forEach((raw) => {
      const line = /^\s*>/.test(raw) ? raw.replace(/^(?:\s*>)+ ?/, "") : raw;
      if (fence) {
        if (isFenceCloser(line, fence)) fence = null;
        return;
      }
      if (inComment) {
        if (line.includes("-->")) inComment = false;
        return;
      }
      if (/^\s*<!--/.test(line) && !line.includes("-->")) {
        inComment = true;
        return;
      }
      const opener = fenceOpener(line);
      if (opener) {
        fence = opener;
        return;
      }
      const heading = /^(#{1,6})\s+(.*)$/.exec(line);
      if (heading) {
        const text = headingText(heading[2].replace(/\s+#+\s*$/, "").trim());
        out.push({ line, heading: { depth: heading[1].length, text, id: slug(text) } });
      } else out.push({ line, heading: null });
    });
  return out;
}

/** The names on one "Also called" line. */
export function alsoCalledNames(text) {
  return text
    .split(/\s*(?:[,;]|\s\/\s|\sor\s)\s*/)
    .map((name) => plain(name).replace(/^["'“”‘’]+|["'“”‘’.]+$/g, "").trim())
    .filter((name) => name !== "" && !NOTHING.test(name));
}

function glossarySynonyms(page) {
  const found = [];
  let section = null;
  for (const { line, heading } of readLines(page.markdown)) {
    if (heading) {
      section = heading.depth >= 2 ? heading : null;
      continue;
    }
    const match = section ? ALSO_CALLED.exec(line) : null;
    if (!match) continue;
    for (const phrase of alsoCalledNames(match[1])) found.push({ phrase, target: page.slug, anchor: section.id, source: page.sourcePath });
  }
  return found;
}

/** The built page and anchor a concept-map link points at, or null. */
function linkTarget(href, page, bySource) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("/")) return null;
  const hash = href.indexOf("#");
  const file = hash >= 0 ? href.slice(0, hash) : href;
  const anchor = hash >= 0 ? decodeURIComponent(href.slice(hash + 1)) : "";
  if (file === "") return { target: page.slug, anchor };
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(page.sourcePath), file)).replace(/\/$/, "");
  const slug = bySource.get(joined) ?? bySource.get(`${joined}/README.md`) ?? bySource.get(`${joined}/index.md`);
  return slug === undefined ? null : { target: slug, anchor };
}

function conceptMapSynonyms(page, bySource) {
  const lines = readLines(page.markdown);
  const start = lines.findIndex(({ heading }) => heading && heading.depth === 2 && /^concept map$/i.test(heading.text));
  if (start < 0) return [];
  const body = [];
  for (let at = start + 1; at < lines.length && !(lines[at].heading && lines[at].heading.depth <= 2); at += 1) body.push(lines[at].line);
  for (let at = 0; at < body.length; at += 1) {
    const table = readTable(body, at);
    if (!table) continue;
    const named = table.header.findIndex((cell) => PAGE_COLUMN.test(plain(cell)));
    const column = named >= 0 ? named : 2;
    const found = [];
    for (const row of table.rows) {
      const phrase = plain(row[0] ?? "");
      const link = LINK.exec(row[column] ?? "");
      const target = link ? linkTarget(link[2], page, bySource) : null;
      if (phrase !== "" && target) found.push({ phrase, ...target, source: page.sourcePath });
    }
    return found;
  }
  return [];
}

const byCodeUnit = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Every synonym the pages declare: [{ phrase, target, anchor, source }], where `target`
 * is a page slug, `anchor` a heading id on it ("" for the page itself) and `source` the
 * repo-relative file that declares it. Sorted by target, anchor, phrase and source, with
 * duplicates removed.
 */
export function synonymsFrom(pages) {
  const bySource = new Map(pages.map((page) => [page.sourcePath, page.slug]));
  const found = [];
  for (const page of pages) {
    if (page.slug === GLOSSARY_SLUG) found.push(...glossarySynonyms(page));
    const meta = parsePageMeta(page.markdown);
    if ((meta && meta.type === "migration") || MIGRATION_DIR.test(page.slug)) found.push(...conceptMapSynonyms(page, bySource));
  }
  // Sort first, so the copy a duplicate keeps does not depend on the order the pages came in.
  const seen = new Set();
  return found
    .sort(
      (left, right) =>
        byCodeUnit(left.target, right.target) ||
        byCodeUnit(left.anchor, right.anchor) ||
        byCodeUnit(left.phrase, right.phrase) ||
        byCodeUnit(left.source, right.source)
    )
    .filter((entry) => {
      const key = JSON.stringify([entry.target, entry.anchor, entry.phrase.toLowerCase()]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}
