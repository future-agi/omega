/**
 * @module links
 *
 * Resolves every href the renderer emits and records each one it cannot resolve.
 *
 * The resolver IS the link gate: the renderer calls it for every link, image and
 * provenance caption it writes, so no rewritten link can escape the check (F-088:
 * the old gate re-parsed the Markdown separately and skipped exactly the links the
 * renderer rewrote).
 *
 * A relative href is resolved against the directory of the page's SOURCE file in
 * the repository, the way GitHub resolves it, and then:
 *
 *   - a built page (or a directory whose README.md/index.md is a built page)
 *     becomes a link to that page's HTML, relative to the linking page;
 *   - any other file or directory in the repository becomes a link to it on the
 *     repository host at the configured ref (`blob/<ref>/…`, `tree/<ref>/…`);
 *   - an image in the repository is copied into the site under `assets/`;
 *   - anything else is a problem: a missing file, a page excluded from the site, a
 *     path outside the repository, a file git ignores, or an absolute path.
 *
 * Anchors are checked too: against heading and raw anchor ids of a built page (after
 * every page has rendered), against those of a repository Markdown file, and
 * `#L<n>` / `#L<n>-L<m>` against the line count of a repository file.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { renderMarkdown } from "./markdown.mjs";

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const LINE_ANCHOR = /^L(\d+)(?:-L(\d+))?$/;
const INCLUDE_RANGE = /^L(\d+)-L(\d+)$/;

export const isRepoPublicLink = (href) => /^[^?#]+\?repo-public(?:#|$)/.test(href);

/**
 * URL of page `toSlug` as written on page `fromSlug`. The folder part and the file name are
 * joined separately: a page named like the folder the linking page sits in (`reference/cli`
 * from `reference/cli/memory`) is `../cli.html`, not the empty relative path plus `.html`.
 */
export function pageUrl(fromSlug, toSlug, baseUrl = "") {
  if (baseUrl) return `${baseUrl}/${toSlug}.html`;
  const folder = path.posix.relative(path.posix.dirname(fromSlug), path.posix.dirname(toSlug));
  return `${folder ? `${folder}/` : ""}${path.posix.basename(toSlug)}.html`;
}

/** Prefix that turns a site-root-relative path into one usable from `slug`. */
export function rootPrefix(slug, baseUrl = "") {
  if (baseUrl) return `${baseUrl}/`;
  return "../".repeat(slug.split("/").length - 1);
}

function encodePath(relative) {
  return relative.split("/").map(encodeURIComponent).join("/");
}

/** Files git would publish (tracked, or new and not ignored); null outside a git checkout. */
function listRepositoryFiles(repoRoot) {
  const run = (args) =>
    execFileSync("git", ["-C", repoRoot, ...args], {
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"]
    });
  try {
    const top = run(["rev-parse", "--show-toplevel"]).trim();
    if (realpathSync(top) !== realpathSync(repoRoot)) return null;
    return new Set(run(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean));
  } catch {
    return null;
  }
}

/**
 * What the repository holds at a repo-relative path. When the root is a git
 * checkout, a file git ignores reports "ignored": it exists here but a link to it
 * on the repository host would 404.
 */
export function createRepositoryIndex(repoRoot) {
  const published = listRepositoryFiles(repoRoot);
  let directories = null;
  if (published) {
    directories = new Set([""]);
    for (const file of published) {
      for (let at = file.indexOf("/"); at >= 0; at = file.indexOf("/", at + 1)) directories.add(file.slice(0, at));
    }
  }
  const lines = new Map();
  const anchors = new Map();
  const read = (relative) => readFileSync(path.join(repoRoot, relative), "utf8");
  return {
    usesGit: Boolean(published),
    kind(relative) {
      let stat;
      try {
        stat = statSync(path.join(repoRoot, relative));
      } catch {
        return null;
      }
      if (stat.isDirectory()) return !directories || directories.has(relative) ? "dir" : "ignored";
      if (stat.isFile()) return !published || published.has(relative) ? "file" : "ignored";
      return null;
    },
    lineCount(relative) {
      if (!lines.has(relative)) lines.set(relative, read(relative).replace(/\n$/, "").split("\n").length);
      return lines.get(relative);
    },
    anchorIds(relative) {
      if (!anchors.has(relative)) {
        const rendered = renderMarkdown(read(relative));
        anchors.set(relative, new Set([...rendered.headings.map((heading) => heading.id), ...rendered.anchors]));
      }
      return anchors.get(relative);
    }
  };
}

function decodeOrNull(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * The link gate for one build.
 *
 * @param {object} config
 * @param {Array<{ slug: string, sourcePath: string, headings?: Array<{ id: string }> }>} config.pages  built pages
 * @param {string[]} config.excludedSources  repo-relative sources of pages the build leaves out
 * @param {ReturnType<typeof createRepositoryIndex>} config.repository
 * @param {string} config.repoUrl
 * @param {string} config.repoRef
 * @param {string} [config.baseUrl]
 * @param {boolean} [config.repoPublic]
 */
export function createLinkGate({ pages, excludedSources = [], repository, repoUrl, repoRef, baseUrl = "", repoPublic = false, citeRef = repoRef }) {
  const bySource = new Map(pages.map((page) => [page.sourcePath, page]));
  const excluded = new Set(excludedSources);
  const problems = [];
  const warnings = [];
  const anchorChecks = [];
  const assets = new Set();
  const stats = { pageLinks: 0, repositoryLinks: 0, anchors: 0, sources: 0 };
  const citeStats = { citations: 0 };

  const repositoryUrl = (kind, relative, anchor) =>
    `${repoUrl}/${kind === "dir" ? "tree" : "blob"}/${repoRef}/${encodePath(relative)}${anchor ? `#${anchor}` : ""}`;

  function pageForDirectory(relative) {
    const prefix = relative === "" ? "" : `${relative}/`;
    return bySource.get(`${prefix}README.md`) ?? bySource.get(`${prefix}index.md`) ?? null;
  }

  /** Problems with an anchor into a repository file, or null. */
  function repositoryAnchorProblem(relative, anchor) {
    const decoded = decodeOrNull(anchor);
    if (decoded === null) return "malformed anchor encoding";
    if (/\.md$/i.test(relative)) {
      return repository.anchorIds(relative).has(decoded) ? null : `no heading #${decoded} in ${relative}`;
    }
    const range = LINE_ANCHOR.exec(decoded);
    if (!range) return null; // other anchors into source files are the host's business
    return lineRangeProblem(relative, Number(range[1]), Number(range[2] ?? range[1]));
  }

  function lineRangeProblem(relative, start, end) {
    if (start < 1 || end < start) return `line range L${start}-L${end} is empty`;
    const count = repository.lineCount(relative);
    return end > count ? `line ${end} is past the end of ${relative} (${count} lines)` : null;
  }

  function resolverFor(page) {
    return (href, { image = false } = {}) => {
      if (SCHEME.test(href) || href.startsWith("//")) return href;
      const hide = !image && repoPublic !== true && isRepoPublicLink(href);
      const problem = (reason) => {
        problems.push({ source: page.sourcePath, href, reason });
        return hide ? null : href;
      };
      const hashAt = href.indexOf("#");
      const pathPart = (hashAt >= 0 ? href.slice(0, hashAt) : href).split("?")[0];
      const anchor = hashAt >= 0 ? href.slice(hashAt + 1) : "";

      if (pathPart === "") {
        if (anchor) anchorChecks.push({ page, href, target: page, anchor });
        stats.pageLinks += 1;
        return href;
      }
      if (pathPart.startsWith("/")) return problem("absolute path; write it relative to this file");
      const decoded = decodeOrNull(pathPart);
      if (decoded === null) return problem("malformed URL encoding");

      const joined = path.posix.normalize(path.posix.join(path.posix.dirname(page.sourcePath), decoded));
      if (joined === ".." || joined.startsWith("../")) return problem("points outside the repository");
      const target = joined.replace(/\/+$/, "").replace(/^\.$/, "");

      const targetPage = bySource.get(target) ?? (repository.kind(target) === "dir" ? pageForDirectory(target) : null);
      if (targetPage && !image) {
        if (anchor) anchorChecks.push({ page, href, target: targetPage, anchor });
        stats.pageLinks += 1;
        return `${pageUrl(page.slug, targetPage.slug, baseUrl)}${anchor ? `#${anchor}` : ""}`;
      }
      if (excluded.has(target)) return problem("that page is excluded from the site");

      const kind = repository.kind(target);
      if (kind === null) return problem("no such file");
      if (kind === "ignored") return problem("git ignores it, so the repository link would 404");
      if (image) {
        if (kind !== "file") return problem("an image must be a file");
        assets.add(target);
        return `${rootPrefix(page.slug, baseUrl)}assets/${encodePath(target)}`;
      }
      if (anchor && kind === "file") {
        const reason = repositoryAnchorProblem(target, anchor);
        if (reason) return problem(reason);
        stats.anchors += 1;
      }
      stats.repositoryLinks += 1;
      return hide ? null : repositoryUrl(kind, target, anchor);
    };
  }

  /** Captions for `<!-- include: path#Lx-Ly -->` and `<!-- verified-by: path -->` (repo-relative). */
  function sourceResolverFor(page) {
    return (kind, spec) => {
      const hashAt = spec.indexOf("#");
      const relative = path.posix.normalize(hashAt >= 0 ? spec.slice(0, hashAt) : spec);
      const range = hashAt >= 0 ? spec.slice(hashAt + 1) : "";
      const report = (reason) => {
        problems.push({ source: page.sourcePath, href: `<!-- ${kind}: ${spec} -->`, reason });
        return null;
      };
      if (relative.startsWith("../") || relative.startsWith("/")) return report("must be a repo-relative path");
      const found = repository.kind(relative);
      if (found !== "file") return report(found === "ignored" ? "git ignores it" : "no such file");
      if (range) {
        // An include names a range exactly as scripts/check-public-docs.mjs reads it: #L<start>-L<end>.
        const match = (kind === "include" ? INCLUDE_RANGE : LINE_ANCHOR).exec(range);
        if (!match) return report(kind === "include" ? "range must look like #L<start>-L<end>" : "range must look like #L<n> or #L<start>-L<end>");
        const reason = lineRangeProblem(relative, Number(match[1]), Number(match[2] ?? match[1]));
        if (reason) return report(reason);
      }
      stats.sources += 1;
      return repositoryUrl("file", relative, range);
    };
  }

  /** Run once every page has rendered, so every page's heading ids are known. */
  function checkAnchors() {
    for (const check of anchorChecks) {
      const anchor = decodeOrNull(check.anchor);
      const ids = new Set([...(check.target.headings ?? []).map((heading) => heading.id), ...(check.target.anchors ?? [])]);
      if (anchor === null) {
        problems.push({ source: check.page.sourcePath, href: check.href, reason: "malformed anchor encoding" });
      } else if (!ids.has(anchor)) {
        problems.push({ source: check.page.sourcePath, href: check.href, reason: `no heading #${anchor} in ${check.target.sourcePath}` });
      } else {
        stats.anchors += 1;
      }
    }
    anchorChecks.length = 0;
  }

  /**
   * A repo-relative code citation (`path:n` or `path:n-m` in a code span) as a link to those lines at the
   * repository ref, or null. A citation that names no file or a range past the file's end is left as text
   * and recorded in `warnings`, not `problems`: the citation checker owns ranges, and the build does not fail on them.
   */
  function citeResolverFor(page) {
    return (relative, start, end) => {
      const target = path.posix.normalize(relative);
      const warn = (reason) => {
        warnings.push({ source: page.sourcePath, href: `${relative}:${start}${end !== start ? `-${end}` : ""}`, reason });
        return null;
      };
      if (target.startsWith("../") || target.startsWith("/")) return warn("not a repo-relative path");
      const kind = repository.kind(target);
      if (kind !== "file") return warn(kind === "ignored" ? "git ignores it" : "no such file");
      const reason = lineRangeProblem(target, start, end);
      if (reason) return warn(reason);
      citeStats.citations += 1;
      return `${repoUrl}/blob/${citeRef}/${encodePath(target)}#${end !== start ? `L${start}-L${end}` : `L${start}`}`;
    };
  }

  return { resolverFor, sourceResolverFor, citeResolverFor, checkAnchors, problems, warnings, assets, stats, citeStats };
}
