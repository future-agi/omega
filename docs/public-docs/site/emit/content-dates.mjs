/**
 * @module emit/content-dates
 *
 * Gives every page the date its content last changed (spec A4.6 item 9, E4 item 5). It
 * writes no file: it runs first (order 1), before any emitter or shell part reads a page,
 * and sets two fields on each page object that `site.pages` and `site.sequence` share:
 *
 *   page.lastChanged        "YYYY-MM-DD" (UTC), or null when there is no true date
 *   page.lastChangedStatus  "committed" | "shallow" | "uncommitted" | "unknown" | "no-history"
 *
 * The readers use the same string, so they always agree:
 *   - `sitemap.xml` writes it as `<lastmod>` (emit/sitemap.mjs);
 *   - the page footer, "Last changed <date> · Tested at <sha>" (B7, shell/_page-tools.mjs),
 *     shows it or, for "uncommitted", the word "uncommitted", and never the build date;
 *   - the Markdown twin's `last-changed` frontmatter (B8, emit/_twin.mjs), and the JSON-LD
 *     `dateModified` (B8, emit/_head.mjs).
 * A reader that prints a date prints this string, or carries it in a `datetime` attribute.
 *
 * emit/_content-dates.mjs says where the date comes from: the newest commit that changed the
 * page source, a file it includes, or a generated page's inputs; null while any of them has
 * uncommitted changes. This emitter adds the build's side of it:
 *   - `--release` (`config.release`) refuses a build in which any page is uncommitted, before
 *     anything is written;
 *   - a shallow clone prints one warning on stderr, since its dates are the clone's oldest
 *     commit rather than the pages' own;
 *   - `result.contentDates` records the history kind and a count per status.
 */

import { contentDate, pageInputs, readHistory } from "./_content-dates.mjs";

export const emitter = {
  name: "content-dates",
  order: 1,
  async emit(site) {
    // _source.mjs is imported here, not at the top. It loads blocks/code.mjs and with it the
    // highlight and diagram registries, and this module is discovered early (file-name order).
    // Imported at the top, a file that statically imports blocks/index.mjs and then emit/index.mjs
    // (tests/discovery.test.mjs) leaves emit's discovery waiting on a registry still loading, and
    // Node 22 exits 13 ("unsettled top-level await"). By the time an emitter runs, all have settled.
    const { scanSource } = await import("./_source.mjs");
    const history = readHistory(site.repoRoot);
    const counts = { committed: 0, shallow: 0, uncommitted: 0, unknown: 0, "no-history": 0 };
    const uncommitted = [];
    for (const page of site.pages) {
      const scan = scanSource(page.markdown);
      const found = contentDate(history, pageInputs(page.sourcePath, scan.fences, scan.lines));
      page.lastChanged = found.date;
      page.lastChangedStatus = found.status;
      counts[found.status] += 1;
      if (found.status === "uncommitted") uncommitted.push(`${page.slug} (${found.dirty.join(", ")})`);
    }
    site.result.contentDates = { history: history.available ? (history.shallow ? "shallow" : "git") : "none", ...counts };
    if (site.config.release && uncommitted.length > 0) {
      throw new Error(
        `content dates: a --release build needs committed sources, and ${uncommitted.length} page(s) have uncommitted changes: ` +
          `${uncommitted.slice(0, 10).join("; ")}${uncommitted.length > 10 ? "; …" : ""}`
      );
    }
    if (history.shallow) {
      process.stderr.write(
        `content dates: shallow clone; ${counts.shallow} page(s) show the date of the clone's oldest commit, not their own. ` +
          "Fetch the full history (fetch-depth: 0) for true dates.\n"
      );
    }
  }
};
