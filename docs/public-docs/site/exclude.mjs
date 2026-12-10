/**
 * @module exclude
 *
 * Source files that never become pages, and so never reach an llms file, a Markdown
 * twin or the search index (docs spec A4.9): the instruction files a coding agent reads
 * while it WORKS on this repository, as opposed to the docs a reader of the site reads.
 *
 *   AGENTS.md, CLAUDE.md   anywhere in the docs tree or in an INCLUDES directory
 *
 * The match is on the exact file name, so `guides/agents.md` is still a page. pages.mjs
 * calls `isExcludedSource` for every source it finds. Directories whose names start with
 * `_` or `.` (`_templates/`, `_agents/`, `_assets/`) are skipped by pages.mjs itself, so
 * they are not listed here. The `orphans` docs gate reads this module to tell an
 * excluded source from a forgotten one.
 */

/** File names that are never a page, wherever they sit. */
export const EXCLUDED_FILE_NAMES = Object.freeze(["AGENTS.md", "CLAUDE.md"]);

/** Why a repo-relative source path never builds, or null when it may. */
export function excludedReason(sourcePath) {
  const name = String(sourcePath).split("/").pop();
  return EXCLUDED_FILE_NAMES.includes(name) ? `${name} holds instructions for coding agents, not a page` : null;
}

/** Whether a repo-relative source path is kept off the site. */
export function isExcludedSource(sourcePath) {
  return excludedReason(sourcePath) !== null;
}
