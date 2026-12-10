/**
 * @module emit/markdown-twins
 *
 * `<slug>.md` beside every `<slug>.html`: the page as Markdown, for coding agents and
 * for "Copy page". Each starts with YAML frontmatter and two preamble lines
 * (emit/_twin-meta.mjs), then the body (emit/_twin.mjs says what changes from the
 * source). Each HTML page names its twin in a `<link rel="alternate" type="text/markdown">`
 * (emit/_head.mjs).
 */

import { twinHeader } from "./_twin-meta.mjs";
import { loadTwinHooks, twinRenderer } from "./_twin.mjs";

export const emitter = {
  name: "markdown-twins",
  order: 15,
  async emit(site) {
    await loadTwinHooks();
    const { twin } = twinRenderer(site);
    for (const page of site.sequence) await site.writeFile(`${page.slug}.md`, `${twinHeader(site, page)}${twin(page)}`);
    site.result.markdownTwins = site.sequence.length;
  }
};
