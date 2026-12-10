/**
 * @module gates/_site
 *
 * The built site, for the gates that check what the build writes rather than what the pages say
 * (A4.10: md-fidelity, llms-contract, orphans, public-links; agent-rules reads OMEGA-RULES.md).
 * A helper, not a gate: the leading `_` keeps it out of discovery.
 *
 * `builtSite(context)` builds the checked tree once per gate run (memoized on the context), with
 * the site builder of THIS repository (`docs/public-docs/site/build.mjs`, imported when first
 * needed, never at load: its registries discover their modules with a top-level await, which
 * must not run inside another module's static imports on Node 22). Then it reads every output a
 * gate needs into memory and deletes the output directory, so nothing is left in the temp dir.
 *
 *   - Pages, NAV and EXCLUDE: this repository's own when the checked tree is this repository;
 *     for another tree (a test fixture), its `site/build.mjs` literals `NAV` and `EXCLUDE` when
 *     it has them, else this repository's, and the INCLUDES the runner already read.
 *   - `baseUrl` is absolute (BASE_URL), so the build writes every output, `sitemap.xml` included.
 *   - `keepGoing`: a broken link does not stop the build. The link gate is `docs:site`'s job.
 *   - `repoPublic`: from OMEGA_DOCS_REPO_PUBLIC (`1` or `true`). The release workflow sets it
 *     only when `gh repo view … --json visibility` prints PUBLIC (A4-CR3.6: no gate makes a
 *     network call). Builders that do not read the flag yet ignore it.
 *
 * A build that throws (a page another packet is half-way through, a directive the renderer
 * refuses) gives `{ ok: false, error }`; each gate then reports one warning-severity
 * `site-unbuilt` finding, so a development run still passes and `--release` does not.
 *
 * The model:
 *   { ok, baseUrl, repoUrl, repoRef, repoPublic,
 *     pages: [{ slug, sourcePath, title, headings: [{ depth, text, id }], anchors (raw `<a id>` targets), article, html, twin }],
 *     bySlug, bySource, groups (sidebar groups with their `tab`), more (slugs under "More"),
 *     excluded (source paths), file(relative) -> text | null, files (every path written),
 *     said (what the builder wrote to stderr, as lines; noted once per run) }
 * `article` is the rendered Markdown (the `<article>` body), `html` the whole page file, `twin`
 * the `<slug>.md` file. `file()` holds every output except `assets/` and the `search/` shards.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readArrayExport } from "./_runner.mjs";

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const BUILDER = path.join(TOOL_ROOT, "docs/public-docs/site/build.mjs");
export const BASE_URL = "https://docs.invalid";
/** The repository host the builder links to by default (build.mjs REPO_URL; the gates build with it). */
export const REPO_URL = "https://github.com/future-agi/omega";
export const REPO_PUBLIC_ENV = "OMEGA_DOCS_REPO_PUBLIC";

const cache = new WeakMap();

/** Whether the run was told the repository is public (A4-CR3.6: the flag only, no probe). */
export function repoPublicFlag(env = process.env) {
  return /^(?:1|true|yes)$/i.test(String(env[REPO_PUBLIC_ENV] ?? ""));
}

/** Every file under `directory` (dot-directories included), `/`-separated and relative. */
function listFiles(directory, relative = "") {
  const out = [];
  for (const entry of readdirSync(path.join(directory, relative), { withFileTypes: true })) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(directory, child));
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

const TEXT_OUTPUT = /\.(?:html|md|txt|xml|json|atom)$/;
const SKIPPED_OUTPUT = /^(?:assets|search)\//;

/** The site config for the checked tree: this repository's, or the fixture's literals. */
function treeConfig(context, builder) {
  if (path.resolve(context.root) === TOOL_ROOT) return {};
  const source = context.readText?.("docs/public-docs/site/build.mjs") ?? "";
  let nav = null;
  let exclude = null;
  try {
    nav = readArrayExport(source, "NAV");
    exclude = readArrayExport(source, "EXCLUDE");
  } catch {
    // an unreadable literal: fall back to this repository's
  }
  return { includes: context.site?.includes ?? builder.INCLUDES, nav: nav ?? builder.NAV, exclude: exclude ?? builder.EXCLUDE };
}

async function build(context) {
  const repoPublic = repoPublicFlag();
  let out = null;
  // The builder's own warnings (an llms file over its cap, a shallow clone) go to stderr; the
  // gates report those findings themselves, so the messages become one note instead.
  const said = [];
  const stderrWrite = process.stderr.write;
  process.stderr.write = function capture(chunk, ...rest) {
    said.push(String(chunk));
    rest.find((argument) => typeof argument === "function")?.();
    return true;
  };
  try {
    const builder = await import(pathToFileURL(BUILDER).href);
    out = mkdtempSync(path.join(tmpdir(), "omega-docs-gates-site-"));
    const result = await builder.buildSite({
      repoRoot: path.resolve(context.root),
      ...treeConfig(context, builder),
      out,
      baseUrl: BASE_URL,
      keepGoing: true,
      repoPublic
    });
    if (!result.written) return { ok: false, error: "the build wrote nothing" };
    const files = new Map();
    const written = listFiles(out);
    for (const file of written) {
      if (SKIPPED_OUTPUT.test(file) || !(TEXT_OUTPUT.test(file) || file.startsWith(".well-known/"))) continue;
      files.set(file, readFileSync(path.join(out, file), "utf8"));
    }
    const pages = result.sequence.map((page) => ({
      slug: page.slug,
      sourcePath: page.sourcePath,
      title: page.title,
      headings: page.headings ?? [],
      anchors: page.anchors ?? [],
      article: page.html ?? "",
      html: files.get(`${page.slug}.html`) ?? "",
      twin: files.get(`${page.slug}.md`) ?? null
    }));
    return {
      ok: true,
      baseUrl: BASE_URL,
      repoUrl: REPO_URL,
      repoRef: "dev",
      repoPublic,
      pages,
      bySlug: new Map(pages.map((page) => [page.slug, page])),
      bySource: new Map(pages.map((page) => [page.sourcePath, page])),
      groups: result.groups.map((group) => ({ title: group.title, tab: group.tab ?? null })),
      more: result.more.map((page) => page.slug),
      excluded: result.excluded ?? [],
      files: written,
      file: (relative) => files.get(relative) ?? null,
      said: said.join("").split("\n").filter(Boolean)
    };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).split("\n")[0] };
  } finally {
    process.stderr.write = stderrWrite;
    if (out) rmSync(out, { recursive: true, force: true });
  }
}

/** The built site of the checked tree, built at most once per gate run. */
export function builtSite(context) {
  if (!cache.has(context)) cache.set(context, build(context));
  return cache.get(context);
}

/**
 * The site, or null after reporting why a gate cannot check it. A tree with no docs (no
 * `docs/public-docs/index.md`) is noted and skipped; a tree whose build throws gets one
 * warning-severity finding, so `--release` cannot pass with the gate unable to look.
 */
export async function siteOrReport(context, report, gateName) {
  if (!context.isFile("docs/public-docs/index.md")) {
    context.note?.(`${gateName}: docs/public-docs/index.md does not exist, so there is no site to check`);
    return null;
  }
  const site = await builtSite(context);
  if (site.ok) {
    if (site.said.length > 0 && !site.noted) {
      site.noted = true;
      context.note?.(`the site build said: ${site.said.join(" | ")}`);
    }
    return site;
  }
  context.note?.(`${gateName}: the site did not build (${site.error}), so the gate checked nothing`);
  report("docs/public-docs/site/build.mjs", 0, "site-unbuilt", `${gateName} could not build the site to check it: ${site.error}`, { key: "site-unbuilt", severity: "warning" });
  return null;
}

/** Built pages the run checks: every page on a full run, else those whose source was selected. */
export function pagesInScope(context, site) {
  if (context.full) return site.pages;
  const chosen = new Set(context.pages.map((page) => page.file));
  return site.pages.filter((page) => chosen.has(page.sourcePath));
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** HTML entities decoded (named ones the renderer writes, and numeric ones). */
export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
    if (name[0] === "#") return String.fromCodePoint(name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
    return ENTITIES[name.toLowerCase()] ?? match;
  });
}

/** The text of an HTML fragment: tags removed, entities decoded, whitespace collapsed. */
export function htmlText(html) {
  return decodeEntities(html.replace(/<svg\b[\s\S]*?<\/svg>/gi, " ").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** Every `<a href>` in an HTML page: `{ href, text, attributes }` (href entity-decoded). */
export function anchors(html) {
  const out = [];
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const href = /\bhref="([^"]*)"/i.exec(match[1]);
    if (href) out.push({ href: decodeEntities(href[1]), text: htmlText(match[2]), attributes: match[1] });
  }
  return out;
}

/**
 * A link written in an output file at `fromPath` (a path from the site root), as a path from the
 * site root and an anchor: `{ path, anchor }`, or null when it leaves the site (another host, a
 * scheme, the repository).
 */
export function siteTarget(href, fromPath, baseUrl = BASE_URL) {
  let rest = href;
  if (baseUrl && rest.startsWith(`${baseUrl}/`)) rest = rest.slice(baseUrl.length + 1);
  else if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(rest)) return null;
  else rest = path.posix.join(path.posix.dirname(fromPath), rest);
  const hashAt = rest.indexOf("#");
  const pathPart = (hashAt >= 0 ? rest.slice(0, hashAt) : rest).split("?")[0];
  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    // keep it as written
  }
  return { path: path.posix.normalize(decoded).replace(/^\.\//, ""), anchor: hashAt >= 0 ? rest.slice(hashAt + 1) : "" };
}
