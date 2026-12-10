/**
 * @module emit/_citations
 *
 * `path/to/file.ts:123` citations on a prose line, found exactly as the docs gate's
 * citation check finds them (`extractCitations` in scripts/check-public-docs.mjs), for
 * the visible-citation count in docs-quality.json.
 *
 * A copy, not an import: the builder is self-contained under `site/` (a test copies the
 * directory elsewhere and builds from the copy), so it cannot reach `scripts/`. The
 * REAL REPO test in tests/emit.test.mjs runs both functions over every page and fails
 * when they disagree, so the copy cannot drift from the gate unnoticed.
 */

const URL_PATTERN = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s<>`'")\]]*/g;
const CITATION_EXTENSIONS =
  "tsx?|mts|cts|jsx?|mjs|cjs|jsonc?|jsonl|py|mdx?|sh|bash|zsh|ya?ml|toml|html?|s?css|sql|txt|rs|go|java|kt|swift|rb|example|lock|cfg|ini|conf|proto|graphql";
const CITATION = new RegExp(
  String.raw`(?<![\w.\/@+~$-])((?:\.{1,2}\/|\/)?(?:[\w@+.-]+\/)*(?:[\w@+-][\w@+.-]*\.(?:${CITATION_EXTENSIONS})|Dockerfile|Makefile|Containerfile)):(\d+)(?:-(\d+))?(?!\w)`,
  "g"
);

/** `path:line` citations on one prose line; link destinations and URLs are not citations. */
export function extractCitations(line) {
  const prose = line
    .replace(/<!--.*?(?:-->|$)/g, (match) => " ".repeat(match.length))
    .replace(/\]\(\s*(<[^>]*>|[^)\s]*)[^)]*\)/g, (match) => "]" + " ".repeat(match.length - 1))
    .replace(/^(\s{0,3}\[[^\]]+\]:\s*)(\S+)/, (_match, head, target) => head + " ".repeat(target.length))
    .replace(/\b(href|src)\s*=\s*(["']).*?\2/gi, (match) => " ".repeat(match.length))
    .replace(URL_PATTERN, (match) => " ".repeat(match.length));
  const found = [];
  CITATION.lastIndex = 0;
  for (const match of prose.matchAll(CITATION)) {
    const start = Number(match[2]);
    found.push({ raw: match[0], path: match[1], start, end: match[3] === undefined ? start : Number(match[3]), column: match.index });
  }
  return found;
}
