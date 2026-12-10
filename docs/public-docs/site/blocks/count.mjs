/**
 * @module blocks/count
 *
 * Count tokens (A4.5 "Count token", P12 "freshness is computed, never typed"): a number
 * in prose that the `generated-claims` gate checks against `scripts/docs/claims.json`.
 *
 *   Omega ships <!-- n: recipes -->74<!-- /n --> keyless recipes.
 *
 * On GitHub the comments vanish and "74" is left. On the site the number is left too:
 * this module removes the two comments before any other block reads the page, so the
 * token works anywhere prose does (a paragraph, a list item, a table cell, a callout)
 * rather than only where a block happens to start. Without it an inline comment would
 * reach the inline renderer, which escapes it and shows the markup.
 *
 * How: this block is tried first (order 1) and never claims a line. The first time it
 * sees a document's lines it rewrites every token in them, outside fenced code and inline
 * code (a page that SHOWS the syntax, like the docs-writing guide, keeps it), then hands
 * the current line back to the loop to read again (blocks/index.mjs allows `next` to
 * stay put when a block rewrote `lines[index]`). Nested renders get slices of lines that
 * are already rewritten.
 *
 * Fails the build: a token with no `<!-- /n -->` on the same line, an empty value, or a
 * key that is not a plain name. The gate, not the site, checks the value.
 */

import { fenceOpener, isFenceCloser } from "./code.mjs";

const OPEN = /<!--\s*n:\s*([^>]*?)\s*-->/;
const TOKEN = /<!--\s*n:\s*([^>]*?)\s*-->([^<]*?)<!--\s*\/n\s*-->/g;
// The key characters scripts/docs/gates/generated-claims.mjs accepts, so `version:@omega/core` renders.
const KEY = /^[a-z0-9][\w.@/:-]*$/i;
const CODE_SPAN = /(`+)[\s\S]*?\1/g;

const done = new WeakSet();

/** One line with its count tokens replaced by their values. Inline code is left alone. */
export function stripCountTokens(line) {
  if (!line.includes("<!--")) return line;
  const spans = [];
  const masked = line.replace(CODE_SPAN, (span) => `\u0000${spans.push(span) - 1}\u0000`);
  const replaced = masked.replace(TOKEN, (_match, key, value) => {
    if (!KEY.test(key)) throw new Error(`count token: key ${JSON.stringify(key)} is not a plain name (<!-- n: recipes -->74<!-- /n -->)`);
    if (value.trim() === "") throw new Error(`count token <!-- n: ${key} --> has no value before <!-- /n -->`);
    return value;
  });
  const open = OPEN.exec(replaced);
  if (open) throw new Error(`count token <!-- n: ${open[1]} --> has no <!-- /n --> on the same line`);
  return replaced.replace(/\u0000(\d+)\u0000/g, (_match, index) => spans[Number(index)]);
}

/** Rewrite every count token in `lines`, outside fenced code. Returns whether any line changed. */
export function stripCountTokensIn(lines) {
  let changed = false;
  for (let at = 0; at < lines.length; at += 1) {
    const fence = fenceOpener(lines[at]);
    if (fence) {
      at += 1;
      while (at < lines.length && !isFenceCloser(lines[at], fence)) at += 1;
      continue;
    }
    const next = stripCountTokens(lines[at]);
    if (next !== lines[at]) {
      lines[at] = next;
      changed = true;
    }
  }
  return changed;
}

export const block = {
  name: "count",
  order: 1,
  read(ctx) {
    if (done.has(ctx.lines)) return null;
    done.add(ctx.lines);
    let changed;
    try {
      changed = stripCountTokensIn(ctx.lines);
    } catch (error) {
      const title = ctx.state?.headings?.find((heading) => heading.depth === 1);
      throw new Error(`${title ? `page "${title.text}": ` : ""}${error.message}`);
    }
    // The current line may have changed: hand it back so the loop reads it afresh.
    return changed ? { html: null, next: ctx.index } : null;
  }
};
