/**
 * @module emit/not-found
 *
 * `404.html`, for static hosts that serve one: the home page's shell around a page that
 * helps both kinds of reader find what they were after (docs spec A4.6 item 7, AR-21).
 * Marked `noindex` so search engines do not list it. Its links are relative to the site
 * root, so a site hosted under a sub-path needs `--base-url`.
 *
 * Without JavaScript (and for an agent that fetched the URL) it says where the machine-
 * readable docs are: `llms.txt`, the `.md` twin beside every page, OMEGA-RULES.md when the
 * build wrote one, and the docs MCP setup page when the site has one. With JavaScript, a
 * small inline script (this page only; outside the site's JS budget):
 *   - lists the 3 site paths closest to the missing path by edit distance (`nearestSlugs`,
 *     below, is the same function the tests run): the built pages, the old slugs in
 *     redirects.mjs and `published-slugs.json` when it exists, since those still resolve;
 *   - loads the search engine and shows the top results for the words of the missing
 *     path's last segment, with a button that opens the full search on them.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pageUrl, rootPrefix } from "../links.mjs";
import { escapeHtml } from "../lib/html.mjs";
import { REDIRECTS } from "../redirects.mjs";
import { renderPage } from "../shell/index.mjs";
import { withHeadTags } from "./_head.mjs";
import { agentRules } from "./_rules.mjs";

export const PUBLISHED_SLUGS = "docs/public-docs/site/published-slugs.json";

/**
 * The `count` slugs closest to a missing URL path. Each slug is compared with as many trailing
 * segments of the path as it has, with `.html`/`.md` and a trailing `/index` removed, so a site
 * under any sub-path works. The score is the edit distance over the longer length, so a long
 * slug with one typo beats a short one that shares nothing. Ties keep the order of `slugs`.
 * Runs in the browser as it is.
 */
export function nearestSlugs(pathname, slugs, count) {
  function distance(a, b) {
    var row = [];
    for (var j = 0; j <= b.length; j++) row[j] = j;
    for (var i = 1; i <= a.length; i++) {
      var previous = row[0];
      row[0] = i;
      for (var k = 1; k <= b.length; k++) {
        var kept = row[k];
        row[k] = Math.min(row[k] + 1, row[k - 1] + 1, previous + (a[i - 1] === b[k - 1] ? 0 : 1));
        previous = kept;
      }
    }
    return row[b.length];
  }
  var parts = String(pathname)
    .toLowerCase()
    .replace(/\.(html?|md)$/, "")
    .replace(/\/index$/, "")
    .split("/")
    .filter(Boolean);
  var scored = slugs.map(function (slug, index) {
    var depth = slug.split("/").length;
    var tail = parts.slice(Math.max(0, parts.length - depth)).join("/");
    var target = slug.toLowerCase().replace(/\/index$/, "");
    return { slug: slug, index: index, score: distance(tail, target) / Math.max(tail.length, target.length, 1) };
  });
  scored.sort(function (left, right) {
    return left.score - right.score || left.index - right.index;
  });
  return scored.slice(0, count).map(function (entry) {
    return entry.slug;
  });
}

/** The slugs a missing path is matched against: built pages, then old slugs that still resolve. */
export function knownSlugs({ sequence, config, repoRoot }) {
  const slugs = new Set(sequence.map((page) => page.slug));
  for (const slug of Object.keys(config.redirects ?? REDIRECTS)) slugs.add(slug);
  const published = path.join(repoRoot, PUBLISHED_SLUGS);
  if (existsSync(published)) {
    try {
      const data = JSON.parse(readFileSync(published, "utf8"));
      for (const entry of Array.isArray(data) ? data : (data.slugs ?? [])) {
        const slug = typeof entry === "string" ? entry : entry?.slug;
        if (typeof slug === "string") slugs.add(slug);
      }
    } catch {
      // an unreadable list adds nothing; the redirects gate reports it
    }
  }
  slugs.delete("404");
  return [...slugs];
}

/** The inline script: nearest slugs, then search results for the path's words. */
function script(slugs) {
  const data = JSON.stringify(slugs).replace(/</g, "\\u003c");
  return `<script>
(function(){
var nearestSlugs=${nearestSlugs.toString()};
var root=window.OMEGA_ROOT||'',list=document.getElementById('nf-near'),found=document.getElementById('nf-found');
nearestSlugs(location.pathname,${data},3).forEach(function(slug){var a=document.createElement('a'),li=document.createElement('li');a.href=root+slug+'.html';a.textContent=slug;li.appendChild(a);list.appendChild(li);});
if(list.children.length)list.parentNode.hidden=false;
var words=decodeURIComponent(location.pathname.split('/').pop()||'').replace(/\\.(html?|md)$/,'').split(/[^A-Za-z0-9]+/).filter(Boolean).join(' ');
if(!words)return;
var button=document.getElementById('nf-search');button.textContent='Search the docs for “'+words+'”';button.hidden=false;
button.onclick=function(){if(window.OmegaSearch&&OmegaSearch.open)OmegaSearch.open(words,button);};
function show(){OmegaSearch.search(words).then(function(r){r.pages.slice(0,5).forEach(function(p){var a=document.createElement('a'),li=document.createElement('li');a.href=root+p.path;a.textContent=p.title;li.appendChild(a);found.appendChild(li);});if(found.children.length)found.parentNode.hidden=false;},function(){});}
if(window.OmegaSearch&&OmegaSearch.search)return show();
var s=document.createElement('script');s.src=root+'search/engine.js';s.onload=show;document.head.appendChild(s);
})();
</script>`;
}

/** The article of the not-found page. */
export function notFoundHtml(site) {
  const { sequence, config } = site;
  const bySlug = new Map(sequence.map((page) => [page.slug, page]));
  const href = (target) => pageUrl("404", target, config.baseUrl);
  const file = (name) => `${rootPrefix("404", config.baseUrl)}${name}`;
  const setup = bySlug.get("get-started/coding-agents");
  const agentLinks = [
    `<li>Every page is also Markdown: the page's path with <code>.md</code> in place of <code>.html</code>.</li>`,
    `<li>The site index, by section, every page reachable from it: <a href="${escapeHtml(file("llms.txt"))}">llms.txt</a>.</li>`
  ];
  if (agentRules(site, "404.html")) {
    agentLinks.push(`<li>Rules sized for a system prompt: <a href="${escapeHtml(file("OMEGA-RULES.md"))}">OMEGA-RULES.md</a>.</li>`);
  }
  if (setup) agentLinks.push(`<li>Search these docs from your coding agent: <a href="${escapeHtml(href(setup.slug))}">${escapeHtml(setup.title)}</a>.</li>`);
  return (
    `<h1>Page not found</h1><p>That page does not exist, or it moved. Try the navigation, or start at the <a href="${escapeHtml(href("index"))}">overview</a>.</p>` +
    `<div hidden><p>Closest pages:</p><ul id="nf-near"></ul></div>` +
    `<p><button type="button" id="nf-search" hidden>Search the docs</button></p>` +
    `<div hidden><p>Search results:</p><ul id="nf-found"></ul></div>` +
    `<p><strong>For coding agents.</strong></p><ul>${agentLinks.join("")}</ul>`
  );
}

export const emitter = {
  name: "not-found",
  order: 30,
  async emit(site) {
    const { pages, shell, config, writeFile } = site;
    const home = pages.find((page) => page.slug === "index");
    const notFound = { ...home, slug: "404", title: "Page not found", sourceUrl: "", headings: [], html: notFoundHtml(site) };
    const html = renderPage({ ...shell, page: notFound, href: (slug) => pageUrl("404", slug, config.baseUrl), root: rootPrefix("404", config.baseUrl) });
    const withScript = html.replace(/<\/body>\s*<\/html>\s*$/, `${script(knownSlugs(site))}\n</body>\n</html>\n`);
    await writeFile("404.html", withHeadTags(withScript, ['<meta name="robots" content="noindex">']));
  }
};
