/**
 * @module docs-mcp/tools/submit-feedback
 *
 * `submit_feedback`: report a wrong, missing or unclear docs page. The report is appended as one
 * JSON line to a local file, `<repo>/.omega/docs-feedback.jsonl` by default (gitignored); nothing
 * leaves the machine. When the site was built with `--repo-public`, the result also carries a
 * prefilled issue URL the reader can open to file it.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { PROVENANCE, S } from "../schema.mjs";
import { pageCanonical, ToolError } from "./_shared.mjs";

const DEFAULT_REPO_URL = "https://github.com/future-agi/omega";

export const tool = {
  name: "submit_feedback",
  title: "Report a docs problem",
  description:
    "Report a problem with Omega's docs: a wrong statement, a missing option, an example that fails, or a page you could not find. " +
    "The report is saved to a local file in the reader's checkout (.omega/docs-feedback.jsonl) for them to act on; nothing is sent anywhere. " +
    "Give the page path (or the path you expected to exist), the section anchor if any, and what is wrong.",
  inputSchema: S.object(
    {
      path: S.string("The page path from the site root (or the page you expected to find).", { minLength: 1, maxLength: 500 }),
      anchor: S.string("The section anchor, without #.", { maxLength: 200 }),
      problem: S.string("What is wrong or missing, and what you expected.", { minLength: 1, maxLength: 4000 })
    },
    ["path", "problem"]
  ),
  outputSchema: S.object(
    {
      recorded: S.boolean("True once the report is saved."),
      file: S.string("The local file the report was appended to."),
      page_exists: S.boolean("True when the path names a page of this build."),
      ...PROVENANCE,
      issue_url: { type: ["string", "null"], description: "A prefilled issue to open, when the repository is public." }
    },
    ["recorded", "file", "page_exists", "doc-version", "canonical", "issue_url"]
  ),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(args, ctx) {
    const catalog = await ctx.catalog();
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(`${args.path}${args.anchor ?? ""}${args.problem}`)) throw new ToolError("The report contains control characters.");
    let page = null;
    try {
      page = catalog.resolve(args.path).page;
    } catch {
      page = null;
    }
    const anchor = args.anchor?.replace(/^#/, "") || null;
    const canonical = page ? pageCanonical(catalog, page, anchor) : null;
    const entry = { time: new Date().toISOString(), path: page ? page.slug : args.path, anchor, problem: args.problem, "doc-version": catalog.docVersion };
    mkdirSync(path.dirname(ctx.feedbackFile), { recursive: true });
    appendFileSync(ctx.feedbackFile, `${JSON.stringify(entry)}\n`);
    let issueUrl = null;
    if (catalog.stamp.repoPublic) {
      const repo = (catalog.stamp.repoUrl ?? DEFAULT_REPO_URL).replace(/\/+$/, "");
      const title = `Docs: ${entry.path}${anchor ? `#${anchor}` : ""}`;
      const body = `Page: ${canonical ?? entry.path}\nDoc version: ${catalog.docVersion}\n\n${args.problem}`;
      issueUrl = `${repo}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
    }
    return {
      structured: { recorded: true, file: ctx.feedbackFile, page_exists: page !== null, "doc-version": catalog.docVersion, canonical, issue_url: issueUrl },
      text: `Saved to ${ctx.feedbackFile}${page ? "" : " (no page of this build has that path; recorded as given)"}.${issueUrl ? `\nTo file it as an issue: ${issueUrl}` : ""}`
    };
  }
};
