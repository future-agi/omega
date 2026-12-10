/**
 * @module blocks/_badges
 *
 * Honest-status badges (spec 4.2): the evidence classes and their wording, the
 * "Needs a hosted server" pill, and the small chips the page metadata and the `fields`
 * table draw. The wording lives here once, so the page badge row, the heading chip
 * (`<!-- evidence: … -->`) and any later gate read the same table.
 */

import { escapeHtml } from "../lib/html.mjs";

/** `evidence=` classes: the badge text, and what it means (the badge's tooltip). */
export const EVIDENCE = {
  ci: { text: "Tested in CI", meaning: "A CI job runs this example with no API key." },
  "ci-replay": {
    text: "Tested in CI against fixture responses",
    meaning: "The real provider code runs against recorded responses in the vendor's wire format. CI makes no live vendor call."
  },
  daemon: {
    text: "Tested live outside CI",
    meaning: "A live test ran against the real server or the native package; the page names the command. CI runs the example against a stand-in and starts no server."
  },
  "fake-live": {
    text: "Fake transport in CI; live smoke needs a key",
    meaning: "CI uses a fake transport. A key-gated live smoke test exists; the page says whether it has run against the real service."
  },
  unit: { text: "Unit tests only", meaning: "Only unit tests cover this." },
  none: { text: "No tested example", meaning: "No example of this is tested, so no code is shown for it." }
};

/**
 * The `requires=` values and their pill text. `hosted` marks a page or name that needs an Omega
 * server, which this repository does not ship (it is part of the hosted Future AGI product, which is not available in this release). It is the
 * only value: anything else fails the build, so a typo never drops the pill.
 */
export const REQUIRES = { hosted: "Needs a hosted server" };

/** The pill's tooltip. */
const HOSTED_MEANING = "Needs an Omega server. This repository does not ship one; it is part of the hosted Future AGI product, which is not available in this release.";

/** The badge for an evidence class, or null when the class is not one of EVIDENCE. */
export function evidenceBadge(evidence) {
  const entry = Object.hasOwn(EVIDENCE, evidence) ? EVIDENCE[evidence] : null;
  if (!entry) return null;
  return (
    `<span class="badge badge-evidence" data-evidence="${escapeHtml(evidence)}" title="${escapeHtml(entry.meaning)}">` +
    `${escapeHtml(entry.text)}</span>`
  );
}

/** Evidence classes whose badge says CI tests the page's examples. */
const CI_CLASSES = { ci: "Runs in CI", "ci-replay": "Runs in CI against fixture responses" };

/**
 * The page badge, matched to the page's Tested chips (OME-994 r7): a "Tested in CI" badge above
 * chips that read "Not run in this build" would claim a result the page does not show. When the
 * build attaches no passing result for a chip on the page, the badge says what CI runs and what
 * this build knows, in the chips' own words, and carries `data-result`. A page with no chip, or
 * whose chips all passed, keeps its badge as written.
 *
 * @param {string} html  a rendered page
 * @returns {string}
 */
export function matchBadgeToChips(html) {
  const pageBadge = /(<div class="page-badges"[^>]*>(?:<span class="badge badge-stub"[^>]*>[^<]*<\/span>)?)(<span class="badge badge-evidence" data-evidence="(?:ci|ci-replay)" title="[^"]*">[^<]*<\/span>)/;
  let out = html.replace(pageBadge, (whole, before, badge) => `${before}${matchedBadge(badge, html)}`);
  // A heading's badge (`<!-- evidence: ci -->`) speaks for its section: the chips up to the next
  // heading of the same or a higher level.
  const heading = /<h([2-6])[^>]*>(?:(?!<\/h\1>)[\s\S])*?(<span class="badge badge-evidence" data-evidence="(?:ci|ci-replay)" title="[^"]*">[^<]*<\/span>)(?:(?!<\/h\1>)[\s\S])*<\/h\1>/g;
  out = out.replace(heading, (whole, level, badge, at, all) => {
    const rest = all.slice(at + whole.length);
    const next = new RegExp(`<h[2-${level}][ >]`).exec(rest);
    return whole.replace(badge, matchedBadge(badge, next ? rest.slice(0, next.index) : rest));
  });
  return out;
}

/** One `ci`/`ci-replay` badge, reworded when the Tested chips in `scope` are not all passed. */
function matchedBadge(badge, scope) {
  const states = new Set([...scope.matchAll(/<(?:span|a) class="code-chip code-tested" data-evidence="([a-z-]+)"/g)].map((match) => match[1]));
  if (states.size === 0 || (states.size === 1 && states.has("passed"))) return badge;
  const result = states.has("failed") ? "failed" : states.has("stale") ? "stale" : states.has("passed") ? "partial" : "not-run";
  const said = {
    failed: "a test failed in this build",
    stale: "result from another commit",
    partial: "some blocks have no result in this build",
    "not-run": "no result in this build"
  }[result];
  const why = {
    failed: "This build's test results include a failure; each block's chip names it.",
    stale: "This build's test results were recorded at another commit than the one this page's links pin; each block's chip names it.",
    partial: "This build carries a result for some blocks only; each block's chip says which.",
    "not-run": "This build carries no test results, so no block here shows a pass."
  }[result];
  const evidence = /data-evidence="([^"]*)"/.exec(badge)[1];
  return (
    `<span class="badge badge-evidence" data-evidence="${evidence}" data-result="${result}" title="${escapeHtml(`${EVIDENCE[evidence].meaning} ${why}`)}">` +
    `${escapeHtml(`${CI_CLASSES[evidence]} · ${said}`)}</span>`
  );
}

/**
 * Each badge's explanation as visible text (OME-994 r7, item 5): a tooltip alone is out of reach on a
 * touch screen and for many keyboard users. buildSite runs this over each rendered page, after
 * `matchBadgeToChips`; a badge whose explanation it writes loses its `title`, so the words are not
 * read twice.
 *
 *   the page badge row   <p class="badge-help"> under the row: "<badge>: <meaning>" per badge
 *   a heading's badge    <p class="badge-help"> under the heading
 *   an at-a-glance cell  <span class="badge-help"> after the badge
 *
 * @param {string} html  a rendered page
 * @returns {string}
 */
export function badgeHelp(html) {
  const explained = [];
  const untitle = (inner) =>
    inner.replace(/<span class="((?:badge|pill)[^"]*)"([^>]*?) title="([^"]*)"([^>]*)>([^<]*)<\/span>/g, (whole, classes, before, meaning, after, text) => {
      explained.push([text, meaning]);
      return `<span class="${classes}"${before}${after}>${text}</span>`;
    });
  const line = (tag) => {
    // The badge's own words lead each item on screen; a screen reader has just read them on the badge.
    const items = explained.splice(0).map(([text, meaning]) => `<span class="badge-help-item"><span aria-hidden="true">${text}: </span>${meaning}</span>`);
    return items.length > 0 ? `<${tag} class="badge-help">${items.join(" ")}</${tag}>` : "";
  };
  return html
    .replace(/(<div class="page-badges"[^>]*>)((?:(?!<\/div>)[\s\S])*)<\/div>/g, (whole, open, inner) => `${open}${untitle(inner)}</div>${line("p")}`)
    .replace(/(<h([2-6])[^>]*>)((?:(?!<\/h\2>)[\s\S])*<span class="badge[^"]*"[^>]* title="[^"]*"[^>]*>[^<]*<\/span>)<\/h\2>/g, (whole, open, level, inner) => `${open}${untitle(inner)}</h${level}>\n${line("p")}`)
    .replace(/<dd>(<span class="(?:badge|pill)[^"]*"[^>]* title="[^"]*"[^>]*>[^<]*<\/span>)/g, (whole, badge) => `<dd>${untitle(badge)} ${line("span")}`);
}

/** The "Needs a hosted server" pill. `text` overrides the words (a fields table cell says just "Hosted"). */
export function eePill(text = REQUIRES.hosted) {
  return `<span class="pill pill-ee" title="${escapeHtml(HOSTED_MEANING)}">${escapeHtml(text)}</span>`;
}

/** A labelled code chip: `Package @omega/memory`. */
export function codeChip(label, value) {
  return `<span class="chip"><span class="chip-label">${escapeHtml(label)}</span> <code>${escapeHtml(value)}</code></span>`;
}

/** The keys of `object`, for an error message that lists the choices. */
export function choices(object) {
  return Object.keys(object).join(", ");
}
