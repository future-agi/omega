/**
 * @module docs-mcp/tools/grep-docs
 *
 * `grep_docs`: a regular expression (or, with `fixed_strings`, a literal) over the Markdown twins
 * of every page, in sidebar order. Scanning stops after 10 MB or 200 matches, a pattern is at
 * most 200 characters, and the scan runs in a worker thread that is stopped after 5 seconds, so
 * no pattern can hang the server.
 */

import path from "node:path";
import { Worker } from "node:worker_threads";
import { twinHeadings } from "../catalog.mjs";
import { PROVENANCE, S } from "../schema.mjs";
import { pageCanonical, ToolError } from "./_shared.mjs";

export const LIMITS = { patternChars: 200, maxBytes: 10 * 1024 * 1024, maxMatches: 200, context: 5, timeoutMs: 5000, lineChars: 300 };

function scan(workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./_grep-worker.mjs", import.meta.url), { workerData });
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new ToolError(`The pattern did not finish within ${LIMITS.timeoutMs / 1000} s (it probably backtracks). Use a simpler pattern or fixed_strings: true.`));
    }, LIMITS.timeoutMs);
    worker.once("message", (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    worker.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const MATCH = S.object(
  {
    page: S.string("The page path from the site root, without extension."),
    canonical: PROVENANCE.canonical,
    line: S.integer("The matching line of the page's twin (1-based; get_page's from_line)."),
    text: S.string("The matching line (a long one is cut to 300 characters around the match)."),
    before: S.array(S.string("A line."), "Lines before it (`context`)."),
    after: S.array(S.string("A line."), "Lines after it (`context`).")
  },
  ["page", "canonical", "line", "text", "before", "after"]
);

export const tool = {
  name: "grep_docs",
  title: "Grep the Omega docs",
  description:
    "Find exact text in every page of Omega's documentation (the Markdown twins, code blocks included), like grep. " +
    "`pattern` is a JavaScript regular expression of at most 200 characters; set fixed_strings to match it literally. " +
    "Returns page, line and the section's canonical URL for each match. Stops after 10 MB scanned or 200 matches. " +
    "Use search_docs to find topics; use this for exact identifiers, option names or error text.",
  inputSchema: S.object(
    {
      pattern: S.string("A JavaScript regular expression (or a literal with fixed_strings).", { minLength: 1, maxLength: LIMITS.patternChars }),
      fixed_strings: S.boolean("Match the pattern as literal text (default false)."),
      ignore_case: S.boolean("Case-insensitive (default false)."),
      tab: S.string("Only pages in this top-level tab.", { maxLength: 100 }),
      context: S.integer("Lines of context before and after each match (default 0).", { minimum: 0, maximum: LIMITS.context })
    },
    ["pattern"]
  ),
  outputSchema: S.object(
    {
      pattern: S.string("The pattern."),
      "doc-version": PROVENANCE["doc-version"],
      matches: S.array(MATCH, "Matches in sidebar order."),
      truncated: S.boolean("True when the scan stopped at a limit before reading every page."),
      scanned_pages: S.integer("Pages read."),
      scanned_bytes: S.integer("Bytes read.")
    },
    ["pattern", "doc-version", "matches", "truncated", "scanned_pages", "scanned_bytes"]
  ),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(args, ctx) {
    const catalog = await ctx.catalog();
    const source = args.fixed_strings ? escapeRegExp(args.pattern) : args.pattern;
    const flags = args.ignore_case ? "i" : "";
    try {
      new RegExp(source, flags);
    } catch (error) {
      throw new ToolError(`Invalid regular expression: ${error.message}. Pass fixed_strings: true to match it literally.`);
    }
    const pages = catalog.filter({ tab: args.tab });
    if (pages.length === 0) throw new ToolError(`No tab "${args.tab}". Tabs: ${catalog.tabs().join(", ")}.`);
    const files = pages.map((page) => ({ slug: page.slug, file: path.join(catalog.dir, ...`${page.slug}.md`.split("/")), bytes: catalog.twinBytes(page) }));
    const found = await scan({ files, pattern: source, flags, context: args.context ?? 0, maxMatches: LIMITS.maxMatches, maxBytes: LIMITS.maxBytes, maxLineChars: LIMITS.lineChars });

    const headingsBySlug = new Map();
    const matches = [];
    for (const match of found.matches) {
      const page = catalog.page(match.page);
      if (!headingsBySlug.has(page.slug)) headingsBySlug.set(page.slug, await twinHeadings(catalog.twin(page)));
      const heading = headingsBySlug.get(page.slug).filter((candidate) => candidate.line < match.line).at(-1);
      matches.push({ ...match, canonical: pageCanonical(catalog, page, heading && heading.depth > 1 ? heading.id : null) });
    }
    const truncated = found.stoppedAt !== null;
    const note = found.stoppedAt === "matches" ? ` (stopped at ${LIMITS.maxMatches} matches)` : found.stoppedAt === "bytes" ? " (stopped at 10 MB)" : "";
    const text = [
      `${matches.length} match(es) for /${source}/${flags} in ${found.scannedPages} page(s)${note} · doc-version ${catalog.docVersion.slice(0, 12)}`,
      ...matches.map((match) => [`\n${match.page}.md:${match.line}  ${match.canonical}`, ...match.before.map((line) => `  ${line}`), `> ${match.text}`, ...match.after.map((line) => `  ${line}`)].join("\n"))
    ].join("\n");
    return {
      structured: { pattern: args.pattern, "doc-version": catalog.docVersion, matches, truncated, scanned_pages: found.scannedPages, scanned_bytes: found.scannedBytes },
      text
    };
  }
};
