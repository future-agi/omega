/**
 * The page shell (shell/, spec section 4.3): tabs, the tab-scoped sidebar, breadcrumbs,
 * "On this page", the theme toggle and its no-flash head script, the banner, the skip link,
 * the mobile drawer's markup, "Copy page", the edit link, and the client JS budget.
 *
 * Most cases call renderPage directly with a small synthetic NAV; one builds the fixture
 * repository with tab keys added to NAV, to prove `tab` survives pages.mjs. What only a
 * browser can show (focus trap, scroll lock, clipboard, no theme flash) was checked with
 * Playwright when the shell was written; the markup those behaviours need is pinned here.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { assetParts } from "../shell/_assets.mjs";
import { BANNER } from "../shell/_banner.mjs";
import { navFor } from "../shell/_nav.mjs";
import { ASK_PROMPT } from "../shell/_page-tools.mjs";
import { renderPage, SCRIPT, STYLES } from "../shell/index.mjs";
import { HEAD_SCRIPT } from "../shell/theme-init.mjs";
import { build, makeFixture, read } from "./_fixture.mjs";

const REPO = "https://github.com/future-agi/omega";
const page = (slug, title = slug) => ({ slug, title, navTitle: title });
const PAGES = Object.fromEntries(
  ["index", "installation", "guides/agents", "guides/tools", "guides/integrations/gateway", "cookbook/01-hello", "reference/cli", "faq"].map((slug) => [slug, page(slug)])
);
const item = (slug) => ({ page: PAGES[slug] });

/** Resolved groups (as pages.mjs returns them), with tabs. "Deploy-less" group Help has no tab key: it inherits Reference. */
const TABBED = [
  { tab: "Get started", title: "Start here", items: [item("index"), item("installation")] },
  { tab: "Guides", title: "Core", items: [item("guides/agents"), item("guides/tools"), { title: "Integrations", items: [item("guides/integrations/gateway")] }] },
  { tab: "Examples", title: "Cookbook", items: [item("cookbook/01-hello")] },
  { tab: "Reference", title: "Reference", items: [item("reference/cli")] },
  { title: "Help", items: [item("faq")] }
];
const FLAT = TABBED.map(({ tab, ...group }) => group);

/** renderPage for `slug` at its depth, with relative links, as emit/pages.mjs calls it. */
function render(slug, { groups = TABBED, root, href, ...pageFields } = {}) {
  const depth = slug.split("/").length - 1;
  const prefix = "../".repeat(depth);
  return renderPage({
    page: {
      ...page(slug, pageFields.title ?? `Title of ${slug}`),
      html: `<h1 id="t">Title</h1><p>Body.</p>`,
      headings: [{ depth: 1, text: "Title", id: "t" }, { depth: 2, text: "First", id: "first" }, { depth: 3, text: "Deeper", id: "deeper" }],
      description: "d",
      sourcePath: `docs/public-docs/${slug}.md`,
      sourceUrl: `${REPO}/blob/v9/docs/public-docs/${slug}.md`,
      ...pageFields
    },
    groups,
    href: href ?? ((to) => `${prefix}${to}.html`),
    root: root ?? prefix,
    siteTitle: "Omega Developer Docs",
    repoUrl: REPO,
    builtAt: "2026-09-24"
  });
}

const between = (html, start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)) + end.length);

test("tabs: one per NAV tab in first-appearance order, linked to the tab's first page; a group without a tab joins the one before", () => {
  const html = render("guides/tools");
  const tabs = between(html, '<nav class="tabs"', "</nav>");
  assert.deepEqual([...tabs.matchAll(/<a href="([^"]+)"( aria-current="true")?>([^<]+)<\/a>/g)].map((m) => [m[3], m[1], Boolean(m[2])]), [
    ["Get started", "../index.html", false],
    ["Guides", "../guides/agents.html", true],
    ["Examples", "../cookbook/01-hello.html", false],
    ["Reference", "../reference/cli.html", false]
  ]);
  assert.match(html, /^<!doctype html>\n<html lang="en" class="has-tabs">/);
  assert.equal(navFor(TABBED, "faq").tab.title, "Reference", "Help has no tab key, so it joins the tab before it");
});

test("the sidebar shows only the current tab's groups, and the drawer repeats the tab list", () => {
  const side = between(render("guides/integrations/gateway"), '<nav class="side"', "</nav>");
  assert.deepEqual([...side.matchAll(/<div class="group-title">([^<]+)<\/div>/g)].map((m) => m[1]), ["Core"]);
  assert.match(side, /<details class="subgroup" open><summary>Integrations<\/summary><a href="\.\.\/\.\.\/guides\/integrations\/gateway.html" class="current" aria-current="page">/);
  assert.match(side, /<div class="side-tabs" aria-label="Sections" role="group">.*<a href="\.\.\/\.\.\/guides\/agents.html" aria-current="true">Guides<\/a>/);
  assert.match(side, /<button class="icon-btn side-close" type="button" aria-label="Close navigation">/);
  assert.match(side, /^<nav class="side" id="sidebar" aria-label="Documentation">/);
  const faq = between(render("faq"), '<nav class="side"', "</nav>");
  assert.deepEqual([...faq.matchAll(/<div class="group-title">([^<]+)<\/div>/g)].map((m) => m[1]), ["Reference", "Help"]);
});

test("without tab keys: no tab bar, every group in the sidebar (the site as it was)", () => {
  const html = render("guides/tools", { groups: FLAT });
  assert.doesNotMatch(html, /<nav class="tabs"|class="side-tabs"|class="has-tabs"/);
  assert.match(html, /^<!doctype html>\n<html lang="en">/);
  const side = between(html, '<nav class="side"', "</nav>");
  assert.deepEqual([...side.matchAll(/<div class="group-title">([^<]+)<\/div>/g)].map((m) => m[1]), ["Start here", "Core", "Cookbook", "Reference", "Help"]);
  assert.match(html, /<nav class="crumbs" aria-label="Breadcrumb"><ol><li>Core<\/li><\/ol><\/nav>/);
});

test("breadcrumb: tab (linked) › group › nested group, above the article and in the mobile bar; a group named like its tab is not repeated", () => {
  const html = render("guides/integrations/gateway");
  assert.match(html, /<nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="\.\.\/\.\.\/guides\/agents.html">Guides<\/a><\/li><li>Core<\/li><li>Integrations<\/li><\/ol><\/nav>/);
  assert.match(html, /<span class="crumb-text">Guides <span aria-hidden="true">›<\/span> Core <span aria-hidden="true">›<\/span> Integrations<\/span>/);
  assert.ok(html.indexOf('class="crumbs"') < html.indexOf("<article>"), "the breadcrumb sits above the article");
  assert.match(render("reference/cli"), /<ol><li><a href="\.\.\/reference\/cli.html">Reference<\/a><\/li><\/ol>/);
  // The 404 page is in no group: it takes the home page's tab and draws no trail.
  const missing = render("404", { sourceUrl: "" });
  assert.match(missing, /<a href="index.html" aria-current="true">Get started<\/a>/);
  assert.match(missing, /<ol><li><a href="index.html">Get started<\/a><\/li><\/ol>/);
});

test("the article holds the page's own HTML and nothing the shell adds", () => {
  const html = render("guides/tools");
  assert.equal(between(html, "<article>", "</article>"), "<article><h1 id=\"t\">Title</h1><p>Body.</p></article>");
  assert.equal((html.match(/<article>/g) ?? []).length, 1);
});

test("On this page: a right-hand column and a collapsed copy above the article (moved under the H1 by the script)", () => {
  const html = render("guides/tools");
  assert.match(html, /<aside class="toc" aria-label="On this page"><div class="toc-title">On this page<\/div><a href="#first">First<\/a><a href="#deeper" class="d3">Deeper<\/a><\/aside>/);
  assert.match(html, /<details class="toc-inline"><summary>On this page<\/summary><nav aria-label="On this page"><a href="#first">First<\/a><a href="#deeper" class="d3">Deeper<\/a><\/nav><\/details><article>/);
  // Under the H1, or under the badge row when the page has one (blocks/directives/page.mjs).
  assert.match(SCRIPT, /\(nx&&nx\.classList\.contains\('page-badges'\)\?nx:h1\)\.after\(inline\)/);
  const bare = render("guides/tools", { headings: [{ depth: 1, text: "Title", id: "t" }] });
  assert.doesNotMatch(bare, /class="toc"|class="toc-inline"/);
});

test("theme: a head script applies the stored choice before the body is parsed; the toggle holds all three icons", () => {
  const html = render("guides/tools");
  const head = between(html, "<head>", "</head>");
  assert.ok(head.includes(HEAD_SCRIPT), "the theme script is in <head>");
  assert.ok(html.indexOf(HEAD_SCRIPT) < html.indexOf("<body>"));
  assert.match(HEAD_SCRIPT, /getItem\('omega-docs-theme'\)/);
  assert.match(HEAD_SCRIPT, /t==='light'\|\|t==='dark'/);
  assert.match(HEAD_SCRIPT, /try\{.*\}catch\(e\)\{\}/, "storage that throws (private mode) must not break the page");
  assert.doesNotMatch(html, /<html[^>]*data-theme/, "no theme is hard-coded: no key means system");
  assert.match(html, /<button class="icon-btn" id="theme-toggle" type="button" aria-label="Colour theme: system" title="Colour theme: system"><svg class="i i-system"[^]*?<svg class="i i-light"[^]*?<svg class="i i-dark"/);
  // Each mode has CSS: tokens and colour-scheme for a forced theme, and the icon it shows.
  for (const selector of [':root[data-theme="dark"]', ':root[data-theme="light"]', "@media (prefers-color-scheme: dark)"]) assert.ok(STYLES.includes(selector), selector);
  assert.match(STYLES, /:root\[data-theme="dark"\]\{[^}]*color-scheme:dark;/);
  assert.match(STYLES, /:root:not\(\[data-theme\]\) #theme-toggle \.i-system/);
});

test("skip link first, to <main id=content>; banner with a dismiss button and a link only to a page that exists", () => {
  const html = render("guides/tools");
  assert.match(html, /<body>\n<a class="skip-link" href="#content">Skip to content<\/a>\n<div class="banner"/);
  assert.match(html, /<main id="content" tabindex="-1">/);
  assert.match(html, new RegExp(`<button class="banner-close" type="button" data-banner="${BANNER.id}" aria-label="Dismiss announcement">`));
  assert.match(html, /Pre-release: build from source\. <a href="\.\.\/installation.html">Installation →<\/a><\/p>/);
  assert.match(HEAD_SCRIPT, new RegExp(`getItem\\('omega-docs-banner'\\)==='${BANNER.id}'\\)d\\.classList\\.add\\('banner-off'\\)`));
  const noInstall = TABBED.map((group) => ({ ...group, items: group.items.filter((entry) => entry.page?.slug !== "installation") }));
  assert.match(render("guides/tools", { groups: noInstall }), /Pre-release: build from source\.<\/p>/, "no link to a page that is not built");
});

test("mobile: the menu button controls the drawer, and a backdrop is ready for it", () => {
  const html = render("guides/tools");
  assert.match(html, /<div class="mobile-bar">\n {4}<button class="icon-btn" id="menu-toggle" type="button" aria-label="Open navigation" aria-controls="sidebar" aria-expanded="false">/);
  assert.match(html, /<div class="backdrop" hidden><\/div>/);
  for (const selector of [".mobile-bar{display:flex", "nav.side.open{", "html.drawer-open{overflow:hidden}", "visibility:hidden", ".skip-link:focus", "[hidden]{display:none!important}"]) {
    assert.ok(STYLES.includes(selector), `CSS for ${selector}`);
  }
});

test("mobile: the drawer owns viewport-bounded scrolling and keeps its controls clear of safe areas", () => {
  const mobile = STYLES.slice(STYLES.indexOf("@media (max-width:860px)"));
  const drawer = /nav\.side\{([^}]+)\}/.exec(mobile)?.[1] ?? "";
  assert.match(drawer, /height:100vh;height:100dvh/, "vh fallback precedes dynamic viewport height");
  assert.match(drawer, /overflow-y:auto/);
  assert.match(drawer, /overscroll-behavior:contain/);
  assert.match(drawer, /env\(safe-area-inset-bottom,0px\)/);
  const header = /\.side-head\{([^}]+)\}/.exec(mobile)?.[1] ?? "";
  assert.match(header, /env\(safe-area-inset-top,0px\)/);
});

test("long pagination labels and prose links wrap instead of widening the document", () => {
  const pager = /\.pager a\{([^}]+)\}/.exec(STYLES)?.[1] ?? "";
  assert.match(pager, /min-width:0/);
  assert.match(pager, /overflow-wrap:anywhere/);
  assert.ok(STYLES.includes("article :not(pre)>code,article a{overflow-wrap:anywhere}"));
});

test("Copy page: the .md twin and link copy; Open in only under an absolute --base-url, GitHub only with --repo-public (A4 E12)", () => {
  const html = render("guides/tools");
  const menu = between(html, '<details class="page-actions"', "</details>");
  assert.match(menu, /<button type="button" data-copy="md" data-src="\.\.\/guides\/tools.md" hidden>/, "hidden until the script sees http(s)");
  assert.match(menu, /<a href="\.\.\/guides\/tools.md">/);
  assert.match(menu, /<button type="button" data-copy="link">/);
  assert.doesNotMatch(menu, /Open in|chatgpt|claude\.ai|cursor\.com|data-ask/, "a relative build has no URL another service could read");
  assert.doesNotMatch(menu, /github\.com|Open on GitHub/, "no repository link unless the repository is public");
  const publicRepo = between(render("guides/tools", { buildInfo: { repoPublic: true } }), '<details class="page-actions"', "</details>");
  assert.match(publicRepo, new RegExp(`<a href="${REPO}/blob/v9/docs/public-docs/guides/tools.md" target="_blank" rel="noopener noreferrer">`));

  const absolute = render("guides/tools", { root: "https://docs.example.com/", href: (to) => `https://docs.example.com/${to}.html` });
  const prompt = encodeURIComponent(ASK_PROMPT.replace("{url}", "https://docs.example.com/guides/tools.md"));
  assert.ok(absolute.includes(`<a href="https://claude.ai/new?q=${prompt}" target="_blank"`), "a static Claude link naming the twin");
  assert.ok(absolute.includes(`<a href="https://chatgpt.com/?q=${prompt}" target="_blank"`), "a static ChatGPT link");
  assert.ok(absolute.includes(`<a href="https://cursor.com/link/prompt?text=${prompt}" target="_blank"`), "a static Cursor link");
  assert.match(absolute, /data-src="https:\/\/docs\.example\.com\/guides\/tools\.md"/);
});

test("feedback links use the page's source at the build's ref, only with --repo-public; a page with no source gets neither, nor the menu", () => {
  const cookbook = { sourcePath: "examples/cookbook/01-hello/README.md", sourceUrl: `${REPO}/blob/v9/examples/cookbook/01-hello/README.md` };
  assert.doesNotMatch(render("cookbook/01-hello", cookbook), /class="page-foot"|\/edit\/|issues\/new/, "no repository links unless it is public");
  const html = render("cookbook/01-hello", { ...cookbook, buildInfo: { repoPublic: true } });
  assert.match(html, new RegExp(`<a href="${REPO}/edit/v9/examples/cookbook/01-hello/README.md" target="_blank" rel="noopener noreferrer">.*Suggest an edit</a>`));
  assert.match(html, /issues\/new\?title=Docs%3A%20Title%20of%20cookbook%2F01-hello&amp;body=Page%3A%20examples%2Fcookbook%2F01-hello%2FREADME.md/);
  const missing = render("404", { sourceUrl: "" });
  assert.doesNotMatch(missing, /class="page-foot"|class="page-actions"/);
});

test("the build carries NAV's tab keys to the shell (pages.mjs); groups without one, and More, join the tab before", async (t) => {
  const fixture = await makeFixture(t);
  // Its own NAV, over the fixture's pages, so this test does not follow the site's real NAV.
  const nav = [
    { tab: "Start", title: "Start here", items: ["index", "installation"] },
    { tab: "Learn", title: "Tutorials", items: [{ page: "tutorials/index", title: "Overview" }, "tutorials/*"] },
    { title: "Guides", items: ["guides/agents", { title: "Integrations", items: ["guides/integrations/*"] }] },
    { tab: "Look up", title: "Reference", items: ["reference/cli", "reference/memory/*"] }
  ];
  const result = await build(fixture, { nav });
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.groups.map((group) => [group.title, group.tab ?? null]),
    [["Start here", "Start"], ["Tutorials", "Learn"], ["Guides", null], ["Reference", "Look up"], ["More", null]]
  );
  const gateway = await read(fixture, "guides/integrations/gateway");
  assert.match(
    gateway,
    /<nav class="tabs" aria-label="Sections"><a href="\.\.\/\.\.\/index.html">Start<\/a><a href="\.\.\/\.\.\/tutorials\/index.html" aria-current="true">Learn<\/a><a href="\.\.\/\.\.\/reference\/cli.html">Look up<\/a><\/nav>/
  );
  assert.match(gateway, /<ol><li><a href="\.\.\/\.\.\/tutorials\/index.html">Learn<\/a><\/li><li>Guides<\/li><li>Integrations<\/li><\/ol>/);
  const side = between(gateway, '<nav class="side"', "</nav>");
  assert.deepEqual([...side.matchAll(/<div class="group-title">([^<]+)<\/div>/g)].map((m) => m[1]), ["Tutorials", "Guides"]);
  // deploy/docker is in no NAV group, so it lands under More, which joins Look up, the last tab.
  assert.match(await read(fixture, "deploy/docker"), /aria-current="true">Look up<\/a>/);
});

test("client JS: the site stays within 12 KB with the head script counted, and the shell's own parts within 6 KB", () => {
  new Function(SCRIPT); // every part together must parse: a syntax error in one part stops them all
  const SHELL_PARTS = ["10-theme.js", "15-banner.js", "20-menu.js", "25-sidebar.js", "50-toc.js", "60-page-actions.js"];
  const parts = assetParts("js");
  const shell = parts.filter((part) => SHELL_PARTS.some((name) => part.name.endsWith(`/${name}`)));
  assert.equal(shell.length, SHELL_PARTS.length, "a shell JS part is missing");
  const shellBytes = shell.reduce((total, part) => total + Buffer.byteLength(part.text), 0) + Buffer.byteLength(HEAD_SCRIPT);
  const siteBytes = Buffer.byteLength(SCRIPT) + Buffer.byteLength(HEAD_SCRIPT);
  assert.ok(shellBytes <= 6 * 1024, `the shell's JS is ${shellBytes} bytes, over its 6,144-byte share`);
  assert.ok(siteBytes <= 12 * 1024, `the site's JS is ${siteBytes} bytes, over the 12,288-byte budget`);
});
