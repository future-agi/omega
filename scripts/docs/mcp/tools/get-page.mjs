/**
 * @module docs-mcp/tools/get-page
 *
 * `get_page`: a page's Markdown twin (the same text the site serves as `<page>.md`), a window of
 * at most 400 lines at a time. A `#anchor` in the path starts the window at that section.
 */

import { twinHeadings } from "../catalog.mjs";
import { EVIDENCE, PROVENANCE, S } from "../schema.mjs";
import { citeLine, pageCanonical, provenance, ToolError } from "./_shared.mjs";

const MAX_LINES = 400;

export const tool = {
  name: "get_page",
  title: "Read an Omega docs page",
  description:
    "Read one page of Omega's documentation as Markdown (the page's .md twin, with code blocks expanded from the tested files they include). " +
    "Pass a path from search_docs or list_pages, such as `guides/agents`, `guides/agents.md` or `guides/agents.html#anchor`; an anchor starts at that section. " +
    `Returns at most ${MAX_LINES} lines; continue with \`from_line\` = \`next_from_line\`.`,
  inputSchema: S.object(
    {
      path: S.string("The page path from the site root, optionally with #anchor, or its canonical URL.", { minLength: 1, maxLength: 500 }),
      from_line: S.integer("The first line to return (1-based, default 1, or the anchor's section).", { minimum: 1 }),
      lines: S.integer(`How many lines to return (default ${MAX_LINES}).`, { minimum: 1, maximum: MAX_LINES })
    },
    ["path"]
  ),
  outputSchema: S.object(
    {
      path: S.string("The page path from the site root, without extension."),
      title: S.string("The page title."),
      ...PROVENANCE,
      evidence: EVIDENCE,
      type: { type: ["string", "null"], description: "The page type, or null when the page declares none." },
      from_line: S.integer("The first line returned (1-based)."),
      to_line: S.integer("The last line returned."),
      total_lines: S.integer("Lines in the whole page."),
      next_from_line: { type: ["integer", "null"], description: "Where to continue, or null at the end of the page." },
      local_url: S.string("The HTML page on this machine (file:// URL)."),
      text: S.string("The Markdown of those lines.")
    },
    ["path", "title", "doc-version", "canonical", "evidence", "type", "from_line", "to_line", "total_lines", "next_from_line", "local_url", "text"]
  ),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(args, ctx) {
    const catalog = await ctx.catalog();
    const { page, anchor } = catalog.resolve(args.path);
    const lines = catalog.twin(page);
    let start = (args.from_line ?? 1) - 1;
    if (anchor && args.from_line === undefined) {
      const heading = (await twinHeadings(lines)).find((candidate) => candidate.id === anchor);
      if (!heading) throw new ToolError(`Page "${page.slug}" has no section #${anchor}. Its sections: ${(await twinHeadings(lines)).map((item) => item.id).slice(0, 40).join(", ")}`);
      start = heading.line;
    }
    if (start >= lines.length) throw new ToolError(`Page "${page.slug}" has ${lines.length} lines; from_line ${start + 1} is past the end.`);
    const end = Math.min(lines.length, start + (args.lines ?? MAX_LINES));
    const canonical = pageCanonical(catalog, page, anchor);
    const text = lines.slice(start, end).join("\n");
    const next = end < lines.length ? end + 1 : null;
    const header = `${citeLine(catalog, canonical, page.evidence)}\nLines ${start + 1}-${end} of ${lines.length}${next ? ` (continue with from_line ${next})` : ""}`;
    return {
      structured: {
        path: page.slug,
        title: page.title,
        ...provenance(catalog, canonical, page.evidence),
        type: page.type,
        from_line: start + 1,
        to_line: end,
        total_lines: lines.length,
        next_from_line: next,
        local_url: catalog.localUrl(page, anchor),
        text
      },
      text: `${header}\n\n${text}`
    };
  }
};
