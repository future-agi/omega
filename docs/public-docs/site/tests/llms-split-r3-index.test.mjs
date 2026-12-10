import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { CAPS, packTarget } from "../emit/_llms.mjs";
import { llmsFiles } from "../emit/llms.mjs";
import { BASE_TREE, build, makeFixture } from "./_fixture.mjs";

const META = "<!-- page: type=how-to status=ready evidence=ci applies-to=sdk -->";
const start = { tab: "Start", title: "Overview", items: ["index"] };
const page = (title, lead) => `# ${title}\n${META}\n\n${lead}\n\n## Steps\n\n${"Read the output of the step. ".repeat(20)}\n`;
const twins = (text) => [...text.matchAll(/^- \[[^\n]+?\]\(([^)\s]+\.md)\)/gm)].map((match) => match[1]);

async function siteOf(t, pages, nav) {
  const overrides = Object.fromEntries(Object.keys(BASE_TREE).map((file) => [file, null]));
  for (const [slug, source] of Object.entries({ index: page("Welcome", "Browse the guides by topic."), ...pages })) {
    overrides[`docs/public-docs/${slug}.md`] = source;
  }
  const fixture = await makeFixture(t, overrides);
  const result = await build(fixture, { nav: [start, ...nav], includes: [] });
  assert.ok(result.written, JSON.stringify(result.problems));
  return {
    read: (file) => readFile(path.join(fixture.out, file), "utf8"),
    names: () => readdir(fixture.out),
    site: () => ({
      ...result,
      repoRoot: fixture.root,
      config: { baseUrl: "", repoUrl: "https://github.com/future-agi/omega", repoRef: "dev", docVersion: "v" },
      shell: { siteTitle: "Omega Developer Docs", groups: result.groups },
      gate: null,
      result: {}
    })
  };
}

const fullLead = "This guide covers the steps to configure the documentation workspace, review and publish the exported guides, and keep each reviewer in step with the release notes, " +
  "with settings to check, associated examples, and output to compare when validating the documentation workspace";

async function splitSite(t) {
  const pages = {};
  const guides = Array.from({ length: 215 }, (_, i) => {
    const n = i + 1;
    const slug = `guides/guide-${n}`;
    pages[slug] = page(`Guide ${n}`, `Guide ${n}: ${fullLead}.`);
    return slug;
  });
  const guideGroups = [
    { tab: "Guides", title: "Setup", items: guides.slice(0, 20) },
    { tab: "Guides", title: "Retrieval", items: guides.slice(20, 195) },
    { tab: "Guides", title: "Publishing", items: guides.slice(195) }
  ];
  pages["reference/sdk"] = page("SDK", "Explore the SDK methods.");
  pages["reference/cli"] = page("CLI", "Explore the CLI commands.");
  return siteOf(t, pages, [
    ...guideGroups,
    { tab: "Reference", title: "SDK", items: ["reference/sdk"] },
    { tab: "Reference", title: "CLI", items: ["reference/cli"] }
  ]);
}

test("Groups names each index part that holds Retrieval and marks continuations", async (t) => {
  const { read } = await splitSite(t);
  const first = "llms-guides.txt";
  const second = "llms-guides-2.txt";
  for (const name of [first, second]) assert.match(await read(name), /\n## Retrieval\b/);
  const line = (await read("llms.txt")).match(/^Groups: .*Retrieval.*$/m)?.[0];
  assert.equal(line, `Groups: [${first}](${first}): Setup, Retrieval (continued in ${second}); [${second}](${second}): Retrieval (continued), Publishing`);
});

test("section index headers give page ordinals and the sidebar groups in each part", async (t) => {
  const { read } = await splitSite(t);
  const first = await read("llms-guides.txt");
  const second = await read("llms-guides-2.txt");
  const cut = twins(first).length;
  assert.ok(cut > 20 && cut < 195, `Retrieval spans the cut after page ${cut}`);
  assert.match(first.split("\n")[2], new RegExp(`pages 1-${cut} of 215; groups: Setup, Retrieval`));
  assert.match(second.split("\n")[2], new RegExp(`pages ${cut + 1}-215 of 215; groups: Retrieval \\(continued from part 1\\), Publishing`));
  assert.equal(twins(second).length, 215 - cut);
  for (const part of [first, second]) assert.ok(Buffer.byteLength(part) <= packTarget(CAPS["llms.txt"]));
});

test("split sidebar groups mark both ends of the cut in the part bodies", async (t) => {
  const { read } = await splitSite(t);
  assert.match(await read("llms-guides.txt"), /\nContinued in \[llms-guides-2\.txt\]\(llms-guides-2\.txt\)\.$/m);
  assert.match(await read("llms-guides-2.txt"), /\n## Retrieval \(continued from llms-guides\.txt\)\n/);
});

test("full-text parts start with a bulk export label and the routes to one page", async (t) => {
  const { site } = await splitSite(t);
  const { fullSection, fullSite } = CAPS;
  t.after(() => Object.assign(CAPS, { fullSection, fullSite }));
  CAPS.fullSection = 60 * 1024;
  CAPS.fullSite = 60 * 1024;
  const files = llmsFiles(site());
  const parts = Object.keys(files).filter((name) => name.startsWith("llms-full-"));
  assert.ok(parts.includes("llms-full-guides-2.txt"), parts.join(", "));
  for (const name of parts) {
    const header = files[name].split("\n")[2];
    assert.match(header, /^> Bulk export: /, name);
    assert.match(header, /\[llms\.txt\]\(llms\.txt\)/, name);
    assert.match(header, /section index/, name);
    assert.match(header, /\[llms-full\.txt\]\(llms-full\.txt\)/, name);
  }
});

test("Find one page precedes section headings in the listing and sections layouts", async (t) => {
  const { read: readListing } = await siteOf(t, {}, []);
  const { read: readSections } = await splitSite(t);
  const listing = await readListing("llms.txt");
  const sections = await readSections("llms.txt");
  assert.ok(twins(listing).includes("index.md"), "listing layout");
  assert.deepEqual(twins(sections), [], "sections layout");
  for (const text of [listing, sections]) {
    assert.match(text, /\n## Find one page\n\n1\. [^\n]+\n2\. .*Index:.*\n3\. .*\.md.*\n\n## Start\n/);
    assert.ok(Buffer.byteLength(text) <= CAPS["llms.txt"]);
  }
});

test("Find one page stays in sections layout when group lines exceed the cap", async (t) => {
  const pages = {};
  const nav = Array.from({ length: 55 }, (_, i) => {
    const slug = `guides/topic-${i}`;
    pages[slug] = page(`Topic ${i}`, `${fullLead}`);
    return { tab: "Guides", title: `Group ${i}: ${fullLead}`, items: [slug] };
  });
  const { site } = await siteOf(t, pages, nav);
  const cap = CAPS["llms.txt"];
  t.after(() => { CAPS["llms.txt"] = cap; });
  CAPS["llms.txt"] = 16 * 1024;
  const text = llmsFiles(site())["llms.txt"];
  assert.ok(Buffer.byteLength(text) <= CAPS["llms.txt"]);
  assert.doesNotMatch(text, /^Groups\b/m);
  assert.match(text, /\n## Find one page\n/);
});

test("duplicate titles use qualifiers distinct from the title and from each other", async (t) => {
  const { read, names } = await siteOf(t, {
    memory: page("Memory", "Choose a memory backend."),
    "help/memory": page("memory", "Troubleshoot memory."),
    "memory/alternatives": page("Memory", "Explore memory options.")
  }, [
    { tab: "Guides", title: "MEMORY", items: ["memory"] },
    { tab: "Guides", title: "Backends", items: ["memory/alternatives"] },
    { tab: "Help", title: "Troubleshooting", items: ["help/memory"] }
  ]);
  const normalize = (text) => text.trim().replace(/\s+/g, " ").toLowerCase();
  for (const name of (await names()).filter((file) => /^llms.*\.txt$/.test(file))) {
    assert.doesNotMatch(await read(name), /\[Memory\s*\(\s*Memory\s*\)\]/i, name);
  }
  const index = await read("llms.txt");
  const labels = [...index.matchAll(/^- \[(Memory \([^)]+\))\]\((?:memory(?:\/alternatives)?|help\/memory)\.md\)/gim)].map((match) => normalize(match[1]));
  assert.equal(labels.length, 3);
  assert.equal(new Set(labels).size, labels.length);
});

test("a one-part section names its index file once for all sidebar groups", async (t) => {
  const { read } = await splitSite(t);
  const line = (await read("llms.txt")).match(/^Groups[^\n]*llms-reference\.txt[^\n]*$/m)?.[0];
  assert.equal(line, "Groups (all in [llms-reference.txt](llms-reference.txt)): SDK, CLI");
});
