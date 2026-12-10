/**
 * Packet B7 (A4.5, A4.12, A4-CR2/CR3), the page chrome and the client code (the blocks are in
 * tests/b7-blocks.test.mjs):
 *
 *   - page chrome (shell/_page-tools.mjs and its helpers): Open in Claude/ChatGPT/Cursor
 *     only under an absolute `--base-url`, GitHub/Report/Suggest only with `--repo-public`,
 *     the "Last changed" line, and emit/build-info.mjs which hands the build to the chrome;
 *   - client code: "Ask about this section/code" (assets/js/70-actions.js), the WebMCP
 *     loader and its lazy chunk (assets/js/_webmcp.js, emitted as webmcp.js), print,
 *     contrast and forced-colours CSS, and the first-load JS budget.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { buildInfo, evidenceCommit, headCommit } from "../emit/build-info.mjs";
import { assetParts } from "../shell/_assets.mjs";
import { ASK_PROMPT, OPEN_IN, openInLinks } from "../shell/_actions.mjs";
import { changeDate, lastChangedHtml } from "../shell/_last-changed.mjs";
import { pageFootHtml, reportUrl } from "../shell/_page-tools.mjs";
import { STYLES } from "../shell/index.mjs";
import { build, makeFixture, read, REAL_ROOT, REPO } from "./_fixture.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";

// ---------------------------------------------------------------- page chrome

test("Open in Claude, ChatGPT and Cursor: only for an absolute twin URL, with the prompt naming it", () => {
  assert.deepEqual(openInLinks("../guides/tools.md"), []);
  assert.deepEqual(openInLinks("/omega/guides/tools.md"), [], "a site-relative base is not a URL another service can read");
  const links = openInLinks("https://docs.example.com/guides/tools.md");
  assert.deepEqual(links.map((link) => link.label), ["Open in Claude", "Open in ChatGPT", "Open in Cursor"]);
  const prompt = encodeURIComponent("Read https://docs.example.com/guides/tools.md and help me with: ");
  assert.deepEqual(links.map((link) => link.href), OPEN_IN.map((target) => `${target.base}${prompt}`));
  assert.equal(ASK_PROMPT, "Read {url} and help me with: ");
});

test("the build: no Open-in or repository links by default; Open-in under an absolute base; repository links with repoPublic", async (t) => {
  const plain = await makeFixture(t);
  assert.equal((await build(plain)).ok, true);
  const page = await read(plain, "guides/agents");
  assert.doesNotMatch(page, /Open in (Claude|ChatGPT|Cursor)|Open on GitHub|Suggest an edit|Report a problem|\/edit\/dev\//);

  const hosted = await makeFixture(t);
  assert.equal((await build(hosted, { baseUrl: "https://docs.example.com" })).ok, true);
  const hostedPage = await read(hosted, "guides/agents");
  const prompt = encodeURIComponent("Read https://docs.example.com/guides/agents.md and help me with: ");
  for (const base of ["https://claude.ai/new?q=", "https://chatgpt.com/?q=", "https://cursor.com/link/prompt?text="]) {
    assert.ok(hostedPage.includes(`href="${base}${prompt}"`), base);
  }
  assert.doesNotMatch(hostedPage, /Open on GitHub|Suggest an edit/);

  const open = await makeFixture(t);
  assert.equal((await build(open, { repoPublic: true, docVersion: SHA })).ok, true);
  const openPage = await read(open, "guides/agents");
  assert.match(openPage, new RegExp(`<a href="${REPO}/blob/dev/docs/public-docs/guides/agents.md" target="_blank" rel="noopener noreferrer">.*Open on GitHub`));
  assert.match(openPage, /<div class="page-foot"><span class="pf-ask">Something wrong\?<\/span><a href="[^"]*issues\/new\?[^"]*"[^>]*>.*?Report a problem<\/a><a href="[^"]*\/edit\/dev\/docs\/public-docs\/guides\/agents\.md"[^>]*>.*?Suggest an edit<\/a><\/div>/);
  assert.ok(openPage.includes(encodeURIComponent(`Doc version: ${SHA}`)), "the report names the doc version");
  assert.match(openPage, /<p class="last-changed">Built from <code title="0123456789abcdef0123456789abcdef01234567">0123456789ab<\/code><\/p>/);
  assert.doesNotMatch(await readFile(path.join(open.out, "404.html"), "utf8"), /class="page-foot"|class="last-changed"/);
});

test("Last changed: the content date (B10's page.lastChanged) and the commit, Tested at only with CI evidence", () => {
  assert.deepEqual(changeDate("2026-09-24"), { iso: "2026-09-24", uncommitted: false });
  assert.deepEqual(changeDate("2026-09-24T21:30:00+05:30"), { iso: "2026-09-24", uncommitted: false });
  assert.deepEqual(changeDate(new Date("2026-09-20T10:00:00Z")), { iso: "2026-09-20", uncommitted: false });
  assert.deepEqual(changeDate({ date: "2026-09-24", uncommitted: true }), { iso: "2026-09-24", uncommitted: true });
  assert.equal(changeDate(undefined), null);
  assert.equal(changeDate("not a date"), null);
  assert.equal(changeDate({ date: null, uncommitted: true }), null, "an uncommitted source has no day, not 1970-01-01");

  const page = { slug: "x", title: "X", sourcePath: "docs/public-docs/x.md", sourceUrl: `${REPO}/blob/dev/docs/public-docs/x.md` };
  assert.equal(lastChangedHtml(page), "", "nothing computed, nothing said");
  assert.equal(
    lastChangedHtml({ ...page, lastChanged: "2026-09-24", buildInfo: { testedAt: SHA, docVersion: "ffff" } }),
    `<p class="last-changed">Last changed <time datetime="2026-09-24">2026-09-24</time> · Tested at <code title="${SHA}">0123456789ab</code></p>`
  );
  assert.match(lastChangedHtml({ ...page, lastChanged: { date: "2026-09-24", uncommitted: true } }), /2026-09-24<\/time> <span class="lc-note">\(uncommitted\)<\/span><\/p>$/);
  // B10's shape: a date string, or null with lastChangedStatus "uncommitted", never the build date.
  assert.equal(
    lastChangedHtml({ ...page, lastChanged: null, lastChangedStatus: "uncommitted", buildInfo: { docVersion: SHA } }),
    `<p class="last-changed">Last changed: <span class="lc-note">uncommitted</span> · Built from <code title="${SHA}">0123456789ab</code></p>`
  );
  assert.equal(lastChangedHtml({ ...page, lastChanged: null, lastChangedStatus: "no-history" }), "");
  assert.equal(pageFootHtml({ page: { ...page, lastChanged: "2026-09-24" }, repoUrl: REPO }), '<p class="last-changed">Last changed <time datetime="2026-09-24">2026-09-24</time></p>');
  assert.equal(pageFootHtml({ page: { ...page, sourceUrl: "", lastChanged: "2026-09-24" }, repoUrl: REPO }), "", "the 404 page gets no rows");
  assert.match(reportUrl(page, REPO, SHA), /^https:\/\/github\.com\/future-agi\/omega\/issues\/new\?title=Docs%3A%20X&body=Page%3A%20docs%2Fpublic-docs%2Fx\.md%0ADoc%20version%3A%200123/);
});

test("build-info: repoPublic only when the flag is true, docVersion from the build or git HEAD, testedAt from evidence", () => {
  assert.deepEqual(buildInfo({ config: {}, repoRoot: os.tmpdir() }), { repoPublic: false, docVersion: "", testedAt: "" });
  assert.deepEqual(buildInfo({ config: { repoPublic: "yes", docVersion: SHA, testedAt: "abc" }, repoRoot: os.tmpdir() }), {
    repoPublic: false,
    docVersion: SHA,
    testedAt: "abc"
  });
  assert.equal(buildInfo({ config: { repoPublic: true }, repoRoot: os.tmpdir() }).repoPublic, true);
  const evidence = { schema: "omega-docs-evidence/1", sha: SHA, dirty: false, ci: true, runners: {}, files: {} };
  assert.equal(evidenceCommit(evidence), SHA, "the commit the tests ran at, from docs-evidence.json");
  assert.equal(buildInfo({ config: { evidence }, repoRoot: os.tmpdir() }).testedAt, SHA);
  assert.equal(evidenceCommit({ ...evidence, schema: "other/1" }), "");
  assert.equal(evidenceCommit(path.join(os.tmpdir(), "no-such-evidence.json")), "");
  assert.match(headCommit(REAL_ROOT), /^[0-9a-f]{40}$/, "this checkout's HEAD");
  assert.equal(headCommit(path.join(REAL_ROOT, "docs")), "", "a directory inside a checkout is not its root");
});

// ---------------------------------------------------------------- client code

function fakePage({ modelContext } = {}) {
  const copied = [];
  const appended = [];
  const element = () => ({
    attributes: {},
    setAttribute(key, value) {
      this.attributes[key] = value;
    }
  });
  const holder = (extra) => ({
    ...extra,
    buttons: [],
    appendChild(child) {
      this.buttons.push(child);
      return child;
    }
  });
  const next = { tagName: "H2" };
  const para = { tagName: "P", innerText: "Run the tool.", nextElementSibling: { tagName: "UL", innerText: "one\ntwo", nextElementSibling: next } };
  const heading = holder({ tagName: "H2", id: "set-up", textContent: "#Set up", nextElementSibling: para });
  const code = { textContent: "const a = 1;" };
  const head = holder({
    querySelector: (selector) =>
      ({ ".code-source a": { href: `${REPO}/blob/dev/examples/docs/a.ts#L1-L2` }, ".code-tested": { title: "CI runs examples/docs/a.test.ts" } })[selector] ?? null,
    parentNode: { querySelector: (selector) => (selector === "code" ? code : null) }
  });
  const article = { querySelectorAll: (selector) => ({ "h2[id]": [heading], ".code-head": [head] })[selector] ?? [] };
  const document = {
    querySelector: (selector) => (selector === "article" ? article : null),
    createElement: element,
    head: { appendChild: (child) => (appended.push(child), child) }
  };
  const navigator = { clipboard: { writeText: (text) => (copied.push(text), Promise.resolve()) }, modelContext };
  const context = { document, navigator, window: { OMEGA_ROOT: "../" }, location: { href: "https://docs.example.com/guides/tools.html#top" }, setTimeout: () => 0 };
  return { context, copied, appended, heading, head };
}

const ACTIONS = assetParts("js").find((part) => part.name.endsWith("/70-actions.js"));

test("Ask about this section / this code: a button per H2 and per code title bar, copying a prompt with the text, URL and MCP hint", async () => {
  const page = fakePage();
  vm.runInNewContext(ACTIONS.text, page.context);
  const [ask] = page.heading.buttons;
  assert.equal(ask.className, "ask");
  assert.equal(ask.textContent, "Ask");
  assert.equal(ask.attributes["aria-label"], "Ask about this section");
  ask.onclick();
  await Promise.resolve();
  assert.equal(
    page.copied[0],
    "Help me with this section of the Omega docs, https://docs.example.com/guides/tools.html#set-up\n\n## Set up\n\nRun the tool.\n\none\ntwo" +
      "\n\nMore: node scripts/docs/mcp/server.mjs"
  );
  assert.equal(ask.textContent, "Copied");
  const [askCode] = page.head.buttons;
  assert.equal(askCode.attributes["aria-label"], "Ask about this code");
  askCode.onclick();
  assert.equal(
    page.copied[1],
    `Help me with this code of the Omega docs, https://docs.example.com/guides/tools.html\nFile: ${REPO}/blob/dev/examples/docs/a.ts#L1-L2` +
      "\nTested: CI runs examples/docs/a.test.ts\n\nconst a = 1;\n\nMore: node scripts/docs/mcp/server.mjs"
  );
  assert.deepEqual(page.appended, [], "no WebMCP in this browser: nothing is loaded");
});

test("WebMCP: the page loads webmcp.js only when the browser has registerTool; the chunk registers search_docs and get_page", async (t) => {
  const page = fakePage({ modelContext: { registerTool() {} } });
  vm.runInNewContext(ACTIONS.text, page.context);
  assert.equal(page.appended.length, 1);
  assert.equal(page.appended[0].src, "../webmcp.js");

  const fixture = await makeFixture(t);
  assert.equal((await build(fixture)).ok, true);
  const chunk = await readFile(path.join(fixture.out, "webmcp.js"), "utf8");
  assert.ok(Buffer.byteLength(chunk) <= 8 * 1024, "a lazy chunk stays within 8 KB (A4 E10)");
  assert.doesNotMatch(await read(fixture, "guides/agents"), /registerTool\(\{/, "the chunk itself is not inlined");

  const tools = [];
  const fetched = [];
  const OmegaSearch = {
    search: async (query) => ({
      pages: [{ title: "Tools", path: "guides/tools.html", crumb: "Guides", hits: [{ title: "Set up", path: "guides/tools.html#set-up", lead: `about ${query}` }] }]
    })
  };
  const context = {
    navigator: { modelContext: { registerTool: (tool) => tools.push(tool) } },
    document: {},
    window: { OMEGA_ROOT: "../", OmegaSearch },
    OmegaSearch,
    location: { href: "https://docs.example.com/guides/agents.html" },
    URL,
    fetch: async (url) => (fetched.push(url), { ok: true, status: 200, text: async () => `# Page at ${url}` })
  };
  vm.runInNewContext(chunk, context);
  assert.deepEqual(tools.map((tool) => tool.name), ["search_docs", "get_page"]);
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.inputSchema.type, "object");
  }
  const search = await tools[0].execute({ query: "approval" });
  assert.deepEqual(JSON.parse(search.content[0].text), [
    { title: "Tools", url: "https://docs.example.com/guides/tools.html", section: "Guides", hits: [{ title: "Set up", url: "https://docs.example.com/guides/tools.html#set-up", lead: "about approval" }] }
  ]);
  const got = await tools[1].execute({ path: "/guides/tools.html" });
  assert.equal(got.content[0].text, "# Page at https://docs.example.com/guides/tools.md");
  for (const bad of ["../secrets", "https://evil.example/x", "guides/../../etc", ""]) {
    const refused = await tools[1].execute({ path: bad });
    assert.equal(refused.isError, true, bad);
  }
  assert.deepEqual(fetched, ["https://docs.example.com/guides/tools.md"], "a refused path is never fetched");
});

/**
 * What B7 took out of the first-load script: the Open-in fill loop of assets/js/60-page-actions.js
 * (235 bytes), dead once the Open-in links are written at build time or not at all (A4 E12).
 */
const B7_REMOVED_BYTES = 235;

test("first-load JS: B7's net growth stays within the 1 KB A4 allows; the styles carry print, contrast, forced colours and :target", () => {
  const added = Buffer.byteLength(ACTIONS.text) + 1; // the part, and the blank line that joins it
  const pageActions = assetParts("js").find((part) => part.name.endsWith("/60-page-actions.js"));
  assert.doesNotMatch(pageActions.text, /data-ask|data-prompt/, "the Open-in fill is gone, so its bytes are not counted twice");
  assert.ok(added - B7_REMOVED_BYTES <= 1024, `B7 adds ${added - B7_REMOVED_BYTES} bytes of first-load JS, over the 1,024 A4 allows`);
  for (const rule of [
    "@media print{",
    ".tabs .tab-panel[hidden]",
    "details::details-content",
    "@media (prefers-contrast:more)",
    "@media (forced-colors:active)",
    ".code-block .ln:target",
    ".term-def",
    ".retired-banner",
    ".glance",
    ".learn",
    "figure.model-view"
  ]) {
    assert.ok(STYLES.includes(rule), rule);
  }
});
