/**
 * @module gates/_page-includes
 *
 * What a page shows beyond its own prose, for the prose-and-currency gates (A4.10, packet G5):
 * the files it includes, the panels that show another framework's code, and the pages the style
 * rules leave alone. A helper, not a gate (the leading `_` keeps it out of discovery).
 */

import path from "node:path";

/** Files a gate reads as code: JavaScript and TypeScript in every module flavour. */
export const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/**
 * The files a page includes: `{ path, line }` per distinct target, `line` the 0-based line of its
 * first `<!-- include: -->` marker. Malformed markers are the include check's business; they are
 * skipped here.
 */
export function includeTargets(page) {
  const seen = new Map();
  for (const marker of page.scan.markers) {
    if (marker.kind !== "include" || marker.malformed || !marker.path) continue;
    const target = path.posix.normalize(marker.path.replace(/^\.\//, ""));
    if (target.startsWith("../") || target.startsWith("/")) continue;
    if (!seen.has(target)) seen.set(target, { path: target, line: marker.line });
  }
  return [...seen.values()];
}

/** The page's `backed-by=` file, when it names one. */
export function backedBy(page) {
  return page.meta?.values?.["backed-by"] ?? null;
}

/**
 * Pages the style gates leave alone: CONTRIBUTING, ARCHITECTURE, SECURITY, the open-core boundary,
 * the ADRs and the site README render under `contributing/` and are "kept as they are" (spec 3.10;
 * page-meta exempts them the same way, CR5.9). Without a slug, the source path decides.
 */
export function isContributing(page) {
  if (page.slug) return page.slug.startsWith("contributing/");
  return /^(?:CONTRIBUTING|ARCHITECTURE|SECURITY)\.md$|^docs\/(?:adr\/|OPEN-CORE-BOUNDARY\.md$)/.test(page.file);
}

/** ADRs record a decision at a point in time; the names they use are history, not current API. */
export function isDecisionRecord(page) {
  return page.file.startsWith("docs/adr/") || /(?:^|\/)adr\//.test(page.slug ?? "");
}

/** 0-based index of the line closing a YAML front matter block that opens the page (skills), or -1. */
export function frontMatterEnd(page) {
  if (page.lines[0]?.trim() !== "---") return -1;
  for (let index = 1; index < page.lines.length; index += 1) if (/^(?:---|\.\.\.)\s*$/.test(page.lines[index])) return index;
  return -1;
}

const TAB = /^\s*<!--\s*tab:\s*(.*?)\s*-->\s*$/;
const TABS_END = /^\s*<!--\s*\/tabs\s*-->\s*$/;

/**
 * 1 for each line inside a tab panel whose label starts with "Before" (`<!-- tab: Before (LangChain) -->`):
 * the other framework's code on a migration page (spec 3.9), which no Omega gate can resolve.
 */
export function beforePanels(page) {
  const inside = new Uint8Array(page.lines.length);
  let before = false;
  page.lines.forEach((line, index) => {
    if (page.scan.inFence[index]) {
      if (before) inside[index] = 1;
      return;
    }
    const tab = TAB.exec(line);
    if (tab) before = /^before\b/i.test(tab[1]);
    else if (TABS_END.test(line)) before = false;
    if (before) inside[index] = 1;
  });
  return inside;
}

/** A migration page (`type=migration`) or a migration skill (`skills/omega-migrate-<framework>/SKILL.md`). */
export function isMigration(page) {
  return page.meta?.values?.type === "migration" || /^skills\/omega-migrate-[^/]+\/SKILL\.md$/.test(page.file);
}

/**
 * On a migration page or skill, the 0-based lines of its search list: the section under an H2
 * "Find what to port" or "What to search for", which names the other framework's API to look for.
 */
export function searchListLines(page) {
  const out = new Set();
  if (!isMigration(page)) return out;
  let inList = false;
  page.lines.forEach((line, index) => {
    if (page.scan.inFence[index] || page.scan.inComment[index]) return;
    const heading = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading && heading[1].length <= 2) inList = /^(?:find what to port|what to search for)$/i.test(heading[2].trim());
    else if (inList) out.add(index);
  });
  return out;
}

/**
 * On a migration page or skill, the column ranges `[start, end)` of the first cell of each row of
 * the table under `## Concept map`: the "theirs" side of the map, which names the other framework's
 * concepts. Keyed by 0-based line index.
 */
export function conceptMapTheirs(page) {
  const out = new Map();
  if (!isMigration(page)) return out;
  let inMap = false;
  page.lines.forEach((line, index) => {
    if (page.scan.inFence[index] || page.scan.inComment[index]) return;
    const heading = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      inMap = heading[1].length === 2 ? /^concept map$/i.test(heading[2].trim()) : inMap && heading[1].length > 2;
      return;
    }
    if (!inMap || !/^\s*\|/.test(line) || /^\s*\|?[\s|:-]+\|?\s*$/.test(line)) return;
    const open = line.indexOf("|");
    const close = line.indexOf("|", open + 1);
    if (close > open) out.set(index, [open + 1, close]);
  });
  return out;
}

/** The repo-relative code files a line links to (`[`x`](../x.mjs)`), resolved from the page's directory. */
export function linkedCodeFiles(page, line) {
  const out = [];
  for (const match of line.matchAll(/\]\(\s*<?([^)\s>#]+)[^)]*\)/g)) {
    const target = match[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || !CODE_FILE.test(target)) continue;
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(page.file), target));
    if (!resolved.startsWith("../")) out.push(resolved);
  }
  return out;
}
