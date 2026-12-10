/**
 * @module blocks/directives/diff-of
 *
 * A diff computed at build time from two tested files (A4-CR2 UX-20), for upgrade pages:
 *
 *   <!-- diff-of: examples/docs/upgrading/before.ts examples/docs/upgrading/after.ts -->
 *
 * Both paths are repo-relative, and both go through the link gate as snippet sources, so
 * a missing file fails the build like a broken include. The diff is a line LCS of the two
 * files as they are now, so no one types a diff by hand and none can go stale. It renders
 * as a `diff` code block (highlight/diff.mjs colours `+` and `-` lines) titled
 * "before → after", with links to both files under it. On GitHub the comment vanishes;
 * the Markdown twin gets the same text from `diffText` below (see the B7 report).
 *
 * Every line of both files is shown: a pair meant for a page is short. A pair whose
 * line-count product passes MAX_CELLS fails the build instead of making it slow.
 *
 * Fails the build: not exactly two paths, a path outside the repository, a missing or
 * git-ignored file (through the gate), or files too large to diff.
 */

import { escapeHtml } from "../../lib/html.mjs";
import { block as codeBlock } from "../code.mjs";
import { cleanPath, kindOf, readRepoFile, repoRootOf } from "../_repo-files.mjs";
import { directiveError } from "../_directive.mjs";

export const MAX_CELLS = 4_000_000;

const splitLines = (text) => text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");

/**
 * The unified-diff body of two texts: every line, prefixed " " (both), "-" (only in
 * `before`) or "+" (only in `after`). Removals come before additions at each change.
 */
export function diffLines(before, after) {
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length * b.length > MAX_CELLS) throw new Error(`diff-of: ${a.length} × ${b.length} lines is too large to diff on a page`);
  // lcs[i][j]: length of the longest common subsequence of a[i..] and b[j..].
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(` ${a[i]}`);
      i += 1;
      j += 1;
    } else if (i < a.length && (j >= b.length || lcs[i + 1][j] >= lcs[i][j + 1])) {
      out.push(`-${a[i]}`);
      i += 1;
    } else {
      out.push(`+${b[j]}`);
      j += 1;
    }
  }
  return out;
}

/**
 * The diff of two repo-relative files as text, or an error message. The Markdown twin
 * uses this too.
 *
 * @returns {{ text: string, before: string, after: string } | { error: string }}
 */
export function diffText(root, beforePath, afterPath) {
  const before = cleanPath(beforePath);
  const after = cleanPath(afterPath);
  for (const [given, clean] of [[beforePath, before], [afterPath, after]]) {
    if (!clean) return { error: `diff-of: ${JSON.stringify(given)} is not a repo-relative path inside the repository` };
    if (kindOf(root, clean) !== "file") return { error: `diff-of: ${clean} is not a file in the repository` };
  }
  try {
    return { text: diffLines(readRepoFile(root, before), readRepoFile(root, after)).join("\n"), before, after };
  } catch (error) {
    return { error: error.message };
  }
}

export const directive = {
  names: ["diff-of"],
  read(ctx, parsed) {
    const paths = parsed.colon ? parsed.text.split(/\s+/).filter(Boolean) : [];
    if (paths.length !== 2) throw directiveError(ctx, "<!-- diff-of --> names two files: <!-- diff-of: before.ts after.ts -->");
    const resolve = ctx.options?.sourceResolver;
    const hrefs = paths.map((file) => (typeof resolve === "function" ? resolve("include", cleanPath(file) ?? file) : null));
    // The gate has recorded a missing or ignored file as a problem; the build fails on it.
    if (typeof resolve === "function" && hrefs.some((href) => !href)) return { html: null, next: ctx.index + 1 };
    const diff = diffText(repoRootOf(ctx.options), paths[0], paths[1]);
    if (diff.error) throw directiveError(ctx, diff.error);

    const name = (file) => file.split("/").at(-1);
    const fence = ["```diff title=\"" + `${name(diff.before)} → ${name(diff.after)}` + "\"", ...diff.text.split("\n"), "```"];
    const rendered = codeBlock.read({ ...ctx, lines: fence, index: 0, line: fence[0], provenance: null });
    const link = (label, file, href) =>
      `${label} ${href ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"><code>${escapeHtml(file)}</code></a>` : `<code>${escapeHtml(file)}</code>`}`;
    const caption = `<figcaption class="diff-of-files">${link("Before:", diff.before, hrefs[0])} · ${link("After:", diff.after, hrefs[1])}</figcaption>`;
    return { html: `<figure class="diff-of">${rendered.html}${caption}</figure>`, next: ctx.index + 1 };
  }
};
