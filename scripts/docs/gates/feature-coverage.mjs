/**
 * @module gates/feature-coverage
 *
 * Every feature the Docs v2 critic placed on a page stays on that page (spec, Critic additions:
 * "New gate, feature-coverage"). The ledger is `scripts/docs/gates/feature-coverage.json`,
 * compiled by `_compile-ledger.mjs` from docs-v2/critic/feature-placement.csv (413 inventory
 * features) and the inventory's `entry` field: per feature, its destination pages and the
 * identifiers (API names, `omega` commands, env vars, example paths) a page names it by.
 *
 *   feature-missing   a destination page exists and is written (not a stub), and none of the
 *                     feature's identifiers appears on it. It is reported on that page; if the
 *                     destination offers several pages (`<a|b>`, `dir/*`), naming it on any one is
 *                     enough.
 *   feature-pending   the destination page does not exist yet, or is still a stub: a warning while
 *                     v2 is written, a violation with `--release`. Reported on the ledger (missing
 *                     page) or on the stub.
 *
 * Checked for placements E (named), I (implied), N (critic-added), K (known issue: its page and
 * help/known-issues) and EE (the hosted-server pill); X rows are excluded from user docs. A destination the
 * ledger states in words ("examples disposition table") names no page and is not checked; the
 * notes count them. An identifier counts anywhere on the page outside HTML comments (prose, inline
 * code, fences, link targets), matched as a whole token.
 */

import { escapeRegExp, stripComments } from "./_page.mjs";

export const LEDGER = "scripts/docs/gates/feature-coverage.json";
const CHECKED = new Set(["E", "I", "N", "K", "EE"]);

const texts = new WeakMap();
function pageText(page) {
  if (!texts.has(page)) texts.set(page, page.lines.map((line, index) => (page.scan.inComment[index] ? "" : page.scan.inFence[index] ? line : stripComments(line))).join("\n"));
  return texts.get(page);
}

const patterns = new Map();
/** Whether a page names an identifier as a whole token (spaces in it match any whitespace). */
export function names(page, identifier) {
  if (!patterns.has(identifier)) {
    const body = escapeRegExp(identifier).replace(/ +/g, "\\s+");
    const tail = /[\w$]$/.test(identifier) ? "(?![\\w$])" : "";
    patterns.set(identifier, new RegExp(`(?<![\\w$])${body}${tail}`));
  }
  return patterns.get(identifier).test(pageText(page));
}

function globPages(context, glob) {
  const pattern = new RegExp(`^${glob.split("*").map(escapeRegExp).join("[^/]*")}$`);
  return [...context.pageBySlug.values()].filter((page) => pattern.test(page.slug));
}

export const gate = {
  name: "feature-coverage",
  description: "every placed feature is named on its destination page (the Docs v2 feature ledger)",
  check(context, report) {
    const text = context.readText(LEDGER);
    if (text === null) {
      context.note(`${LEDGER} does not exist; feature-coverage check skipped`);
      return;
    }
    let ledger;
    try {
      ledger = JSON.parse(text);
    } catch (error) {
      report(LEDGER, 0, "ledger-unreadable", `${LEDGER} is not JSON (${error.message})`, { key: "unreadable" });
      return;
    }
    const lines = text.split("\n");
    const lineOf = (feature) => Math.max(0, lines.findIndex((line) => line.includes(`"feature": ${JSON.stringify(feature)}`)));
    let unplaced = 0;
    for (const row of ledger.rows ?? []) {
      if (!CHECKED.has(row.placement)) continue;
      if (row.unplaced) unplaced += row.unplaced.length;
      for (const destination of row.destinations ?? []) {
        const where = destination.glob ?? destination.pages.join(" or ");
        const anchor = destination.anchor ? `#${destination.anchor}` : "";
        const candidates = destination.glob ? globPages(context, destination.glob) : destination.pages.map((slug) => context.pageBySlug.get(slug)).filter(Boolean);
        if (candidates.length === 0) {
          report(LEDGER, lineOf(row.feature), "feature-pending", `${row.feature} (${row.name}) goes on ${where}${anchor}, which does not exist yet`, { key: `${row.feature} -> ${where}`, severity: "warning" });
          continue;
        }
        const written = candidates.filter((page) => !page.stub);
        if (written.length === 0) {
          report(candidates[0].file, 0, "feature-pending", `${row.feature} (${row.name}) goes on this page${anchor}, which is still a stub`, { key: row.feature, severity: "warning" });
          continue;
        }
        if (row.identifiers.length === 0 || written.some((page) => row.identifiers.some((identifier) => names(page, identifier)))) continue;
        const shown = row.identifiers.slice(0, 4).map((identifier) => `\`${identifier}\``).join(", ");
        report(written[0].file, 0, "feature-missing", `${row.feature} (${row.name}) is placed on ${where}${anchor}, but the page names none of ${shown}${row.identifiers.length > 4 ? ` (+${row.identifiers.length - 4} more)` : ""}`, {
          key: row.feature,
          severity: written[0].stub ? "warning" : undefined
        });
      }
    }
    if (unplaced > 0) context.note(`feature-coverage: ${unplaced} ledger destination(s) name no page (examples disposition, retire map, owner requests) and are not checked`);
  }
};
