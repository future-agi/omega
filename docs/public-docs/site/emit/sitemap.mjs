/**
 * @module emit/sitemap
 *
 * `robots.txt` (every crawler allowed) and, under an absolute `--base-url`, `sitemap.xml`
 * listing every built page and a `Sitemap:` line in robots.txt pointing at it. The
 * sitemap protocol takes absolute URLs only, so a build without an absolute base URL
 * (the default) writes no sitemap.
 *
 * Pages with `status=stub` are not listed.
 *
 * Each `<url>` carries `<lastmod>` when its page has a content date (`page.lastChanged`,
 * set by emit/content-dates.mjs from git: the newest commit that changed the page or a file
 * it includes). A page without one (uncommitted changes, no git history) gets no
 * `<lastmod>` rather than the build date, which would claim every page changed.
 *
 * robots.txt ends with a comment naming `llms.txt` (spec A4.6 item 8), the index of every page
 * for coding agents. It is a comment because robots.txt has no field for it, and crawlers
 * ignore comments. A `Content-Signal:` line waits for the owner's decision (A4.14).
 */

import { agentContext } from "./_agent.mjs";
import { absoluteUrl, escapeXml } from "./_urls.mjs";

/** The URL robots.txt names for llms.txt: absolute when it can be, else from the site root. */
function llmsUrl(baseUrl) {
  return absoluteUrl("llms.txt", baseUrl) ?? `${baseUrl ?? ""}/llms.txt`;
}

export const emitter = {
  name: "sitemap",
  order: 60,
  async emit(site) {
    const { sequence: pages, config, writeFile } = site;
    const { stub } = agentContext(site);
    const sequence = pages.filter((page) => !stub(page)); // a stub is still being written
    const sitemap = absoluteUrl("sitemap.xml", config.baseUrl);
    if (sitemap) {
      const urls = sequence.map((page) => {
        const lastmod = page.lastChanged ? `<lastmod>${escapeXml(page.lastChanged)}</lastmod>` : "";
        return `  <url><loc>${escapeXml(absoluteUrl(`${page.slug}.html`, config.baseUrl))}</loc>${lastmod}</url>`;
      });
      await writeFile(
        "sitemap.xml",
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`
      );
    }
    await writeFile(
      "robots.txt",
      `User-agent: *\nAllow: /\n${sitemap ? `\nSitemap: ${sitemap}\n` : ""}\n# Every page as Markdown, indexed for coding agents: ${llmsUrl(config.baseUrl)}\n`
    );
  }
};
