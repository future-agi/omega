/**
 * @module gates/llms-contract
 *
 * The llms files are a contract with coding agents (A4.6 item 2, A4.10, AR-04, AR-05, A4-CR2
 * AR-24, A4-CR3.12). The gate builds the site (gates/_site.mjs) and reads what it wrote:
 *
 *   llms-missing-output   an agent output A4.6 names is not written: llms.txt, llms-full.txt,
 *                         llms-small.txt, llms-map.txt, OMEGA-RULES.md, skill.md, the three
 *                         discovery files under .well-known/, and llms-<tab>.txt plus
 *                         llms-full-<tab>.txt for every NAV tab (`<tab>` = the tab key slugged
 *                         the way headings are)
 *   llms-oversize         a size cap is exceeded: llms.txt and each section index llms-<tab>[-N].txt 50 KB,
 *                         each llms-full-<tab>[-N].txt 1.5 MB,
 *                         llms-small.txt 100 KB, llms-omega.txt 100 KB, llms-map.txt 150 KB, OMEGA-RULES.md 8 KB.
 *                         llms-full.txt above 4 MB is only noted (A4.6: "a warning")
 *   llms-page-missing     a built page has no index line in llms.txt, nor in a section index
 *                         (`llms-<tab>.txt`, or a part of one, `llms-<tab>-2.txt` …) that llms.txt
 *                         links and defers to when one line per page does not fit its cap
 *                         (emit/llms.mjs then links each section's index, or its parts, with its
 *                         page count, and lists no page)
 *   llms-page-repeated    a built page has more than one index line in llms.txt, or in the
 *                         section indexes
 *   llms-line-no-lead     no index line for the page (in llms.txt or its tab's llms-<tab>.txt)
 *                         has a lead after `: ` (what the page is for)
 *   llms-line-no-tags     no index line for the page ends in a `[tag]` (type, evidence, requires …)
 *   llms-stub-listed      llms.txt lists a `status=stub` page (a stub is left out of every llms file)
 *   llms-retired-misplaced a `status=retired` page listed outside `## Retired`, or another page in it
 *   llms-link-unresolved  a link in an llms file (or OMEGA-RULES.md) that points into the site
 *                         names no built file
 *   llms-anchor-unresolved a link's `#anchor` is not a link target on the page it names: a heading,
 *                         or a raw `<a id>` or `<span id>` anchor. Each link resolves against the
 *                         page it names, whichever llms file or full-text part holds its block.
 *                         A link to the site root (`<base>/#x`, `./#x`) names the home page; a
 *                         bare `#x` names the page whose full-text block holds it.
 *                         The one finding that is an error: it fails the default check too
 *                         (OME-1058)
 *   llms-forbidden-page   a page built from `_templates/`, `_agents/`, an AGENTS.md or a
 *                         CLAUDE.md appears in an llms file
 *   discovery-shape       a discovery file is not the shape A4-CR3.12 pins (skills index,
 *                         agent-skills index, ai-catalog)
 *
 * An index line is `- [Title](<page>.md): <lead> [tag] [tag]`, in any `##` section except
 * `## Instructions for coding agents` (whose rule lines link pages too, and are not the index).
 * Findings about one page are reported on its source; findings about an output as a whole on
 * the emitter that writes it. Every finding but llms-anchor-unresolved is a warning (A4 rule
 * E13.8): it reports on a default run and fails `--release`.
 */

import { slugify } from "../../../docs/public-docs/site/lib/slug.mjs";
import { fencedLines } from "./_fidelity.mjs";
import { siteOrReport, siteTarget } from "./_site.mjs";

const NAME = "llms-contract";
const KB = 1024;
const MB = 1024 * KB;
const LLMS_EMITTER = "docs/public-docs/site/emit/llms.mjs";
const EMIT_INDEX = "docs/public-docs/site/emit/index.mjs";
const INSTRUCTIONS = /^instructions for coding agents$/i;
const FORBIDDEN_SOURCE = /(?:^|\/)(?:_templates|_agents)\/|(?:^|\/)(?:AGENTS|CLAUDE)\.md$/;
const INDEX_LINE = /^- \[((?:[^\]\\]|\\.)+)\]\((\S+?)\)(?::\s*(.*))?$/;
const TAGS = /(?:^|\s)(\[[^[\]]+\](?:\s+\[[^[\]]+\])*)\s*$/;
/** Per-section index files (`llms-<tab>.txt`, `llms-<tab>-2.txt` …); not the full text, the small file, the map or the Omega file. */
export const SECTION_INDEX = /^llms-(?!(?:small|map|omega)\.txt$|full[-.])[^/\s]+\.txt$/;
export const AGENT_SKILLS_SCHEMA = "https://schemas.agentskills.io/discovery/0.2.0/schema.json";

const warn = (key) => ({ key, severity: "warning" });
const bytes = (text) => Buffer.byteLength(text, "utf8");
const size = (count) => (count >= MB ? `${(count / MB).toFixed(2)} MB` : `${(count / KB).toFixed(1)} KB`);

/** The outputs A4.6 names, with their caps (bytes) and the emitter a missing one is reported on. */
export function expectedOutputs(tabs) {
  const out = [
    { path: "llms.txt", cap: 50 * KB, at: LLMS_EMITTER },
    { path: "llms-full.txt", note: 4 * MB, at: LLMS_EMITTER },
    { path: "llms-small.txt", cap: 100 * KB, at: LLMS_EMITTER },
    { path: "llms-omega.txt", cap: 100 * KB, at: LLMS_EMITTER },
    { path: "llms-map.txt", cap: 150 * KB, at: LLMS_EMITTER },
    { path: "OMEGA-RULES.md", cap: 8 * KB, at: EMIT_INDEX },
    { path: "skill.md", at: EMIT_INDEX },
    { path: ".well-known/skills/index.json", at: EMIT_INDEX },
    { path: ".well-known/agent-skills/index.json", at: EMIT_INDEX },
    { path: ".well-known/ai-catalog.json", at: EMIT_INDEX }
  ];
  for (const tab of tabs) {
    out.push({ path: `llms-${slugify(tab)}.txt`, at: LLMS_EMITTER });
    out.push({ path: `llms-full-${slugify(tab)}.txt`, cap: 1.5 * MB, at: LLMS_EMITTER });
  }
  return out;
}

/** llms.txt index lines: `{ line, section, title, href, lead, tags }`, instruction sections skipped. */
export function indexLines(text) {
  const out = [];
  let section = "";
  text.split("\n").forEach((line, index) => {
    const heading = /^##\s+(.*?)\s*$/.exec(line);
    if (heading) {
      section = heading[1];
      return;
    }
    if (INSTRUCTIONS.test(section)) return;
    const match = INDEX_LINE.exec(line);
    if (!match) return;
    const rest = (match[3] ?? "").trim();
    const tags = TAGS.exec(rest);
    const lead = (tags ? rest.slice(0, tags.index) : rest).trim();
    out.push({ line: index, section, title: match[1], href: match[2], lead, tags: tags ? tags[1].trim() : "" });
  });
  return out;
}

/**
 * The section index files (`llms-<tab>.txt`, `llms-<tab>-2.txt` …) a reader of llms.txt reaches:
 * the ones its prose links (fenced lines and inline code are not links a reader follows).
 */
export function linkedSectionIndexes(text, baseUrl) {
  const out = new Set();
  const { lines, fenced } = fencedLines(text ?? "");
  lines.forEach((line, number) => {
    if (fenced[number]) return;
    const prose = line.replace(/(`+)(.+?)\1(?!`)/g, (span) => " ".repeat(span.length));
    for (const match of prose.matchAll(/\]\(\s*<?([^)\s>]+)>?[^)]*\)/g)) {
      const target = siteTarget(match[1], "llms.txt", baseUrl);
      if (target && SECTION_INDEX.test(target.path)) out.add(target.path);
    }
  });
  return out;
}

const isString = (value) => typeof value === "string" && value.trim() !== "";

/** Problems with one discovery file's shape: `[pointer message]` (A4-CR3.12). */
export function discoveryProblems(file, text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return [`is not JSON (${error.message})`];
  }
  const problems = [];
  const need = (condition, message) => condition || problems.push(message);
  if (file === ".well-known/skills/index.json") {
    need(Array.isArray(data?.skills), "`skills` must be an array");
    (Array.isArray(data?.skills) ? data.skills : []).forEach((skill, index) => {
      need(isString(skill?.name) && isString(skill?.description), `skills[${index}] needs a name and a description`);
      need(Array.isArray(skill?.files) && skill.files.length > 0 && skill.files.every(isString), `skills[${index}].files must list at least one file`);
    });
  } else if (file === ".well-known/agent-skills/index.json") {
    need(data?.$schema === AGENT_SKILLS_SCHEMA, `\`$schema\` must be ${AGENT_SKILLS_SCHEMA}`);
    need(Array.isArray(data?.skills), "`skills` must be an array");
    (Array.isArray(data?.skills) ? data.skills : []).forEach((skill, index) => {
      need(["name", "type", "description", "url"].every((key) => isString(skill?.[key])), `skills[${index}] needs name, type, description and url`);
      need(/^sha256:[0-9a-f]{64}$/.test(skill?.digest ?? ""), `skills[${index}].digest must be sha256:<64 hex>`);
    });
  } else if (file === ".well-known/ai-catalog.json") {
    need(data?.specVersion === "1.0", '`specVersion` must be "1.0"');
    need(["displayName", "identifier", "documentationUrl"].every((key) => isString(data?.host?.[key])), "`host` needs displayName, identifier and documentationUrl");
    need(Array.isArray(data?.entries) && data.entries.length > 0, "`entries` must be a non-empty array");
    (Array.isArray(data?.entries) ? data.entries : []).forEach((entry, index) => {
      need(["identifier", "displayName", "type", "url", "description"].every((key) => isString(entry?.[key])), `entries[${index}] needs identifier, displayName, type, url and description`);
      need(Array.isArray(entry?.tags) && entry.tags.every(isString), `entries[${index}].tags must be an array of strings`);
      need(Array.isArray(entry?.representativeQueries) && entry.representativeQueries.filter(isString).length >= 2, `entries[${index}] needs at least 2 representativeQueries`);
    });
  }
  return problems;
}

/** `id`s of `<a>` and `<span>` elements in rendered HTML (escaped markup in code is text, not an element). */
const RAW_TARGET = /<(?:a|span)(?=[\s>])[^>]*?\sid\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
export function rawTargets(html) {
  return [...String(html ?? "").matchAll(RAW_TARGET)].map((match) => match[1] ?? match[2]);
}

/**
 * Link targets per built page, for anchor checks: its heading ids, the raw anchors the renderer
 * collected, and every `<a id>` / `<span id>` in its rendered article.
 */
function anchorIndex(site) {
  return new Map(
    site.pages.map((page) => [page.slug, new Set([...(page.headings ?? []).map((heading) => heading.id), ...(page.anchors ?? []), ...rawTargets(page.article)])])
  );
}

/** Check every Markdown link in one llms file (fenced lines skipped). */
function checkLinks(site, file, text, report, anchors, sourceOf) {
  const { lines, fenced } = fencedLines(text);
  const written = new Set(site.files);
  let owner = null;
  lines.forEach((line, index) => {
    if (fenced[index]) return;
    const url = /^URL:\s*(\S+)/.exec(line);
    if (url) {
      const target = siteTarget(url[1], file, site.baseUrl);
      owner = target ? site.bySlug.get(target.path.replace(/\.md$/, "")) ?? null : null;
      return;
    }
    const prose = line.replace(/(`+)(.+?)\1(?!`)/g, (span) => " ".repeat(span.length));
    for (const match of prose.matchAll(/\]\(\s*<?([^)\s>]+)>?[^)]*\)/g)) {
      const target = siteTarget(match[1], file, site.baseUrl);
      if (!target) continue;
      const where = owner?.sourcePath ?? sourceOf(file);
      if (target.path === "" || target.path === ".") {
        // A bare `#x` names the page whose block holds it (an llms-full part's `URL:` line); a link
        // to the site root (`<base>/#x`, `./#x`) names the home page (OME-1058).
        const page = match[1].startsWith("#") ? owner : site.bySlug.get("index");
        if (target.anchor && page && !anchors.get(page.slug)?.has(target.anchor)) {
          report(where, 0, "llms-anchor-unresolved", `${file} links \`${match[1]}\`, and #${target.anchor} is not a heading or anchor on ${page.slug}`, { key: `${file}->${page.slug}.md#${target.anchor}` });
        }
        continue;
      }
      if (!written.has(target.path)) {
        report(where, 0, "llms-link-unresolved", `${file} links \`${match[1]}\`, which the build did not write`, warn(`${file}->${target.path}`));
        continue;
      }
      const page = site.bySlug.get(target.path.replace(/\.(?:md|html)$/, ""));
      if (target.anchor && page && !anchors.get(page.slug)?.has(target.anchor)) {
        // An error, not a warning: an agent that follows the link lands on no section (OME-1058).
        report(where, 0, "llms-anchor-unresolved", `${file} links \`${match[1]}\`, and #${target.anchor} is not a heading or anchor on ${page.slug}`, { key: `${file}->${target.path}#${target.anchor}` });
      }
    }
  });
}

/**
 * Each listed page's lead and tags. llms.txt may list a page by title only when the leads of every
 * page do not fit its 50 KB (the builder then says so and gives each tab's index in
 * `llms-<tab>.txt`), so a page passes when any of its index lines, in llms.txt or its tab's
 * index, carries a lead, and any carries tags.
 */
function checkLeads(site, report) {
  const found = new Map();
  for (const file of ["llms.txt", ...site.files.filter((name) => SECTION_INDEX.test(name)).sort()]) {
    for (const entry of indexLines(site.file(file) ?? "")) {
      const target = siteTarget(entry.href, file, site.baseUrl);
      const page = target && /\.md$/.test(target.path) ? site.bySlug.get(target.path.replace(/\.md$/, "")) : null;
      if (!page) continue;
      const state = found.get(page.slug) ?? { lead: false, tags: false };
      found.set(page.slug, { lead: state.lead || entry.lead !== "", tags: state.tags || entry.tags !== "" });
    }
  }
  for (const [slug, state] of found) {
    const page = site.bySlug.get(slug);
    if (!state.lead) report(page.sourcePath, 0, "llms-line-no-lead", `no llms index line for ${slug} has a lead: say what the page is for ("Use when …")`, warn("lead"));
    if (!state.tags) report(page.sourcePath, 0, "llms-line-no-tags", `no llms index line for ${slug} has tags ([type] [evidence] [requires] [applies-to])`, warn("tags"));
  }
}

/**
 * Every llms-contract finding for one built site (the model gates/_site.mjs returns). Exported so
 * a test can hand it a site the current builder cannot write yet.
 */
export function checkLlms(site, context, report) {
  const tabs = [...new Set(site.groups.map((group) => group.tab).filter(Boolean))];
  const outputs = expectedOutputs(tabs);
  for (const output of outputs) {
    const text = site.file(output.path);
    if (text === null) {
      report(output.at, 0, "llms-missing-output", `the build writes no ${output.path} (A4.6)`, warn(output.path));
      continue;
    }
    const count = bytes(text);
    if (output.cap && count > output.cap) report(output.at, 0, "llms-oversize", `${output.path} is ${size(count)}; its cap is ${size(output.cap)} (A4.6)`, warn(output.path));
    if (output.note && count > output.note) context.note(`${output.path} is ${size(count)}, above ${size(output.note)} (A4.6 warns; agents should read the per-tab bundles)`);
    if (output.path.startsWith(".well-known/")) {
      for (const problem of discoveryProblems(output.path, text)) report(output.at, 0, "discovery-shape", `${output.path}: ${problem}`, warn(`${output.path}: ${problem}`));
    }
  }

  // A section's full text may continue in parts (`llms-full-<tab>-2.txt`); each part has the cap too.
  const capped = new Set(outputs.map((output) => output.path));
  for (const file of site.files.filter((name) => /^llms-full-.+\.txt$/.test(name) && !capped.has(name))) {
    const count = bytes(site.file(file) ?? "");
    if (count > 1.5 * MB) report(LLMS_EMITTER, 0, "llms-oversize", `${file} is ${size(count)}; its cap is ${size(1.5 * MB)} (A4.6)`, warn(file));
  }
  // A section's index, and each part of one, has the llms.txt cap (a larger section is split into parts).
  for (const file of site.files.filter((name) => SECTION_INDEX.test(name))) {
    const count = bytes(site.file(file) ?? "");
    if (count > 50 * KB) report(LLMS_EMITTER, 0, "llms-oversize", `${file} is ${size(count)}; its cap is ${size(50 * KB)} (A4.6)`, warn(file));
  }

  const sourceMeta = (page) => context.pageByFile?.get(page.sourcePath)?.meta?.values ?? {};
  const index = site.file("llms.txt");
  if (index !== null) {
    const seen = new Map();
    for (const entry of indexLines(index)) {
      const target = siteTarget(entry.href, "llms.txt", site.baseUrl);
      const page = target && /\.md$/.test(target.path) ? site.bySlug.get(target.path.replace(/\.md$/, "")) : null;
      if (!page) {
        report(LLMS_EMITTER, 0, "llms-link-unresolved", `llms.txt lists \`${entry.href}\`, which is not a built page's twin`, warn(`llms.txt->${entry.href}`));
        continue;
      }
      seen.set(page.slug, (seen.get(page.slug) ?? 0) + 1);
      if (seen.get(page.slug) > 1) continue;
      const retired = sourceMeta(page).status === "retired";
      if (sourceMeta(page).status === "stub") report(page.sourcePath, 0, "llms-stub-listed", `llms.txt lists ${page.slug}, a status=stub page that is still being written`, warn("stub"));
      if (retired !== /^retired$/i.test(entry.section)) {
        report(page.sourcePath, 0, "llms-retired-misplaced", retired ? `${page.slug} is retired but llms.txt lists it under "${entry.section}", not "## Retired"` : `${page.slug} is listed under "## Retired" but is not status=retired`, warn("retired"));
      }
    }
    // A page llms.txt leaves to its section's index is listed there (once across the section indexes),
    // in a section index llms.txt links: a part no link reaches lists its pages for no reader.
    // Links in code (fenced, or inline) are not links a reader follows.
    const linked = linkedSectionIndexes(index, site.baseUrl);
    // Repeats count across every section index; a listing counts as present only in one llms.txt links.
    const inSections = new Map();
    const inLinked = new Set();
    for (const file of site.files.filter((name) => SECTION_INDEX.test(name))) {
      for (const entry of indexLines(site.file(file) ?? "")) {
        const target = siteTarget(entry.href, file, site.baseUrl);
        const page = target && /\.md$/.test(target.path) ? site.bySlug.get(target.path.replace(/\.md$/, "")) : null;
        if (!page) continue;
        inSections.set(page.slug, (inSections.get(page.slug) ?? 0) + 1);
        if (linked.has(file)) inLinked.add(page.slug);
      }
    }
    for (const page of site.pages) {
      const count = seen.get(page.slug) ?? 0;
      const sectioned = inSections.get(page.slug) ?? 0;
      const reached = count > 0 || inLinked.has(page.slug);
      if (!reached && sourceMeta(page).status === "stub") continue; // a stub is left out on purpose
      if (!reached) report(page.sourcePath, 0, "llms-page-missing", `neither llms.txt nor a section index it links (llms-<tab>[-N].txt) lists ${page.slug}`, warn("llms.txt"));
      if (count > 1) report(page.sourcePath, 0, "llms-page-repeated", `llms.txt lists ${page.slug} ${count} times; list each page once`, warn("llms.txt"));
      if (sectioned > 1) report(page.sourcePath, 0, "llms-page-repeated", `the section indexes list ${page.slug} ${sectioned} times; list each page once`, warn("llms-<tab>.txt"));
    }
    checkLeads(site, report);
  }

  const agentFiles = site.files.filter((file) => /^llms[\w-]*\.txt$/.test(file) || file === "OMEGA-RULES.md").sort();
  const anchors = anchorIndex(site);
  const sourceOf = (file) => (file === "OMEGA-RULES.md" || file === "skill.md" ? EMIT_INDEX : LLMS_EMITTER);
  for (const file of agentFiles) {
    const text = site.file(file);
    if (text !== null) checkLinks(site, file, text, report, anchors, sourceOf);
  }
  for (const page of site.pages) {
    if (FORBIDDEN_SOURCE.test(page.sourcePath)) {
      report(page.sourcePath, 0, "llms-forbidden-page", `${page.sourcePath} is contributor or agent-instruction material; it must not be built or listed in the llms files (A4.9, site/exclude.mjs)`, warn(page.sourcePath));
    }
  }
}

export const gate = {
  name: NAME,
  description: "llms.txt, the llms bundles, OMEGA-RULES.md and the discovery files exist, stay under their caps, list every page once with a lead and tags, and link only built pages",
  async check(context, report) {
    const site = await siteOrReport(context, report, NAME);
    if (site) checkLlms(site, context, report);
  }
};
