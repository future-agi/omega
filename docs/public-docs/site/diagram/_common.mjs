/**
 * @module diagram/_common
 *
 * What every diagram helper shares: the error a diagram fails the build with, number
 * formatting for SVG attributes, and the stylesheet that colours a diagram from the site
 * theme. A helper (the `_` prefix), so discovery does not register it.
 */

import { escapeHtml } from "../lib/html.mjs";

/**
 * A diagram the renderer cannot draw. `line` is 1-based within the fence body (0 when the
 * problem is the fence itself), so a message can point at the construct.
 */
export class DiagramError extends Error {
  constructor(message, line = 0, text = "") {
    super(message);
    this.name = "DiagramError";
    this.line = line;
    this.text = text;
  }
}

/** A coordinate for an SVG attribute: one decimal, no `-0`. */
export function num(value) {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

export { escapeHtml };

/**
 * The diagram stylesheet. Colours come from the site's tokens (assets/css/10-base.css),
 * with `currentColor` or `none` as the fallback, so a diagram follows the light and dark
 * themes and stays legible if a token is renamed. The two colours the site has no token
 * for (`ok`, `warn`) are defined here for both themes, with the same selectors
 * 10-base.css uses: the OS setting unless `data-theme` overrides it.
 */
const OK_WARN_LIGHT = "--dg-ok:#1a7f37;--dg-ok-soft:#e9f6ed;--dg-warn:#a8520b;--dg-warn-soft:#fcf0e3";
const OK_WARN_DARK = "--dg-ok:#56d364;--dg-ok-soft:#132a1b;--dg-warn:#f0a35e;--dg-warn-soft:#2d1f12";

export const STYLE = [
  "figure.diagram{margin:1.5rem 0;overflow-x:auto}",
  `.omega-diagram{display:block;color:var(--fg,currentColor);font-family:var(--sans,sans-serif);font-size:14px;${OK_WARN_LIGHT}}`,
  `@media (prefers-color-scheme: dark){:root:not([data-theme="light"]) .omega-diagram{${OK_WARN_DARK}}}`,
  `:root[data-theme="dark"] .omega-diagram{${OK_WARN_DARK}}`,
  ".omega-diagram text{fill:currentColor;stroke:none}",
  ".omega-diagram .dg-c{font-family:var(--mono,monospace);font-size:.9em}",
  ".omega-diagram .dg-n{fill:var(--bg-soft,none);stroke:var(--fg-soft,currentColor);stroke-width:1.25}",
  ".omega-diagram .dg-e{fill:none;stroke:var(--fg-soft,currentColor);stroke-width:1.5}",
  ".omega-diagram .dg-e.dotted{stroke-dasharray:3 4}",
  ".omega-diagram .dg-e.thick{stroke-width:3}",
  ".omega-diagram .dg-h{fill:var(--fg-soft,currentColor);stroke:none}",
  ".omega-diagram .dg-l rect{fill:var(--bg,none);stroke:none}",
  ".omega-diagram .dg-l text{fill:var(--fg-soft,currentColor);font-size:12px}",
  ".omega-diagram .dg-g rect{fill:none;stroke:var(--border,currentColor);stroke-width:1.25}",
  ".omega-diagram .dg-g text{fill:var(--fg-soft,currentColor);font-size:12px;font-weight:600}",
  ".omega-diagram .dg-life{stroke:var(--border,currentColor);stroke-width:1.25;stroke-dasharray:4 4}",
  ".omega-diagram .dg-m{font-size:13px}",
  ".omega-diagram .dg-note{fill:var(--accent-soft,none);stroke:var(--border,currentColor);stroke-width:1}",
  ".omega-diagram .accent .dg-n{fill:var(--accent-soft,none);stroke:var(--accent,currentColor);stroke-width:1.75}",
  ".omega-diagram .muted .dg-n{fill:var(--bg,none);stroke:var(--border,currentColor);stroke-dasharray:4 3}",
  ".omega-diagram .muted text{fill:var(--fg-soft,currentColor)}",
  ".omega-diagram .ok .dg-n{fill:var(--dg-ok-soft);stroke:var(--dg-ok);stroke-width:1.75}",
  ".omega-diagram .warn .dg-n{fill:var(--dg-warn-soft);stroke:var(--dg-warn);stroke-width:1.75}",
  ".omega-diagram .dg-n.dg-lip{fill:none}"
].join("");

/**
 * The figure around a drawn diagram: `role="img"` with the title as its accessible name
 * (and `<title>`), the description as `<desc>`. It scales down to the column, but not
 * below 60% of its size: past that the figure scrolls instead, so labels stay readable.
 */
export function figure({ width, height, title, description, body }) {
  const w = Math.ceil(width);
  const h = Math.ceil(height);
  const minWidth = Math.min(w, Math.round(w * 0.6));
  return (
    `<figure class="diagram">` +
    `<svg xmlns="http://www.w3.org/2000/svg" class="omega-diagram" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" ` +
    `role="img" aria-label="${escapeHtml(title)}" style="max-width:100%;height:auto;min-width:${minWidth}px">` +
    `<title>${escapeHtml(title)}</title>` +
    (description ? `<desc>${escapeHtml(description)}</desc>` : "") +
    `<style>${STYLE}</style>` +
    body +
    `</svg></figure>`
  );
}

/** A filled arrowhead with its tip at (x, y), pointing along the unit vector (dx, dy). */
export function arrowhead(x, y, dx, dy, length = 8, half = 4.5) {
  const bx = x - dx * length;
  const by = y - dy * length;
  return (
    `<path class="dg-h" d="M${num(x)} ${num(y)}L${num(bx - dy * half)} ${num(by + dx * half)}` +
    `L${num(bx + dy * half)} ${num(by - dx * half)}Z"/>`
  );
}
