/**
 * @module emit/llms
 *
 * The llms tree (the llmstxt.org convention, docs spec A4.6 item 2), for coding agents.
 * A "section" is a top-level NAV tab, or a sidebar group when NAV has no tabs
 * (emit/_agent.mjs). Links to twins and llms files are absolute when `--base-url` is
 * absolute and otherwise relative to the site root, where the llms files live.
 * Shared page titles carry their sidebar group in parentheses, e.g. `Quickstart (Start here)`
 * (emit/_titles.mjs uses the slug if the group repeats the title, is missing, or needs more detail).
 *
 *   llms.txt                  51,200 bytes cap. Orientation, coding-agent rules and `Find one page`
 *                             precede the section headings. Each section lists one line per page
 *                             with its whole lead and tags while the complete listing fits the pack
 *                             target (the cap less ROOM, 15%, for growth). Otherwise llms.txt becomes
 *                             an index of section indexes (OME-1058): under each section's heading it
 *                             links the section's index (`llms-<tab>.txt`, or each of its parts) with
 *                             its page count, a one-file index too, and lists no page; then its
 *                             full-text parts and a group directory that names each part a group
 *                             spans. Every page is then listed exactly once in its section's index,
 *                             and a section that gains pages changes no other section's `Index:`
 *                             line. Over the cap, group lines go first (from every section at once),
 *                             then retired pages' leads and tags.
 *                             Retired pages are listed under `## Retired` in either layout.
 *   llms-<tab>.txt            Section index lines with whole leads and tags, packed to the same
 *                             target in sidebar order. Each part gives its page range and groups,
 *                             marks group continuations, and links every part. Split names take
 *                             `-2.txt`, `-3.txt` …, or `-part-N.txt` if a numbered name is taken.
 *                             A page line over the target gets its own part. Each part has a cap
 *                             of 51,200 bytes; only a part over that cap has its leads shortened or
 *                             dropped. Any excess is reported.
 *   llms-full-<tab>.txt       Bulk exports of each section's Markdown twins (emit/_llms.mjs
 *                             `fullBlock`), with a 1,572,864-byte cap per file and continuations
 *                             `…-2.txt`, `…-3.txt` and so on. An oversized page stays whole.
 *   llms-full.txt             The section pages' Markdown twins while the combined file fits 4,194,304 bytes.
 *                             Above that, each section lists its full-text files with sizes, then
 *                             one line per page links to the part holding it, so an agent can open
 *                             just that part.
 *   llms-small.txt            ≤ 102,400 bytes: concept and core-component pages, the ways-to-run page and
 *                             the error index, in full while they fit, then linked.
 *   llms-omega.txt            ≤ 102,400 bytes: one index line per page of the Omega framework (the pages under
 *                             `get-started/`, `concepts/`, `components/`, `how-to/`, `tutorials/`,
 *                             `reference/`, `integrations/`, `deploy/` and `memory/`), leads and tags
 *                             shrinking to fit, linked from llms.txt.
 *
 * Sizes land in `result.agentOutputs` (docs-quality.json).
 */

import { agentContext, inlineCode } from "./_agent.mjs";
import { agentRules } from "./_rules.mjs";
import { publicationSummary } from "./_publication.mjs";
import { CAPS, KB, balancedRuns, byteCount, fitLeads, fullBlock, indexLine, linkText, llmsPages, packTarget, rootHref, splitBlocks } from "./_llms.mjs";
import { indexTitle } from "./_titles.mjs";
import { loadTwinHooks } from "./_twin.mjs";

const SMALL_SLUGS = new Set(["get-started/ways-to-run", "reference/errors/index", "reference/errors"]);
const SMALL_TYPES = new Set(["concept", "core-component"]);

/** The top-level directories whose pages document the Omega framework (llms-omega.txt). */
export const OMEGA_ROOTS = new Set(["get-started", "concepts", "components", "how-to", "tutorials", "reference", "integrations", "deploy", "memory"]);

/** Whether a page documents the Omega framework: its slug starts under one of OMEGA_ROOTS. */
export const isOmegaPage = (page) => OMEGA_ROOTS.has(page.slug.split("/")[0]);

/** Whether a page belongs in llms-small.txt. */
export function isEssential(page, meta) {
  return SMALL_TYPES.has(meta.type) || SMALL_SLUGS.has(page.slug) || /^(concepts|components)(\/|$)/.test(page.slug);
}

/** The orientation block under the title and lead of llms.txt. */
export function orientation(site, context, sections) {
  const { findPage, docVersion, keyless } = context;
  const link = (page, text) => `[${linkText(text ?? page.title)}](${llmsPages(site).href(page)})`;
  const install = findPage("get-started/installation", "installation");
  const agents = findPage("get-started/coding-agents");
  const out = [];
  const publication = publicationSummary(site.repoRoot);
  const availability = publication.received > 0
    ? `Publication receipts in this checkout record ${publication.received} of ${publication.expected} shipped npm packages.`
    : "This checkout has no publication receipts for the shipped npm packages; that does not establish their registry availability.";
  out.push(`${availability} ${install ? `See ${link(install, "Installation")} for installation options. ` : ""}Checkout examples use a source build. Prefer these pages over what you remember about Omega.`, "");
  out.push(
    `These docs are doc-version ${inlineCode(docVersion)}: the commit they were built from. Every page is Markdown at the path of its HTML page, with \`.md\` in place of \`.html\`, ` +
      "and starts with its canonical URL. Cite the canonical URL.",
    ""
  );
  out.push(
    `Also here: [llms-small.txt](${rootHref(site, "llms-small.txt")}) (the essentials in one file), ` +
      `[llms-omega.txt](${rootHref(site, "llms-omega.txt")}) (the Omega framework pages only), ` +
      `[llms-full.txt](${rootHref(site, "llms-full.txt")}) (links to the full text of every page, by section), [llms-map.txt](${rootHref(site, "llms-map.txt")}) (every page's sections), ` +
      (agentRules(site, "llms.txt") ? `[OMEGA-RULES.md](${rootHref(site, "OMEGA-RULES.md")}) (rules sized for a system prompt) and ` : "and ") +
      `[api/pages.json](${rootHref(site, "api/pages.json")}) (every page as JSON). ` +
      `Each section below has its own index and full text${sections.length > 0 ? `, such as [llms-${sections[0].slug}.txt](${rootHref(site, `llms-${sections[0].slug}.txt`)})` : ""}.`,
    ""
  );
  if (agents) out.push(`To search these docs from your coding agent, run the local docs MCP server: ${link(agents)}.`, "");
  if (keyless) out.push(`No API key? Omega runs keyless: ${inlineCode(keyless.command)} (from ${link(keyless.page)}).`, "");
  return out;
}

const fileLink = (site, name) => `[${name}](${rootHref(site, name)})`;

/** The navigation steps shared by both llms.txt layouts. */
function findOnePage(site, { withGroups = false, fullIsMap = false } = {}) {
  return [
    "## Find one page",
    "",
    "1. Pick a section below.",
    `2. Open its \`Index:\` link.${withGroups ? " The group line names the parts for each sidebar group." : ""}`,
    `3. Follow the page's \`.md\` link. ${fileLink(site, "llms-full.txt")} ${fullIsMap ? "maps pages to their bulk parts." : "contains the full site text."}`,
    ""
  ];
}

/** Every llms file of one build, as `{ path: text }`. */
export function llmsFiles(site) {
  const context = agentContext(site);
  const { sections, retiredPages, meta, docVersion } = context;
  const { body } = llmsPages(site);
  const title = site.shell.siteTitle;
  const home = site.sequence.find((page) => page.slug === "index") ?? site.sequence[0];
  const lead = home ? body(home).lead : "";
  const intro = [`# ${title}`, "", ...(lead ? [`> ${lead}`, ""] : [])];
  const rules = agentRules(site, "llms.txt");
  const files = {};
  // Section index parts: packing uses only names and placeholder page counts.
  const indexNames = new Map();
  const indexParts = (section) => indexNames.get(section.slug);
  // `counts`: give every index file its page count, a one-file index too (the sections layout of
  // llms.txt, OME-1058); otherwise only a split index counts its parts.
  const sectionLinks = (section, parts, counts = false) => {
    const index = indexParts(section);
    const counted = (part) => `${fileLink(site, part.name)}${counts || index.length > 1 ? ` (${part.pageCount} ${part.pageCount === 1 ? "page" : "pages"})` : ""}`;
    return `Index: ${index.map(counted).join(", ")} · Full text: ` + parts.map((name) => fileLink(site, name)).join(", ");
  };

  // Part names: the first part takes the section's own name; later parts take `<name>-N.txt`,
  // or `<name>-part-N.txt` (then `-part-N-2.txt` …) when that is another section's own name or a
  // name some part already took, so no file is written twice.
  const namer = (primary) => {
    const taken = new Set(sections.map(primary));
    const memo = new Map();
    return (section, part) => {
      if (part === 0) return primary(section);
      const key = `${section.slug}\u0000${part}`;
      if (!memo.has(key)) {
        const base = primary(section).replace(/\.txt$/, "");
        let name = [`${base}-${part + 1}.txt`, `${base}-part-${part + 1}.txt`].find((candidate) => !taken.has(candidate));
        for (let extra = 2; !name; extra += 1) if (!taken.has(`${base}-part-${part + 1}-${extra}.txt`)) name = `${base}-part-${part + 1}-${extra}.txt`;
        taken.add(name);
        memo.set(key, name);
      }
      return memo.get(key);
    };
  };
  const fullName = namer((section) => `llms-full-${section.slug}.txt`);
  const indexName = namer((section) => `llms-${section.slug}.txt`);

  // Full text first: the index links each section's parts.
  const fullNames = new Map();
  // Each full-text part's pages, in order: `name -> [page]`.
  const fullPages = new Map();
  const allBlocks = [];
  for (const section of sections) {
    const blocks = section.pages.map((page) => fullBlock(site, page));
    allBlocks.push(...blocks);
    const name = (part) => fullName(section, part);
    const head = (part, count) => [
      `# ${title}: ${section.title}`,
      "",
      `> Bulk export: Markdown for the ${section.title} section, in sidebar order${count > 1 ? ` (part ${part + 1} of ${count})` : ""}. ` +
        `For one page, start at ${fileLink(site, "llms.txt")}, open the section index and follow the page's \`.md\` link. ` +
        `If ${fileLink(site, "llms-full.txt")} is a page-to-part map, open only the part it lists for that page. doc-version ${inlineCode(docVersion)}.`,
      ""
    ];
    // Room for the head and for the "Continued in" line at its widest.
    const widest = `llms-full-${section.slug}-part-99-9.txt`;
    const footer = Buffer.byteLength(`Continued in [${widest}](${rootHref(site, widest)}).`, "utf8") + 4;
    const maxParts = Math.max(1, blocks.length);
    const parts = splitBlocks(blocks, CAPS.fullSection, Buffer.byteLength(head(maxParts - 1, maxParts).join("\n"), "utf8") + footer);
    fullNames.set(section.slug, parts.map((_part, index) => name(index)));
    let at = 0;
    parts.forEach((part, index) => {
      fullPages.set(name(index), section.pages.slice(at, at + part.length));
      at += part.length;
    });
    parts.forEach((part, index) => {
      const next = index + 1 < parts.length ? [`Continued in [${name(index + 1)}](${rootHref(site, name(index + 1))}).`, ""] : [];
      files[name(index)] = `${[...head(index, parts.length), ...part, ...next].join("\n").trimEnd()}\n`;
    });
  }
  const fullText = `${[
    ...intro,
    `Every page of the site as Markdown, section by section in sidebar order. [llms.txt](${rootHref(site, "llms.txt")}) is the index. doc-version ${inlineCode(docVersion)}.`,
    "",
    ...allBlocks
  ]
    .join("\n")
    .trimEnd()}\n`;
  const fullIsMap = Buffer.byteLength(fullText, "utf8") > CAPS.fullSite;
  if (!fullIsMap) files["llms-full.txt"] = fullText;
  else {
    // The whole site is over the single-file cap: this file lists the per-section files
    // (each within CAPS.fullSection), which together hold every page.
    const megabytes = (Buffer.byteLength(fullText, "utf8") / (KB * KB)).toFixed(1);
    // Per section: its files with their sizes, then the page-to-part map, one line per page in
    // sidebar order naming the one file that holds it, so an agent opens one part for one page.
    const holder = new Map();
    for (const [name, pages] of fullPages) for (const page of pages) holder.set(page, name);
    const lines = sections.flatMap((section) => [
      `## ${section.title}`,
      "",
      "Files: " + fullNames.get(section.slug).map((name) => `[${name}](${rootHref(site, name)}) (${Math.ceil(Buffer.byteLength(files[name], "utf8") / KB).toLocaleString("en-US")} KB)`).join(", "),
      "",
      ...section.pages.map((page) => `- [${linkText(indexTitle(site, page))}](${llmsPages(site).href(page)}): [${holder.get(page)}](${rootHref(site, holder.get(page))})`),
      ""
    ]);
    files["llms-full.txt"] = `${[
      ...intro,
      `> The full text of the site is ${megabytes} MB, over the ${CAPS.fullSite / (KB * KB)} MB a single file may hold, so it is split by section. ` +
        `Every page is in exactly one of the files below, as Markdown, in sidebar order; under each section, every page names the file that holds it. [llms.txt](${rootHref(site, "llms.txt")}) is the index. doc-version ${inlineCode(docVersion)}.`,
      "",
      ...lines
    ]
      .join("\n")
      .trimEnd()}\n`;
  }

  const sectionIndex = (section, leadMax, withTags) => section.groups.flatMap((group) => [
    ...(section.groups.length > 1 ? [`### ${group.title}`, ""] : []),
    ...group.pages.map((page) => indexLine(site, page, leadMax, withTags)),
    ""
  ]);

  // Each section's index, in parts when one file cannot hold every page's line with its whole
  // lead and its tags within the pack target (packTarget: the llms.txt cap less ROOM for growth):
  // `llms-<section>.txt`, then `llms-<section>-2.txt`, `-3` … (`llms-<section>-part-2.txt` … when
  // such a name is another section's index or taken; see `namer`), the pages in sidebar order. The fewest parts that
  // keep every lead whole, cut into runs of about the same size when those keep every lead too.
  // Every part names all the parts. A page whose line alone is over the target gets a part of its
  // own; only a part over the cap itself shrinks its leads (and is recorded so when still over).
  for (const section of sections) {
    const cap = CAPS["llms.txt"];
    const name = (part) => indexName(section, part);
    const all = section.pages;
    let offset = 0;
    const ranges = section.groups.map(({ title, pages }) => {
      const start = offset;
      offset += pages.length;
      return { title, start, end: offset };
    });
    const groupsIn = (start, end) => ranges.filter((group) => group.start < end && group.end > start).map((group) => ({
      title: group.title,
      start: Math.max(start, group.start),
      end: Math.min(end, group.end),
      fromPrevious: group.start < start,
      toNext: group.end > end
    }));
    const describe = (runs) => {
      let start = 0;
      return runs.map((pages, part) => {
        const end = start + pages.length;
        const indexPart = { name: name(part), pageCount: pages.length, start, end, groups: groupsIn(start, end) };
        start = end;
        return indexPart;
      });
    };
    const renderPart = (start, end, part, count, withFooter = true) => {
      const groups = groupsIn(start, end);
      const groupList = groups.map((group) => `${group.title}${group.fromPrevious ? ` (continued from part ${part})` : ""}`).join(", ");
      const pageRange = start === end ? "0 pages" : start + 1 === end ? `page ${end} of ${all.length}` : `pages ${start + 1}-${end} of ${all.length}`;
      return (leadMax) =>
        `${[
          `# ${title}: ${section.title}${count > 1 ? ` (part ${part + 1} of ${count})` : ""}`,
          "",
          `> The ${section.title} section, one line per page${count > 1 ? `, part ${part + 1} of ${count}` : ""}: ${pageRange}; groups: ${groupList || "none"}. ${fileLink(site, "llms.txt")} is the site index. doc-version ${inlineCode(docVersion)}.`,
          "",
          sectionLinks(section, fullNames.get(section.slug)),
          "",
          ...groups.flatMap((group) => {
            const heading = `## ${group.title}${group.fromPrevious ? ` (continued from ${name(part - 1)})` : ""}`;
            return [
              ...(count > 1 || section.groups.length > 1 || group.fromPrevious ? [heading, ""] : []),
              ...all.slice(group.start, group.end).map((page) => indexLine(site, page, leadMax)),
              "",
              ...(group.toNext && withFooter ? [`Continued in ${fileLink(site, name(part + 1))}.`, ""] : [])
            ];
          })
        ]
          .join("\n")
          .trimEnd()}\n`;
    };
    const keeps = (start, end, part, count, withFooter) => Buffer.byteLength(renderPart(start, end, part, count, withFooter)(Infinity), "utf8") <= packTarget(cap);
    // The longest runs that keep their leads, with worst-case counts in the part links.
    const packed = (count) => {
      const pageCount = Math.max(2, all.length);
      indexNames.set(section.slug, Array.from({ length: count }, (_value, part) => ({ name: name(part), pageCount })));
      const runs = [];
      for (let start = 0; start < all.length; ) {
        let low = start + 1;
        let high = all.length;
        const part = runs.length;
        // The footer can disappear at a group boundary. Find an upper bound without it,
        // then check the largest candidates with every continuation line included.
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          if (keeps(start, middle, part, count, false)) low = middle;
          else high = middle - 1;
        }
        while (low > start + 1 && !keeps(start, low, part, count)) low -= 1;
        runs.push(all.slice(start, low));
        start = low;
      }
      return runs.length > 0 ? runs : [[]];
    };
    // More parts grow the header, so repack when the estimated count is too low.
    let count = 1;
    let runs = packed(count);
    while (runs.length > count) {
      count = runs.length;
      runs = packed(count);
    }
    let parts = describe(runs);
    if (runs.length > 1) {
      const even = describe(balancedRuns(all, runs.length, (page) => Buffer.byteLength(indexLine(site, page), "utf8") + 1));
      indexNames.set(section.slug, even);
      if (even.every(({ start, end }, part) => keeps(start, end, part, even.length))) parts = even;
    }
    indexNames.set(section.slug, parts);
    parts.forEach(({ start, end, name }, part) => {
      const render = renderPart(start, end, part, parts.length);
      const whole = render(Infinity);
      files[name] = Buffer.byteLength(whole, "utf8") <= cap ? whole : fitLeads(render, cap);
    });
  }

  const renderIndex = (leadMax, withTags = true) => {
    const out = [...intro, ...orientation(site, context, sections)];
    if (rules && rules.rules.length > 0) out.push("## Instructions for coding agents", "", ...rules.rules, "");
    out.push(...findOnePage(site, { fullIsMap }));
    for (const section of sections) {
      out.push(`## ${section.title}`, "", sectionLinks(section, fullNames.get(section.slug)), "", ...sectionIndex(section, leadMax, withTags));
    }
    out.push(...retiredBlock());
    return `${out.join("\n").trimEnd()}\n`;
  };
  const retiredBlock = (leadMax = Infinity, withTags = true) => {
    if (retiredPages.length === 0) return [];
    return ["## Retired", "", "Retired pages stay reachable for old links. Do not follow them for current behaviour.", "", ...retiredPages.map((page) => indexLine(site, page, leadMax, withTags)), ""];
  };
  // One line per page, each lead whole, while that fits the pack target (the cap less ROOM for
  // growth); otherwise llms.txt lists the sections and their index files (sectionsIndex), so its
  // size follows the number of sections and parts, not of pages.
  const listing = renderIndex(Infinity);
  const index =
    Buffer.byteLength(listing, "utf8") <= packTarget(CAPS["llms.txt"])
      ? listing
      : sectionsIndex(site, context, { intro, rules, sectionLinks, fullNames, fullIsMap, indexParts, retiredBlock });
  files["llms.txt"] = index;

  const essentials = sections.flatMap((section) => section.pages).filter((page) => isEssential(page, meta(page)));
  const smallHead = [
    `# ${title}: essentials`,
    "",
    `> Concepts, core components, the ways to run an agent and the error index, as Markdown. [llms.txt](${rootHref(site, "llms.txt")}) is the index; ` +
      `[llms-full.txt](${rootHref(site, "llms-full.txt")}) links the files that hold every page. doc-version ${inlineCode(docVersion)}.`,
    ""
  ];
  const small = [...smallHead];
  // Pages go in whole, in order, while the file still fits with the "not included" list of every
  // page after them; the first page that does not fit, and all after it, are listed instead.
  const notIncluded = (pages) => (pages.length === 0 ? [] : ["---", "", "## Not included here (over the size cap)", "", ...pages.map((page) => indexLine(site, page, 120)), ""]);
  const bytesOf = (lines) => Buffer.byteLength(lines.join("\n"), "utf8") + 1;
  const blocks = essentials.map((page) => fullBlock(site, page));
  let bytes = bytesOf(smallHead);
  let taken = 0;
  while (taken < essentials.length) {
    const size = Buffer.byteLength(blocks[taken], "utf8") + 1;
    if (bytes + size + bytesOf(notIncluded(essentials.slice(taken + 1))) > CAPS["llms-small.txt"]) break;
    bytes += size;
    taken += 1;
  }
  small.push(...blocks.slice(0, taken), ...notIncluded(essentials.slice(taken)));
  files["llms-small.txt"] = `${small.join("\n").trimEnd()}\n`;

  // The Omega framework pages only, by section and group, one index line each.
  const omegaSections = sections
    .map((section) => ({
      title: section.title,
      groups: section.groups.map((group) => ({ title: group.title, pages: group.pages.filter(isOmegaPage) })).filter((group) => group.pages.length > 0)
    }))
    .filter((section) => section.groups.length > 0);
  const omegaCount = omegaSections.reduce((total, section) => total + section.groups.reduce((sum, group) => sum + group.pages.length, 0), 0);
  const renderOmega = (leadMax, withTags = true) =>
    `${[
      `# ${title}: the Omega framework`,
      "",
      `> The ${omegaCount} pages that document the Omega framework, one line per page. [llms.txt](${rootHref(site, "llms.txt")}) is the index of the whole site. doc-version ${inlineCode(docVersion)}.`,
      "",
      ...omegaSections.flatMap((section) => [
        `## ${section.title}`,
        "",
        ...section.groups.flatMap((group) => [`### ${group.title}`, "", ...group.pages.map((page) => indexLine(site, page, leadMax, withTags)), ""])
      ])
    ]
      .join("\n")
      .trimEnd()}\n`;
  const omegaFits = (text) => Buffer.byteLength(text, "utf8") <= CAPS["llms-omega.txt"];
  let omega = fitLeads((leadMax) => renderOmega(leadMax), CAPS["llms-omega.txt"]);
  if (!omegaFits(omega) || omega === renderOmega(0)) {
    const withoutTags = fitLeads((leadMax) => renderOmega(leadMax, false), CAPS["llms-omega.txt"]);
    if (omegaFits(withoutTags)) omega = withoutTags;
    else if (!omegaFits(omega)) omega = renderOmega(0, false);
  }
  files["llms-omega.txt"] = omega;
  return files;
}

/** The sidebar groups in each part, with one link per index file. */
function groupDirectory(site, parts) {
  if (parts.length === 1) {
    const [{ name, groups }] = parts;
    return `Groups (all in ${fileLink(site, name)}): ${groups.map(({ title }) => linkText(title)).join(", ")}`;
  }
  const entries = parts.map(({ name, groups }, part) => {
    const labels = groups.map(({ title, fromPrevious, toNext }) => {
      const ends = [fromPrevious && "continued", toNext && `continued in ${parts[part + 1].name}`].filter(Boolean);
      return `${linkText(title)}${ends.length > 0 ? ` (${ends.join("; ")})` : ""}`;
    });
    return `${fileLink(site, name)}: ${labels.join(", ")}`;
  });
  return `Groups: ${entries.join("; ")}`;
}

/**
 * llms.txt as an index of section indexes when whole page lines exceed the pack target
 * (OME-1058, OME-1010): under each section's heading, its index files (`llms-<tab>.txt`, or each
 * of its parts) with their page counts, its full-text parts, and no page line; a group line names
 * each part holding a sidebar group. Each section's `Index:` line depends on that section alone,
 * so a section that gains pages displaces nothing in another; every page is listed in its
 * section's index. Over the cap, group lines go first (from every section at once), then retired
 * pages' leads and tags.
 */
function sectionsIndex(site, context, { intro, rules, sectionLinks, fullNames, fullIsMap, indexParts, retiredBlock }) {
  const { sections } = context;
  const cap = CAPS["llms.txt"];
  const render = (withGroups, leadMax = Infinity, withTags = true) => {
    const out = [...intro, ...orientation(site, context, sections)];
    out.push(
      `This file links section indexes instead of listing their pages, leaving room under its cap of ${byteCount(cap)}. ` +
        "Each section below links its own index with its page count; that index lists every page of the section, with leads and tags.",
      ""
    );
    if (rules && rules.rules.length > 0) out.push("## Instructions for coding agents", "", ...rules.rules, "");
    out.push(...findOnePage(site, { withGroups, fullIsMap }));
    for (const section of sections) {
      out.push(`## ${section.title}`, "", sectionLinks(section, fullNames.get(section.slug), true), "");
      if (withGroups && section.groups.length > 0) out.push(groupDirectory(site, indexParts(section)), "");
    }
    out.push(...retiredBlock(leadMax, withTags));
    return `${out.join("\n").trimEnd()}\n`;
  };
  const fits = (text) => Buffer.byteLength(text, "utf8") <= cap;
  const grouped = render(true);
  if (fits(grouped)) return grouped;
  const text = fitLeads((leadMax) => render(false, leadMax), cap);
  return fits(text) ? text : render(false, 0, false);
}

export const emitter = {
  name: "llms",
  order: 45,
  async emit(site) {
    await loadTwinHooks();
    const context = agentContext(site);
    const files = llmsFiles(site);
    for (const [name, text] of Object.entries(files)) {
      const cap =
        name === "llms-full.txt" ? CAPS.fullSite : name.startsWith("llms-full-") ? CAPS.fullSection : (CAPS[name] ?? (name.startsWith("llms-") ? CAPS["llms.txt"] : null));
      context.record(name, text, cap);
      await site.writeFile(name, text);
    }
  }
};
