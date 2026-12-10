/**
 * @module emit/pages
 *
 * One HTML file per page, at `<slug>.html`, in sidebar order, each with its
 * previous/next neighbours, plus the head tags of emit/_head.mjs (the Markdown twin
 * link always; canonical and og tags under an absolute `--base-url`).
 */

import { pageUrl, rootPrefix } from "../links.mjs";
import { renderPage } from "../shell/index.mjs";
import { headTags, withHeadTags } from "./_head.mjs";

export const emitter = {
  name: "pages",
  order: 10,
  async emit(site) {
    const { sequence, shell, config, writeFile } = site;
    for (let position = 0; position < sequence.length; position += 1) {
      const page = sequence[position];
      const html = renderPage({
        ...shell,
        page,
        href: (slug) => pageUrl(page.slug, slug, config.baseUrl),
        root: rootPrefix(page.slug, config.baseUrl),
        previous: sequence[position - 1],
        next: sequence[position + 1]
      });
      await writeFile(`${page.slug}.html`, withHeadTags(html, headTags(site, page)));
    }
  }
};
