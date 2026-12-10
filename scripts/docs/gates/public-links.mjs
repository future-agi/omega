/**
 * @module gates/public-links
 *
 * While the repository is private, a published page must not link into it: every Edit, Report,
 * Suggest, "Open on GitHub" and source link would be a 404 for a reader (A4.10, A4.7 "Edit,
 * source and issue links", A4.14; UX-06, UX-08, RF-04). The gate builds the site the way a
 * release build without `--repo-public` builds it (gates/_site.mjs) and reads every page file,
 * header and footer included, for links to the repository host:
 *
 *   edit            `<repo>/edit/…` ("Edit this page", "Suggest an edit")
 *   report          `<repo>/issues…` ("Report an issue", "Report a problem")
 *   open-on-github  a link whose text is "Open on GitHub" or "View source" (the page menu)
 *   repository      the repository's home (`<repo>` itself: the header icon, the footer)
 *   source          any other `<repo>/blob|tree|raw/…` link: code title bars, the "Tested"
 *                   chip, a prose link to a file in the repository
 *
 * One finding per page and kind, keyed by the kind, with the count and the first link in the
 * message. Every finding is a warning (A4 rule E13.8), so a pull request passes and a release
 * build fails until the builder drops these links without `--repo-public`.
 *
 * The flag, not a probe (A4-CR3.6): with OMEGA_DOCS_REPO_PUBLIC=1 (set by the release workflow
 * only when `gh repo view future-agi/omega --json visibility` prints PUBLIC) the links are
 * allowed and the gate checks nothing. The gate never makes a network call.
 */

import { REPO_PUBLIC_ENV, anchors, pagesInScope, siteOrReport } from "./_site.mjs";

const NAME = "public-links";

/** The kind of a link into `repoUrl`, or null for any other link. */
export function linkKind(href, text, repoUrl) {
  const base = repoUrl.replace(/\/+$/, "").toLowerCase();
  const lower = href.toLowerCase();
  if (lower !== base && !lower.startsWith(`${base}/`) && !lower.startsWith(`${base}#`) && !lower.startsWith(`${base}?`)) return null;
  const rest = lower.slice(base.length);
  if (/^\/edit\//.test(rest) || /suggest an edit/i.test(text)) return "edit";
  if (/^\/issues(?:[/?#]|$)/.test(rest)) return "report";
  if (/open on github|view source/i.test(text)) return "open-on-github";
  if (rest === "" || rest === "/" || /^[?#]/.test(rest)) return "repository";
  return "source";
}

/** `{ kind: [hrefs] }` for one page's HTML. */
export function repositoryLinks(html, repoUrl) {
  const found = {};
  for (const anchor of anchors(html)) {
    const kind = linkKind(anchor.href, anchor.text, repoUrl);
    if (kind) (found[kind] ??= []).push(anchor.href);
  }
  return found;
}

const WHAT = {
  edit: "edit links",
  report: "issue links",
  "open-on-github": '"Open on GitHub" links',
  repository: "links to the repository's home",
  source: "source links into the repository"
};

export const gate = {
  name: NAME,
  description: "a build without --repo-public has no Edit, Report, Suggest, Open-on-GitHub or source link into the repository",
  async check(context, report) {
    const site = await siteOrReport(context, report, NAME);
    if (!site) return;
    if (site.repoPublic) {
      context.note(`${NAME}: ${REPO_PUBLIC_ENV} says the repository is public, so links into it are allowed`);
      return;
    }
    for (const page of pagesInScope(context, site)) {
      for (const [kind, hrefs] of Object.entries(repositoryLinks(page.html, site.repoUrl))) {
        report(
          page.sourcePath,
          0,
          kind,
          `${page.slug}.html has ${hrefs.length} ${WHAT[kind]} (first: ${hrefs[0]}); the repository is not declared public, so a reader gets a 404. ` +
            `Build them only with --repo-public (set ${REPO_PUBLIC_ENV}=1 when the release workflow finds the repository PUBLIC)`,
          { key: kind, severity: "warning" }
        );
      }
    }
  }
};
