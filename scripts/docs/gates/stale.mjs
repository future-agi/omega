/**
 * @module gates/stale
 *
 * Freshness of the published pages (spec A4.10 `stale`, E4 item 4, fix A4-CR3.7; packet B10).
 * Dates come from git through the builder's own helper (docs/public-docs/site/emit/_content-dates.mjs),
 * so the gate and the site's "Last changed" footer, twin and sitemap read one date: the newest
 * commit that changed the page source, a file it includes, or a generated page's inputs.
 *
 *   uncommitted     a page's source or an included file has uncommitted changes, so it has no
 *                   date yet; a `--release` run needs every page committed
 *   review-overdue  a hand-written page is past its `review-by=YYYY-MM-DD` (line-2 metadata) and
 *                   has not changed since that date
 *   stale           a hand-written page with no `review-by`, or one changed after its `review-by`,
 *                   last changed more than 180 days ago (the default cadence, E4)
 *   review-by       `review-by=` is not a calendar date
 *
 * All four are warnings in development and violations with `--release` (A4 rule 8). Generated
 * pages, stubs and retired pages have no review cadence; only `uncommitted` applies to them. Pages
 * the site does not build (no slug) are skipped. Outside a git checkout the gate checks nothing
 * and says so in a note; a shallow clone gets a note too, since its dates are the clone's oldest
 * commit and pages look fresher than they are.
 *
 * `review-by` is read from the metadata line here: gates/_page.mjs `parseMeta` keeps only the keys
 * its META_KEYS table knows, and `review-by` is not in it yet.
 */

import { addDays, contentDate, pageInputs, readHistory, REVIEW_DAYS, utcDay } from "../../../docs/public-docs/site/emit/_content-dates.mjs";

const META_LINE = /^\s*<!--\s*page:(.*?)-->\s*$/;

/** `{ line, values }` of the page's metadata comment in its first five lines (raw key=value pairs), or null. */
function rawMeta(lines) {
  for (let index = 0; index < Math.min(lines.length, 5); index += 1) {
    const match = META_LINE.exec(lines[index]);
    if (!match) continue;
    const values = {};
    for (const pair of match[1].trim().split(/\s+/)) {
      const equals = pair.indexOf("=");
      if (equals > 0) values[pair.slice(0, equals)] = pair.slice(equals + 1);
    }
    return { line: index, values };
  }
  return null;
}

/** `YYYY-MM-DD` that names a real day. */
function isCalendarDay(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && utcDay(Date.parse(`${value}T00:00:00Z`)) === value;
}

export const gate = {
  name: "stale",
  description: "pages past their review-by date (default: 180 days after the last content change) and uncommitted page sources warn, and fail --release",
  check(context, report) {
    const history = readHistory(context.root);
    if (!history.available) {
      context.note(`stale: ${history.reason}; last-changed and review-by dates were not checked`);
      return;
    }
    if (history.shallow) context.note("stale: shallow clone; pages older than its oldest commit take that commit's date, so they look fresher than they are");
    const today = utcDay(Date.now());
    for (const page of context.pages) {
      if (page.slug === null || page.slug === undefined) continue;
      const found = contentDate(history, pageInputs(page.file, page.scan.fences, page.lines));
      const meta = rawMeta(page.lines);
      const line = meta?.line ?? 0;
      if (found.status === "uncommitted") {
        report(page.file, line, "uncommitted", `${page.slug} has uncommitted changes (${found.dirty.join(", ")}), so it has no last-changed date; commit them before a release build`, {
          key: "uncommitted",
          severity: "warning"
        });
        continue;
      }
      if (page.generated || page.stub || meta?.values.status === "retired") continue;
      const reviewBy = meta?.values["review-by"];
      if (reviewBy !== undefined && !isCalendarDay(reviewBy)) {
        report(page.file, line, "review-by", `review-by=${reviewBy} is not a date; write YYYY-MM-DD`, { key: "review-by", severity: "warning" });
        continue;
      }
      if (!found.date) continue;
      const explicit = reviewBy !== undefined && found.date <= reviewBy;
      const due = explicit ? reviewBy : addDays(found.date, REVIEW_DAYS);
      if (today <= due) continue;
      if (explicit) {
        report(page.file, line, "review-overdue", `${page.slug} was due for review on ${reviewBy} (review-by) and has not changed since ${found.date}`, {
          key: "review-overdue",
          severity: "warning"
        });
      } else {
        report(page.file, line, "stale", `${page.slug} last changed on ${found.date}, more than ${REVIEW_DAYS} days ago; review it, or set review-by= to a later date`, {
          key: "stale",
          severity: "warning"
        });
      }
    }
  }
};
