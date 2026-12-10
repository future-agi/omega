/**
 * @module shell/_feedback
 *
 * The feedback row under a page's article (A4 E12, A4.5 [UX-07]):
 *
 *   Something wrong?  Report a problem · Suggest an edit
 *
 * "Report a problem" opens the repository's new-issue form, prefilled with the page's
 * source path and the doc version it was built from. "Suggest an edit" opens the page's
 * source in the repository host's editor: `page.sourceUrl` with `/blob/` turned into
 * `/edit/`, so it respects INCLUDES (a cookbook page edits its README) and `--repo-ref`.
 *
 * Both links point into the repository, so they are written only when the build says the
 * repository is public (`--repo-public`; A4-CR3.5, read as `repoPublic`). Otherwise every
 * reader would land on a 404 (A4.14). A page with no source (the 404 page) gets no row.
 * A helper for shell/_page-tools.mjs; the leading `_` keeps it out of the part registry.
 */

import { escapeHtml } from "../lib/html.mjs";
import { icon } from "./_icons.mjs";

const EXTERNAL = 'target="_blank" rel="noopener noreferrer"';

/**
 * The URL that opens the page's source in the repository host's editor, or "" when there is none:
 * the build's `page.editUrl` (on the branch, when the page's other links pin a commit), else the
 * source URL with `blob/` swapped for `edit/`.
 */
export function editUrl(page, repoUrl) {
  if (page.editUrl?.startsWith(`${repoUrl}/edit/`) && page.sourceUrl) return page.editUrl;
  const blob = `${repoUrl}/blob/`;
  return page.sourceUrl?.startsWith(blob) ? `${repoUrl}/edit/${page.sourceUrl.slice(blob.length)}` : "";
}

/** The prefilled new-issue URL for a page. */
export function reportUrl(page, repoUrl, docVersion = "") {
  const head = [`Page: ${page.sourcePath}`, ...(docVersion ? [`Doc version: ${docVersion}`] : [])];
  const body = [...head, "", "What is wrong or missing (and in which section):", ""].join("\n");
  return `${repoUrl}/issues/new?title=${encodeURIComponent(`Docs: ${page.title}`)}&body=${encodeURIComponent(body)}`;
}

/**
 * The row, or "" when the repository is not public or the page has no source.
 *
 * @param {{ page: object, repoUrl: string, repoPublic?: boolean, docVersion?: string }} args
 */
export function feedbackHtml({ page, repoUrl, repoPublic = false, docVersion = "" }) {
  const edit = repoPublic ? editUrl(page, repoUrl) : "";
  if (!edit) return "";
  return (
    `<div class="page-foot"><span class="pf-ask">Something wrong?</span>` +
    `<a href="${escapeHtml(reportUrl(page, repoUrl, docVersion))}" ${EXTERNAL}>${icon("issue")}Report a problem</a>` +
    `<a href="${escapeHtml(edit)}" ${EXTERNAL}>${icon("edit")}Suggest an edit</a></div>`
  );
}
