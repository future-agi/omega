/**
 * @module shell/_last-changed
 *
 * The line under a page's article that says how fresh it is (A4 E4 item 5, A4.5, P12):
 *
 *   Last changed 2026-09-24 · Tested at `1f1b2035e8a1`
 *
 * Nothing in it is typed by an author:
 *
 *   - the date is `page.lastChanged`, which emit/content-dates.mjs (packet B10) sets before
 *     pages render: "YYYY-MM-DD", the newest commit touching the page's source, its includes
 *     or its generator inputs, or null. When `page.lastChangedStatus` is "uncommitted" the
 *     line says "uncommitted" instead of a date, and never shows the build date. (A Date,
 *     an ISO timestamp or `{ date, uncommitted }` are read too, for callers other than B10.)
 *   - the commit is `page.buildInfo.testedAt` when the build was given CI evidence (the
 *     commit whose test run the page's Tested chips report), and then the line says
 *     "Tested at". Without evidence it is the commit the build ran from,
 *     `page.buildInfo.docVersion`, and the line says "Built from", because nothing this
 *     build knows says the tests passed there.
 *
 * With neither a date nor a commit there is no line. A helper for shell/_page-tools.mjs;
 * the leading `_` keeps it out of the part registry.
 */

import { escapeHtml } from "../lib/html.mjs";

const SHORT_SHA = 12;

/** `{ iso: "2026-09-24", uncommitted }` from any of the shapes above, or null. */
export function changeDate(value) {
  if (value === undefined || value === null || value === "") return null;
  const raw = typeof value === "object" && !(value instanceof Date) ? value.date : value;
  const uncommitted = typeof value === "object" && !(value instanceof Date) && Boolean(value.uncommitted);
  // `{ date: null }` (an uncommitted source, B10) has no day: `new Date(null)` would be 1970-01-01.
  if (raw === undefined || raw === null || raw === "") return null;
  const date = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(date.getTime())) {
    if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}/.test(raw)) return { iso: raw.slice(0, 10), uncommitted };
    return null;
  }
  // A plain date string is already the day; a timestamp is shown as its UTC day.
  const iso = typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : date.toISOString().slice(0, 10);
  return { iso, uncommitted };
}

const shortSha = (sha) => (/^[0-9a-f]{13,}$/i.test(sha) ? sha.slice(0, SHORT_SHA) : sha);

/** The line, or "" when there is nothing computed to say. */
export function lastChangedHtml(page) {
  const date = changeDate(page.lastChanged);
  const info = page.buildInfo ?? {};
  const parts = [];
  if (page.lastChangedStatus === "uncommitted") {
    parts.push('Last changed: <span class="lc-note">uncommitted</span>');
  } else if (date) {
    const label = date.uncommitted ? ' <span class="lc-note">(uncommitted)</span>' : "";
    parts.push(`Last changed <time datetime="${escapeHtml(date.iso)}">${escapeHtml(date.iso)}</time>${label}`);
  }
  if (info.testedAt) {
    parts.push(`Tested at <code title="${escapeHtml(info.testedAt)}">${escapeHtml(shortSha(info.testedAt))}</code>`);
  } else if (info.docVersion) {
    parts.push(`Built from <code title="${escapeHtml(info.docVersion)}">${escapeHtml(shortSha(info.docVersion))}</code>`);
  }
  if (parts.length === 0) return "";
  return `<p class="last-changed">${parts.join(" · ")}</p>`;
}
