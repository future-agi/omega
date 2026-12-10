/**
 * @module emit/llms-map
 *
 * `llms-map.txt` (docs spec A4-CR2, AR-24): every page with its H2 and H3 headings as
 * links into its Markdown twin, section by section in sidebar order, so an agent can find
 * the one section it needs without reading whole pages. Anchors are the rendered heading
 * ids (GitHub's rules), which the twin keeps, since it keeps every heading.
 *
 * At most 150 KB. When every H2 and H3 does not fit, optional H3s go first, then
 * each page keeps as many of its first optional H2s as fit evenly. The compact map
 * retains every page and the section links listed below.
 * Retired pages are left out, as they are from the llms indexes' sections.
 */

import { agentContext, inlineCode } from "./_agent.mjs";
import { CAPS, linkText, llmsPages, rootHref } from "./_llms.mjs";
import { indexTitle } from "./_titles.mjs";

const RETAINED_SECTIONS = new Map([
  ["production/observability", new Set(["model-call-latency", "timing-and-cache"])]
]);

/** The text of llms-map.txt, with up to `perPage` optional headings at depths up to `depth`. */
export function llmsMap(site, { depth = 3, perPage = Infinity } = {}) {
  const { sections, docVersion } = agentContext(site);
  const { href } = llmsPages(site);
  const out = [
    `# ${site.shell.siteTitle}: map`,
    "",
    `> Every page and its sections, linked to the Markdown twins. [llms.txt](${rootHref(site, "llms.txt")}) is the index. doc-version ${inlineCode(docVersion)}.`,
    ""
  ];
  for (const section of sections) {
    out.push(`## ${section.title}`, "");
    for (const page of section.pages) {
      out.push(`- [${linkText(indexTitle(site, page))}](${href(page)})`);
      const retained = RETAINED_SECTIONS.get(page.slug);
      let optional = 0;
      for (const heading of page.headings ?? []) {
        if (!retained?.has(heading.id) && (heading.depth < 2 || heading.depth > depth || optional++ >= perPage)) continue;
        out.push(`${"  ".repeat(heading.depth - 1)}- [${linkText(heading.text)}](${href(page, `#${heading.id}`)})`);
      }
    }
    out.push("");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

/** The fullest map that fits the cap (see the module comment). */
export function fittedMap(site) {
  const size = (text) => Buffer.byteLength(text, "utf8");
  for (const depth of [3, 2]) {
    const text = llmsMap(site, { depth });
    if (size(text) <= CAPS["llms-map.txt"]) return text;
  }
  let low = 0;
  let high = Math.max(0, ...site.sequence.map((page) => page.headings?.length ?? 0));
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (size(llmsMap(site, { depth: 2, perPage: middle })) <= CAPS["llms-map.txt"]) low = middle;
    else high = middle - 1;
  }
  return llmsMap(site, { depth: 2, perPage: low });
}

export const emitter = {
  name: "llms-map",
  order: 46,
  async emit(site) {
    const text = fittedMap(site);
    agentContext(site).record("llms-map.txt", text, CAPS["llms-map.txt"]);
    await site.writeFile("llms-map.txt", text);
  }
};
