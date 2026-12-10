#!/usr/bin/env node
/**
 * @module build
 *
 * Builds the documentation site: every Markdown page under `docs/public-docs/`
 * (at any depth), plus the directories and files in INCLUDES rendered in place,
 * into a static, self-contained website.
 *
 *   node docs/public-docs/site/build.mjs [--out <dir>] [--base-url <url>] [--repo-ref <ref>] [--repo-public]
 *
 * No dependencies and no network access: the output is a folder of HTML files
 * with inlined CSS/JS that works from `file://`, GitHub Pages, S3, Cloudflare
 * Pages, Netlify, or any static host.
 *
 * The build FAILS on a broken link: a page, heading, repository file or snippet
 * source that does not exist (see links.mjs). A docs site that quietly ships dead
 * links is how documentation rots, so the check is a gate, not a warning.
 *
 * This file holds the site's configuration (INCLUDES and EXCLUDE; NAV is in nav/) and the
 * pipeline: discover pages (pages.mjs), render each one (markdown.mjs), check every link
 * (links.mjs), then hand the rendered site to the emitters in emit/, which write it.
 * The command line is in cli.mjs; README.md has the module map.
 */

import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runCli } from "./cli.mjs";
import { assertDisposableOutput } from "./lib/output-dir.mjs";
import { createSlugger, escapeHtml, headingText, renderMarkdown, slugify } from "./markdown.mjs";
import { fenceOpener, isFenceCloser } from "./blocks/code.mjs";
import { createLinkGate, createRepositoryIndex } from "./links.mjs";
import { NAV } from "./nav/index.mjs";
import { discoverSources, globToRegExp, resolveNav, toPosix } from "./pages.mjs";
import { createTermIndex } from "./blocks/_terms.mjs";
import { headCommit } from "./emit/build-info.mjs";
import { nameControls } from "./lib/control-names.mjs";
import { badgeHelp } from "./blocks/_badges.mjs";
import { createStamp, resolveEvidence } from "./lib/evidence.mjs";

const SITE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SITE_DIR, "..", "..", "..");
const SITE_TITLE = "Omega Developer Docs";
const REPO_URL = "https://github.com/future-agi/omega";
const DEFAULT_REPO_REF = "dev";

/**
 * Sources rendered in place, so the CI gates that read them keep reading the same
 * files. `from` is repo-relative; a directory contributes its `*.md` files (not
 * recursively). `to` is the output slug (a directory for a directory). A README.md
 * becomes the directory's `index` page unless the directory also has an index.md.
 */
export const INCLUDES = [
  { from: "docs/developer-guide", to: "tutorials" },
  { from: "docs/memory", to: "reference/memory" },
  // Each examples/cookbook/<slug>/README.md is its recipe's page; the folder README is the cookbook index.
  { from: "examples/cookbook", to: "cookbook", readmes: true },
  // The changelog's source is the repository-root CHANGELOG.md; the site shows it as help/changelog.
  { from: "CHANGELOG.md", to: "help/changelog" },
  { from: "CONTRIBUTING.md", to: "contributing/index" },
  { from: "ARCHITECTURE.md", to: "contributing/architecture" },
  { from: "docs/OPEN-CORE-BOUNDARY.md", to: "contributing/open-core-boundary" },
  { from: "SECURITY.md", to: "contributing/security" },
  { from: "docs/adr", to: "contributing/adr" },
  { from: "docs/public-docs/site/README.md", to: "contributing/docs-site" }
];

/**
 * Pages that never build. Each entry is an output slug or a repo-relative source
 * path; `*` matches within one path segment and `**` across segments. A link to
 * an excluded page fails the build rather than pointing at a page that is not there.
 */
export const EXCLUDE = [
  // The memory handbook's measurement log: dated working notes with every superseded reading. The
  // site serves the reader's version, help/background/memory-comparison (REDIRECTS sends the old URL
  // there); the log stays in the repository for anyone auditing the numbers.
  "docs/memory/06-comparison.md",
  // An empty draft: it stays out of the navigation, the sitemap, the search index and llms.txt
  // until it has content. Remove this line and restore its NAV entry in nav/reference.mjs then.
  "docs/public-docs/reference/cheatsheet.md"
];

/**
 * The sidebar: seven tabs of groups, in nav/ (the Docs v2 information architecture, owned
 * apart from the pipeline so the two can change independently). Re-exported here, where the
 * tests and the gates have always read it.
 */
export { NAV };

function titleCase(slug) {
  return path.posix.basename(slug).replace(/-/g, " ").replace(/^./, (character) => character.toUpperCase());
}

/** First paragraph of the body, flattened, for <meta name="description">. */
function firstParagraph(markdown) {
  const body = [];
  let started = false;
  for (const line of markdown.split("\n")) {
    if (/^#\s/.test(line)) {
      started = true;
      continue;
    }
    if (!started) continue;
    if (line.trim() === "") {
      if (body.length > 0) break;
      continue;
    }
    // A one-line comment before the paragraph (the line-2 `<!-- page: ... -->` metadata, a
    // generator note) is not the page's first paragraph: skip it rather than stop there.
    if (body.length === 0 && /^\s*<!--.*-->\s*$/.test(line)) continue;
    if (/^(```|\||>|<!--|\s*[-*]\s)/.test(line)) break;
    body.push(line.trim());
  }
  return body
    .join(" ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .slice(0, 200);
}

/**
 * A page the renderer refused (an annotation list with no marker, a malformed directive), drawn
 * under `keepGoing` so one half-written page does not stop the whole build: a notice with the
 * error, then the Markdown source as plain text. Its headings are read the way blocks/heading.mjs
 * reads them (fenced lines skipped), so links from other pages to its anchors are still checked
 * against the anchors the page really has, not reported broken because it failed.
 */
function unrenderedPage(markdown, error) {
  const slug = createSlugger();
  const headings = [];
  let fence = null;
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    if (fence) {
      if (isFenceCloser(line, fence)) fence = null;
      continue;
    }
    fence = fenceOpener(line);
    if (fence) continue;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (!heading) continue;
    const text = headingText(heading[2].replace(/\s+#+\s*$/, "").trim());
    headings.push({ depth: heading[1].length, text, id: slug(text) });
  }
  const html =
    `<div class="callout callout-caution" role="alert"><p><strong>This page did not render.</strong> ${escapeHtml(error.message)}</p></div>` +
    headings.map((heading) => `<span id="${escapeHtml(heading.id)}"></span>`).join("") +
    `<pre>${escapeHtml(markdown)}</pre>`;
  return { html, headings };
}

/**
 * The redirect map of the tree being built: its own `docs/public-docs/site/redirects.mjs`, which
 * names that tree's moved pages. A tree without one (a test fixture) gets none: this repository's
 * map names pages a fixture does not have. The `redirects` build option overrides it.
 */
async function treeRedirects(repoRoot) {
  const file = path.join(repoRoot, "docs", "public-docs", "site", "redirects.mjs");
  if (!existsSync(file)) return {};
  return (await import(pathToFileURL(file).href)).REDIRECTS ?? {};
}

/**
 * Links to the repository in one written file, for the build's mode line (cli.mjs): `href="<repo>…"`
 * in an HTML page, `](<repo>…)` and `<<repo>…>` in a Markdown twin. Other files count 0.
 */
/**
 * Whether code citations link to their lines: yes in internal and preview builds and when the
 * repository is public (--repo-public); no in a --release build of a private repository (OME-994).
 * `citeLinks` overrides either way.
 */
export function citeLinksEnabled({ citeLinks, release, repoPublic } = {}) {
  if (typeof citeLinks === "boolean") return citeLinks;
  return repoPublic === true || release !== true;
}

export function repositoryLinksIn(relative, content, repoUrl) {
  const repo = repoUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (relative.endsWith(".html")) return (String(content).match(new RegExp(`href="${repo}(?=[/"#?])`, "g")) ?? []).length;
  if (relative.endsWith(".md")) return (String(content).match(new RegExp(`\\]\\(${repo}(?=[/)#?\\s])|<${repo}(?=[/>#?])`, "g")) ?? []).length;
  return 0;
}

/**
 * Build the site. Nothing is written when a link is broken, unless `keepGoing`.
 *
 * A page the renderer refuses throws, naming the page. Under `keepGoing` it is a problem instead
 * (`{ source, href: "", reason, kind: "render" }`, first in `problems`): the page is drawn as its
 * source text (unrenderedPage), every other page and link is still checked, and `ok` is false.
 *
 * @returns {Promise<{ ok: boolean, problems: Array<{ source: string, href: string, reason: string }>,
 *   pages: any[], groups: any[], sequence: any[], missing: string[], more: any[], excluded: string[], written: boolean,
 *   repoPublic: boolean, linksWritten: number }>}
 *   `linksWritten` counts the links to the repository in the files written (repositoryLinksIn).
 */
export async function buildSite(options = {}) {
  // emit/ is imported here, not at the top of this file. Its registry discovers its emitters with
  // a top-level await, and several emitters import links.mjs and markdown.mjs. Imported at the
  // top, that discovery runs while this file's own static imports (markdown.mjs, links.mjs) are
  // still settling their registries, and on Node 18 and 22 it never settles: the process exits
  // with code 13 ("unsettled top-level await") before building anything. Node 24+ happens to
  // cope, but CI runs 22. By the time buildSite runs, every static import has settled. This is
  // the first statement, so a broken emitter module fails before the output directory is touched.
  const { emitSite } = await import("./emit/index.mjs");
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const config = {
    docsDir: path.join(repoRoot, "docs", "public-docs"),
    includes: INCLUDES,
    exclude: EXCLUDE,
    nav: NAV,
    baseUrl: "",
    repoUrl: REPO_URL,
    repoRef: DEFAULT_REPO_REF,
    keepGoing: false,
    redirects: await treeRedirects(repoRoot),
    ...options,
    repoRoot
  };
  if (!/^[\w.][\w./-]*$/.test(config.repoRef)) throw new Error(`--repo-ref ${config.repoRef} is not a branch, tag or commit name`);
  config.repoUrl = config.repoUrl.replace(/\/+$/, "");
  // Mode B from a git checkout with the default ref: repository links pin to the built commit, so
  // a `#L10-L23` range keeps pointing at the lines the page shows after the branch moves on. The
  // edit link keeps the branch (`editRef`): a host's editor commits to a branch, not to a sha. A
  // --repo-ref, even one equal to the default, is used as given.
  const editRef = config.repoRef;
  if (config.repoPublic === true && options.repoRef === undefined) config.repoRef = headCommit(repoRoot) || config.repoRef;

  const excludePatterns = config.exclude.map(globToRegExp);
  const isExcluded = (source) => excludePatterns.some((pattern) => pattern.test(source.slug) || pattern.test(source.sourcePath));
  const sources = await discoverSources(config);
  const excluded = sources.filter(isExcluded).map((source) => source.sourcePath);
  const pages = [];
  for (const source of sources.filter((candidate) => !isExcluded(candidate))) {
    const markdown = await readFile(path.join(repoRoot, source.sourcePath), "utf8");
    pages.push({
      ...source,
      markdown,
      headings: [],
      sourceUrl: `${config.repoUrl}/blob/${config.repoRef}/${source.sourcePath}`,
      editUrl: `${config.repoUrl}/edit/${editRef}/${source.sourcePath}`
    });
  }
  if (!pages.some((page) => page.slug === "index")) throw new Error(`no index page: add ${toPosix(path.relative(repoRoot, config.docsDir))}/index.md`);

  const repository = createRepositoryIndex(repoRoot);
  const citeLinks = citeLinksEnabled(config);
  const citeRef = options.repoRef ?? (headCommit(repoRoot) || config.repoRef);
  const gate = createLinkGate({ pages, excludedSources: excluded, repository, repoUrl: config.repoUrl, repoRef: config.repoRef, baseUrl: config.baseUrl, repoPublic: config.repoPublic, citeRef });
  const terms = createTermIndex(pages);
  // Each "Tested" chip says what the build's test evidence says about its test (`--evidence`,
  // docs-evidence.json from scripts/docs/evidence/collect.mjs; lib/evidence.mjs; docs spec A4.6 item 10).
  // A chip whose result was recorded at a commit other than the one the links pin says so (OME-994).
  const stamp = createStamp(resolveEvidence(config.evidence), { pinned: config.repoRef });
  const unrendered = [];
  for (const page of pages) {
    let rendered;
    try {
      rendered = renderMarkdown(page.markdown, {
        linkResolver: gate.resolverFor(page),
        sourceResolver: gate.sourceResolverFor(page),
        citeResolver: citeLinks ? gate.citeResolverFor(page) : null,
        termDefinition: terms.forPage(page),
        repoRoot,
        stamp
      });
    } catch (error) {
      if (!config.keepGoing) throw error;
      unrendered.push({ source: page.sourcePath, href: "", reason: error.message, kind: "render" });
      rendered = unrenderedPage(page.markdown, error);
    }
    const { headings, anchors = [] } = rendered;
    // Each Copy and View test source control names its block, distinct on the page (lib/control-names.mjs).
    // and every badge's explanation is visible text (blocks/_badges.mjs badgeHelp).
    const html = badgeHelp(nameControls(rendered.html, { repoUrl: config.repoUrl, repoRef: config.repoRef }));
    const title = headings.find((heading) => heading.depth === 1)?.text ?? titleCase(page.slug);
    Object.assign(page, { html, headings, anchors, title, description: firstParagraph(page.markdown) || `${title} — ${SITE_TITLE}` });
  }
  gate.checkAnchors();
  if (config.release) {
    const problems = stamp.releaseProblems({ headSha: headCommit(repoRoot) || null });
    if (problems.length > 0) {
      throw new Error(`--release: ${problems.length} Tested chip problem(s):\n${problems.map((problem) => `  ${problem.path ? `${problem.path}: ` : ""}${problem.why}`).join("\n")}`);
    }
  }

  const { groups, sequence, missing, more } = resolveNav(config.nav, pages);
  const result = {
    ok: unrendered.length === 0 && gate.problems.length === 0,
    problems: [...unrendered, ...gate.problems],
    checked: gate.stats,
    pages,
    groups,
    sequence,
    missing,
    more,
    excluded,
    written: false,
    repoPublic: config.repoPublic === true,
    citeLinks,
    citations: gate.citeStats.citations,
    citeWarnings: gate.warnings,
    linksWritten: 0
  };
  if (!result.ok && !config.keepGoing) return result;
  if (!config.out) throw new Error("buildSite needs an output directory (out)");

  assertDisposableOutput(path.resolve(config.out), repoRoot, config.docsDir);
  await rm(config.out, { recursive: true, force: true });
  await mkdir(config.out, { recursive: true });
  const builtAt = new Date().toISOString().slice(0, 10);
  const target = (relative) => path.join(config.out, ...relative.split("/"));
  await emitSite({
    out: config.out,
    repoRoot,
    config,
    pages,
    sequence,
    groups,
    shell: { groups, siteTitle: SITE_TITLE, repoUrl: config.repoUrl, builtAt },
    gate,
    result,
    async writeFile(relative, content) {
      const file = target(relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content, "utf8");
      result.linksWritten += repositoryLinksIn(relative, content, config.repoUrl);
    },
    async copyFile(from, relative) {
      const file = target(relative);
      await mkdir(path.dirname(file), { recursive: true });
      await copyFile(path.join(repoRoot, from), file);
      if (/\.(?:html|md)$/.test(relative)) result.linksWritten += repositoryLinksIn(relative, await readFile(file, "utf8"), config.repoUrl);
    }
  });
  result.written = true;
  return result;
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  runCli(process.argv.slice(2), { buildSite, repoRoot: REPO_ROOT, repoUrl: REPO_URL, repoRef: DEFAULT_REPO_REF })
    .then((code) => process.exit(code))
    .catch((error) => {
      process.stderr.write(`docs site build failed: ${error?.message ?? error}\n`);
      process.exit(1);
    });
}

export { resolveNav, slugify };
