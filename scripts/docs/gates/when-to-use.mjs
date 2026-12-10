/**
 * @module gates/when-to-use
 *
 * A component or integration page says when to reach for it and when not to (the launch bar:
 * "for any component, tell the use cases and examples, when to use and when not to use").
 *
 * Applies to pages whose line-2 metadata says `type=core-component` or `type=integration`, wherever
 * they live. The type comes from the metadata, never the directory, as in every gate here. Stub
 * and retired pages are skipped, and so are generated pages.
 *
 *   when-to-use-missing      no `## When to use` section.
 *   when-not-to-use-missing  no `## When not to use` section.
 *   when-to-use-order        `## When not to use` is not the H2 right after `## When to use`, or
 *                            `## When to use` is not among the page's first three H2 sections
 *                            ("near the top, after the intro").
 *   when-to-use-shape        `## When to use` has fewer than 3 or more than 6 bullets, or
 *                            `## When not to use` fewer than 2 or more than 5, or a bullet has no
 *                            link (each names a tested example, a tutorial, or the better
 *                            alternative).
 *
 * SEVERITY. Every finding is a violation (`SEVERITY` below): every component and integration
 * page carries both sections. Set it back to "warning" only while a bulk rewrite is in flight;
 * `--release` fails on warnings either way. Headings are compared with `normalizeHeading`, so
 * case and backticks do not matter, but the words must be these.
 */

import { normalizeHeading, proseLines, sections } from "./_page.mjs";

/** "error": every component and integration page has the sections (set at the launch integration). */
export const SEVERITY = "error";
export const PAGE_TYPES = new Set(["core-component", "integration"]);
export const WHEN = "when to use";
export const WHEN_NOT = "when not to use";
export const WHEN_BULLETS = [3, 6];
export const WHEN_NOT_BULLETS = [2, 5];
/** `## When to use` must be one of the first this many H2 sections. */
export const MAX_POSITION = 3;

/** Top-level bullets of a section: `{ index, text }`, a bullet's continuation lines joined to it. */
export function bullets(prose, start, end) {
  const out = [];
  for (let index = start + 1; index < end; index += 1) {
    const line = prose[index];
    if (line === null) continue;
    const bullet = /^ {0,1}[-*+]\s+(.*)$/.exec(line);
    if (bullet) out.push({ index, text: bullet[1] });
    else if (out.length > 0 && /^\s{2,}\S/.test(line)) out[out.length - 1].text += ` ${line.trim()}`;
  }
  return out;
}

const hasLink = (text) => /\]\([^)\s]+\)|\]\[[^\]]*\]/.test(text);

export const gate = {
  name: "when-to-use",
  description: "component and integration pages say when to use them and when not to",
  check(context, report) {
    for (const page of context.pages) {
      const type = page.meta?.values.type;
      const status = page.meta?.values.status;
      if (!PAGE_TYPES.has(type) || status === "stub" || status === "retired" || page.generated) continue;
      const severity = SEVERITY === "error" ? undefined : "warning";
      const h2 = sections(page);
      const position = (name) => h2.findIndex((section) => normalizeHeading(section.heading.text) === name);
      const when = position(WHEN);
      const whenNot = position(WHEN_NOT);
      const top = h2[0]?.start ?? 0;
      if (when === -1) report(page.file, top, "when-to-use-missing", `a ${type} page has a "## When to use" section near the top: ${WHEN_BULLETS.join("-")} bullets, each a situation with a link to a tested example or tutorial`, { key: "when-to-use", severity });
      if (whenNot === -1) report(page.file, top, "when-not-to-use-missing", `a ${type} page has a "## When not to use" section right after "## When to use": ${WHEN_NOT_BULLETS.join("-")} bullets, each a situation and the better alternative, linked`, { key: "when-not-to-use", severity });
      if (when === -1 || whenNot === -1) continue;
      if (whenNot !== when + 1 || when >= MAX_POSITION) {
        report(page.file, h2[when].start, "when-to-use-order", `"## When to use" is H2 number ${when + 1} and "## When not to use" number ${whenNot + 1}; put them together, in that order, among the first ${MAX_POSITION} sections (after the intro)`, { key: "order", severity });
      }
      const prose = proseLines(page);
      for (const [at, [min, max], name] of [[when, WHEN_BULLETS, "When to use"], [whenNot, WHEN_NOT_BULLETS, "When not to use"]]) {
        const section = h2[at];
        const items = bullets(prose, section.start, section.end);
        if (items.length < min || items.length > max) {
          report(page.file, section.start, "when-to-use-shape", `"## ${name}" has ${items.length} bullet(s); it has ${min} to ${max}`, { key: `${name}: count`, severity });
        }
        for (const item of items) {
          if (!hasLink(item.text)) {
            report(page.file, item.index, "when-to-use-shape", `a "## ${name}" bullet has no link; link the tested example, tutorial or alternative it names`, { key: `${name}: ${item.text.slice(0, 60)}`, severity });
          }
        }
      }
    }
  }
};
