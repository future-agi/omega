/**
 * @module gates/orphans
 *
 * No page is built and then left where no reader or agent finds it, and no source is written and
 * then omitted from the build (A4.10, QA-03; A4.11 for the synonyms file). The gate builds the
 * site (gates/_site.mjs) and checks each built page against every index a reader or agent uses:
 *
 *   orphan-not-in-nav      the page matches no NAV entry, so it lands under "More"
 *   orphan-not-in-sitemap  sitemap.xml has no <loc> for the page (the gate builds with an
 *                          absolute base URL to produce the sitemap)
 *   orphan-not-in-llms     neither llms.txt nor a section index it links outside code
 *                          (`llms-<tab>.txt`, or a part of one) lists the page's Markdown twin
 *   orphan-not-in-search   search-index.json has no entry for the page
 *   orphan-source-unbuilt  a `.md` file under docs/public-docs/ that no page is built from and
 *                          that no exclusion names. Excluded by rule: directories starting with
 *                          `_` or `.` (the builder skips them: `_assets`, `_agents`, `_templates`),
 *                          the builder's exclusion rule (site/exclude.mjs: `AGENTS.md` and
 *                          `CLAUDE.md`, A4.9), and every
 *                          source the build reports as excluded (EXCLUDE in build.mjs). The
 *                          builder builds every other source today, so this is the net for a
 *                          future discovery rule that drops a page without saying so
 *   synonym-target-missing a target in scripts/docs/search-synonyms.json (B9) names no built
 *                          page, or an anchor that is not a heading on it. A target is any
 *                          string value of the form `<slug>[.html|.md]#<anchor>`
 *
 * Every finding is a warning (A4 rule E13.8). Keys: nav, sitemap, llms, search, the unbuilt
 * path, the synonym target.
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { globToRegExp } from "../../../docs/public-docs/site/pages.mjs";
import { fencedLines } from "./_fidelity.mjs";
import { indexLines, linkedSectionIndexes } from "./llms-contract.mjs";
import { readArrayExport } from "./_runner.mjs";
import { pagesInScope, siteOrReport, siteTarget } from "./_site.mjs";

const NAME = "orphans";
export const SYNONYMS_FILE = "scripts/docs/search-synonyms.json";
const EXCLUDED_NAMES = new Set(["AGENTS.md", "CLAUDE.md"]);
const EXCLUDE_MODULE = fileURLToPath(new URL("../../../docs/public-docs/site/exclude.mjs", import.meta.url));

/** The builder's own exclusion rule (site/exclude.mjs, B8) when it exists, else the A4.9 file names. */
async function excludedByRule() {
  if (existsSync(EXCLUDE_MODULE)) {
    try {
      const module = await import(pathToFileURL(EXCLUDE_MODULE).href);
      if (typeof module.isExcludedSource === "function") return (file) => module.isExcludedSource(file) || EXCLUDED_NAMES.has(path.posix.basename(file));
    } catch {
      // an exclusion module that does not load: the file-name rule below still holds
    }
  }
  return (file) => EXCLUDED_NAMES.has(path.posix.basename(file));
}
const warn = (key) => ({ key, severity: "warning" });

/** Every `.md` under docs/public-docs/ the builder would walk (no `_`/`.` directories, no node_modules). */
export function docSources(root, relative = "docs/public-docs") {
  let entries;
  try {
    entries = readdirSync(path.join(root, relative), { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!/^[._]/.test(entry.name) && entry.name !== "node_modules") out.push(...docSources(root, child));
    } else if (entry.isFile() && entry.name.endsWith(".md")) out.push(child);
  }
  return out;
}

/** `<slug>[.html|.md]#<anchor>` strings anywhere in a JSON value, with the JSON path to each. */
export function synonymTargets(value, at = "$") {
  if (typeof value === "string") return /^[\w][\w./-]*#[\w-]+$/.test(value) ? [{ at, target: value }] : [];
  if (Array.isArray(value)) return value.flatMap((item, index) => synonymTargets(item, `${at}[${index}]`));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => synonymTargets(item, `${at}.${key}`));
  return [];
}

/** Markdown twins listed (outside fences) in llms.txt or in section indexes it links outside code. */
function llmsListings(site, index) {
  const listed = new Set();
  if (index === null) return listed;

  // Section indexes llms.txt links outside code (llms-contract.mjs, OME-1058).
  const linked = linkedSectionIndexes(index, site.baseUrl);
  for (const file of ["llms.txt", ...linked]) {
    const text = file === "llms.txt" ? index : site.file(file);
    // A page line inside a fence is an example, not a listing: fenced lines are blanked first.
    const scan = fencedLines(text ?? "");
    const prose = scan.lines.map((line, number) => (scan.fenced[number] ? "" : line)).join("\n");
    for (const entry of indexLines(prose)) {
      const target = siteTarget(entry.href, file, site.baseUrl);
      if (target) listed.add(target.path);
    }
  }
  return listed;
}

/**
 * Where each built page is missing from the indexes readers and agents use: `of(page)` gives
 * `[{ code, key, message }]`; `sitemap` is false when the build wrote no sitemap.xml at all.
 */
export function indexGaps(site) {
  const more = new Set(site.more);
  const sitemap = site.file("sitemap.xml");
  const locs = new Set([...(sitemap ?? "").matchAll(/<loc>([^<]*)<\/loc>/g)].map((match) => match[1].replace(/&amp;/g, "&")));
  const llms = site.file("llms.txt");
  const listed = llmsListings(site, llms);
  let search = [];
  try {
    search = JSON.parse(site.file("search-index.json") ?? "[]");
  } catch {
    search = [];
  }
  const searched = new Set(search.map((entry) => String(entry.u ?? "").split("#")[0]));
  const of = (page) => {
    const gaps = [];
    if (more.has(page.slug)) gaps.push({ code: "orphan-not-in-nav", key: "nav", message: `${page.slug} matches no NAV entry, so the sidebar lists it under "More"` });
    if (sitemap !== null && !locs.has(`${site.baseUrl}/${page.slug.split("/").map(encodeURIComponent).join("/")}.html`)) {
      gaps.push({ code: "orphan-not-in-sitemap", key: "sitemap", message: `sitemap.xml does not list ${page.slug}` });
    }
    if (llms !== null && !listed.has(`${page.slug}.md`)) gaps.push({ code: "orphan-not-in-llms", key: "llms", message: `neither llms.txt nor a section index it links lists ${page.slug}.md` });
    if (!searched.has(`${page.slug}.html`)) gaps.push({ code: "orphan-not-in-search", key: "search", message: `the search index has no entry for ${page.slug}` });
    return gaps;
  };
  return { sitemap: sitemap !== null, of };
}

/**
 * Sources that build no page and that no exclusion names. `files` are the sources on disk
 * (docSources), `built` the sources pages were built from, `excluded` the sources the build
 * reports as excluded, `patterns` EXCLUDE's globs and `ruledOut(file)` the builder's own rule.
 */
export function unbuiltSources({ files, built, excluded = new Set(), patterns = [], ruledOut = () => false }) {
  return files.filter((file) => !built.has(file) && !excluded.has(file) && !ruledOut(file) && !patterns.some((pattern) => pattern.test(file)));
}

/** Globs of the tree's EXCLUDE literal (this repository's build.mjs, or a fixture's). */
function excludePatterns(context) {
  try {
    return (readArrayExport(context.readText("docs/public-docs/site/build.mjs") ?? "", "EXCLUDE") ?? []).map(globToRegExp);
  } catch {
    return [];
  }
}

function checkSynonyms(context, site, report) {
  const text = context.readText(SYNONYMS_FILE);
  if (text === null) return;
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    report(SYNONYMS_FILE, 0, "synonym-target-missing", `${SYNONYMS_FILE} is not JSON (${error.message})`, warn("json"));
    return;
  }
  const lines = text.split("\n");
  for (const { at, target } of synonymTargets(data)) {
    const [page, anchor] = target.split("#");
    const built = site.bySlug.get(page.replace(/\.(?:html|md)$/, ""));
    const line = Math.max(0, lines.findIndex((candidate) => candidate.includes(JSON.stringify(target))));
    if (!built) report(SYNONYMS_FILE, line, "synonym-target-missing", `${at} = ${target}: no built page ${page}`, warn(target));
    else if (!built.headings.some((heading) => heading.id === anchor)) report(SYNONYMS_FILE, line, "synonym-target-missing", `${at} = ${target}: #${anchor} is not a heading on ${built.slug}`, warn(target));
  }
}

export const gate = {
  name: NAME,
  description: "every built page is in NAV, sitemap.xml, the llms indexes and the search index, and every docs source is built or excluded",
  async check(context, report) {
    const site = await siteOrReport(context, report, NAME);
    if (!site) return;
    const gaps = indexGaps(site);
    if (!gaps.sitemap) report("docs/public-docs/site/emit/sitemap.mjs", 0, "orphan-not-in-sitemap", "the build wrote no sitemap.xml under an absolute --base-url", warn("sitemap.xml"));
    for (const page of pagesInScope(context, site)) {
      for (const gap of gaps.of(page)) report(page.sourcePath, 0, gap.code, gap.message, warn(gap.key));
    }

    const checked = context.full ? null : new Set(context.pages.map((page) => page.file));
    const unbuilt = unbuiltSources({
      files: docSources(context.root),
      built: new Set(site.pages.map((page) => page.sourcePath)),
      excluded: new Set(site.excluded),
      patterns: excludePatterns(context),
      ruledOut: await excludedByRule()
    });
    for (const file of unbuilt) {
      if (checked && !checked.has(file)) continue;
      report(file, 0, "orphan-source-unbuilt", `${file} is under docs/public-docs/ but builds no page and no exclusion names it; build it, delete it, or add it to EXCLUDE`, warn(file));
    }
    if (context.full) checkSynonyms(context, site, report);
  }
};
