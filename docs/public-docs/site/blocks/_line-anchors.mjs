/**
 * @module blocks/_line-anchors
 *
 * Line anchors in included code (A4.5 "Line anchors"): each numbered line of an
 * `<!-- include: path#Lx-Ly -->` block gets an id, so a link can point at one line and a
 * `#hash` scrolls to it and highlights it with CSS `:target` (assets/css/87-actions.css).
 *
 *   examples/docs/get-started/hello.ts, line 12  →  id="examples-docs-get-started-hello-ts-L12"
 *
 * The id is the repo path, lowercased, with every run of other characters as one hyphen,
 * then `-L<n>` with the repository line number (the number the block already shows). The
 * same file included twice on a page with overlapping ranges would repeat an id, so
 * `lineAnchors()` hands out each id once per page.
 *
 * Wiring (not this packet's files; the exact lines are in the B7 report): code.mjs passes
 * `anchor: lineAnchors(state).prefix(include.target)` to highlight/_lines.mjs decorateLines,
 * which writes the line-number span as `<a class="ln" id=… href="#…" …>` when an id is
 * free. A helper; the leading `_` keeps it out of the block registry.
 */

/** The anchor prefix of a repo path: `examples/docs/x.ts` → `examples-docs-x-ts`. */
export function lineAnchorPrefix(file) {
  return String(file).split("#")[0].toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** The id of one line: `examples-docs-x-ts-L12`. */
export const lineAnchorId = (file, line) => `${lineAnchorPrefix(file)}-L${line}`;

const perPage = new WeakMap();

/**
 * The line-anchor ids used so far on one page (keyed by the renderer's `state`, which one
 * page's render shares). `take(id)` returns the id the first time and null after that.
 */
export function lineAnchors(state) {
  if (!perPage.has(state)) {
    const used = new Set();
    perPage.set(state, {
      prefix: lineAnchorPrefix,
      take(id) {
        if (used.has(id)) return null;
        used.add(id);
        return id;
      }
    });
  }
  return perPage.get(state);
}
