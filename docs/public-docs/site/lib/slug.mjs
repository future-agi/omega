/**
 * @module lib/slug
 *
 * Heading ids. They follow GitHub's slug rules, including the `-1`, `-2` suffixes for
 * repeated headings, so `page.md#anchor` links written against GitHub resolve in the
 * generated site without a second convention. The link gate and the search index
 * both rely on these ids.
 */

/**
 * GitHub's heading slug of a heading's plain text: lowercase, drop punctuation
 * other than `-` and `_`, one hyphen per space (runs are not collapsed).
 */
export function slugify(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/** A slugger that numbers repeats the way GitHub does: `x`, `x-1`, `x-2`. */
export function createSlugger() {
  const seen = new Map();
  return (text) => {
    const base = slugify(text);
    let slug = base;
    while (seen.has(slug)) {
      const count = seen.get(base) + 1;
      seen.set(base, count);
      slug = `${base}-${count}`;
    }
    seen.set(slug, 0);
    return slug;
  };
}

/**
 * The text a reader sees for a heading's inline Markdown: link and image syntax
 * reduced to their text, code-span backticks and emphasis markers removed. GitHub
 * derives the anchor from this rendered text, not from the source.
 */
export function headingText(source) {
  return source
    .split(/(`[^`]+`)/)
    .map((part, position) => {
      if (position % 2 === 1) return part.slice(1, -1);
      return part
        .replace(/!\[([^\]]*)\]\([^)\s]+\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1$2");
    })
    .join("")
    .trim();
}
