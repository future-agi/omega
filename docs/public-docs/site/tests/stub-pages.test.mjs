/**
 * A page with `status=stub` is still being written: it renders (with its Draft badge) but search,
 * the sitemap and every llms file leave it out, while a ready page is in all of them.
 *
 *   node --test docs/public-docs/site/tests/stub-pages.test.mjs
 */

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { build, makeFixture, read } from "./_fixture.mjs";

const ABSOLUTE = "https://docs.example.com/omega";
const READY = "# Ready widget\n<!-- page: type=how-to status=ready -->\n\nQuuxium widgets are ready to use.\n";
const STUB = "# Draft widget\n<!-- page: type=how-to status=stub -->\n\nZorblax widgets are still being written.\n";

async function filesUnder(directory, prefix = "") {
  const found = [];
  for (const entry of await readdir(path.join(directory, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await filesUnder(directory, relative)));
    else found.push(relative);
  }
  return found;
}

test("a stub page renders but is absent from search, the sitemap and every llms file; a ready page is present", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/ready-widget.md": READY,
    "docs/public-docs/guides/draft-widget.md": STUB
  });
  const nav = [
    { tab: "Start", title: "Start here", items: ["index", "installation"] },
    { tab: "Learn", title: "Guides", items: ["guides/ready-widget", "guides/draft-widget"] }
  ];
  await build(fixture, { baseUrl: ABSOLUTE, nav });
  const html = await read(fixture, "guides/draft-widget");
  assert.match(html, /badge-stub/, "the stub still renders with its Draft badge");

  const files = await filesUnder(fixture.out);
  const searchFiles = files.filter((file) => file.startsWith("search/") || file === "search-index.json" || file === "api/search.json");
  const llmsFiles = files.filter((file) => /^llms[\w-]*\.txt$/.test(file));
  assert.ok(searchFiles.length > 0 && llmsFiles.includes("llms.txt") && llmsFiles.includes("llms-small.txt") && llmsFiles.includes("llms-full.txt"));
  const text = async (file) => readFile(path.join(fixture.out, ...file.split("/")), "utf8");

  const searchText = (await Promise.all(searchFiles.map(text))).join("\n");
  assert.doesNotMatch(searchText, /draft-widget|Draft widget|zorblax/i, "search does not offer a stub");
  assert.match(searchText, /ready-widget/, "search offers a ready page");
  assert.match(searchText, /quuxium/i);

  const sitemap = await text("sitemap.xml");
  assert.doesNotMatch(sitemap, /draft-widget/);
  assert.match(sitemap, /guides\/ready-widget\.html/);

  for (const file of llmsFiles) {
    assert.doesNotMatch(await text(file), /draft-widget|Draft widget|zorblax/i, `${file} does not list a stub`);
  }
  assert.match(await text("llms.txt"), /guides\/ready-widget\.md/);
  assert.match(await text("llms-full.txt") + (await text("llms-full-learn.txt")), /Quuxium widgets/);
  assert.match(await text("llms-learn.txt"), /guides\/ready-widget\.md/);
});

test("llms-omega.txt lists only the Omega framework pages, within 100 KB, and llms.txt links it", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/how-to/retry.md": "# Retry a call\n<!-- page: type=how-to status=ready -->\n\nRetry a failed model call.\n",
    "docs/public-docs/concepts/index.md": "# Concepts\n<!-- page: type=concept status=ready -->\n\nWhat Omega is made of.\n",
    "docs/public-docs/chat/index.md": "# Chat\n<!-- page: type=how-to status=ready -->\n\nTalk to an agent.\n"
  });
  const nav = [
    { tab: "Start", title: "Start here", items: ["index", "installation", "concepts/index"] },
    { tab: "Learn", title: "Guides", items: ["guides/agents", "how-to/retry", "chat/index"] }
  ];
  await build(fixture, { nav });
  const omega = await readFile(path.join(fixture.out, "llms-omega.txt"), "utf8");
  const listed = [...omega.matchAll(/^- \[[^\]]+\]\(([^)]+)\)/gm)].map((match) => match[1]);
  assert.ok(listed.includes("concepts/index.md") && listed.includes("how-to/retry.md"), "Omega pages are listed");
  for (const page of listed) assert.match(page, /^(get-started|concepts|components|how-to|tutorials|reference|integrations|deploy|memory)\//, `${page} is outside the Omega directories`);
  for (const outside of ["index.md", "installation.md", "chat/index.md", "guides/agents.md"]) assert.ok(!listed.includes(outside), `${outside} is not listed`);
  assert.ok(Buffer.byteLength(omega) <= 100 * 1024);
  const index = await readFile(path.join(fixture.out, "llms.txt"), "utf8");
  assert.match(index, /\[llms-omega\.txt\]\(llms-omega\.txt\)/);
});
