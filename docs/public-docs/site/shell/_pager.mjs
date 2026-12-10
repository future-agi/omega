/**
 * @module shell/_pager
 *
 * Previous/next links, following the sidebar order.
 */

import { escapeHtml } from "../lib/html.mjs";

export function pagerHtml(previous, next, href) {
  if (!previous && !next) return "";
  const left = previous
    ? `<a href="${escapeHtml(href(previous.slug))}"><span class="dir">Previous</span>${escapeHtml(previous.navTitle)}</a>`
    : `<span style="flex:1"></span>`;
  const right = next
    ? `<a class="next" href="${escapeHtml(href(next.slug))}"><span class="dir">Next</span>${escapeHtml(next.navTitle)}</a>`
    : `<span style="flex:1"></span>`;
  return `<div class="pager">${left}${right}</div>`;
}
