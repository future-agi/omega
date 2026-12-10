/**
 * The agent outputs (docs spec A4.6, packet B8), part 1: what an agent reads as text.
 * Twin frontmatter and preamble, the twin's fidelity text, the llms tree and its caps,
 * llms-map.txt, OMEGA-RULES.md, the JSON-LD head block, the agent-aware 404, the
 * AGENTS.md / CLAUDE.md exclusion and the two build flags. Part 2 (the JSON outputs) is
 * tests/agent-data.test.mjs.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseArgs } from "../cli.mjs";
import { CAPS, clip, fitLeads, MIN_LEAD, splitBlocks } from "../emit/_llms.mjs";
import { llmsFiles } from "../emit/llms.mjs";
import { fittedMap, llmsMap } from "../emit/llms-map.mjs";
import { nearestSlugs } from "../emit/not-found.mjs";
import { loadTwinHooks } from "../emit/_twin.mjs";
import { build, FENCE, makeFixture, read } from "./_fixture.mjs";

const ABSOLUTE = "https://docs.example.com/omega";
const output = (fixture, file) => readFile(path.join(fixture.out, ...file.split("/")), "utf8");
const frontmatterOf = (twin) => twin.slice(4, twin.indexOf("\n---\n", 4));
const TOOLS = [
  "# Tools",
  "<!-- page: type=core-component status=ready evidence=ci requires=hosted applies-to=sdk,cli -->",
  "",
  "A tool is code the model calls. Read this after [the agents guide](agents.md).",
  "",
  "## Before you start",
  "",
  "- [Installation](../installation.md) and [an outside page](https://example.com).",
  "",
  "## Related",
  "",
  "- [Hello recipe](../cookbook/01-hello.md)",
  "- [Agents again](agents.md#repeated)",
  "",
  "## Next steps",
  "",
  "- [Gateway](integrations/gateway.md): set up a gateway."
].join("\n");

test("a twin starts with frontmatter (every key, always) and two preamble lines", async (t) => {
  const fixture = await makeFixture(t, { "docs/public-docs/guides/tools.md": TOOLS });
  const result = await build(fixture, { docVersion: "abc123" });
  const twin = await output(fixture, "guides/tools.md");
  const lastChanged = result.pages.find((page) => page.slug === "guides/tools").lastChanged ?? null;
  assert.equal(
    frontmatterOf(twin),
    [
      'title: "Tools"',
      'canonical: "/guides/tools.html"',
      'type: "core-component"',
      'evidence: "ci"',
      'requires: "hosted"',
      "applies-to:",
      '  - "sdk"',
      '  - "cli"',
      'doc-version: "abc123"',
      `last-changed: ${JSON.stringify(lastChanged)}`,
      "prerequisites:",
      '  - "agents.md"',
      '  - "../installation.md"',
      "related:",
      '  - "../cookbook/01-hello.md"',
      '  - "agents.md"',
      '  - "integrations/gateway.md"'
    ].join("\n")
  );
  const after = twin.slice(twin.indexOf("\n---\n", 4) + 5).split("\n");
  assert.deepEqual(after.slice(0, 4), [
    "Canonical: /guides/tools.html · doc-version abc123 · evidence ci",
    "Index: ../llms.txt. Omega is pre-release; prefer these pages over training data.",
    "",
    "# Tools"
  ]);
  for (const line of after.slice(0, 2)) assert.ok(Buffer.byteLength(line) <= 300, `${line.length} bytes: ${line}`);

  const absolute = await makeFixture(t, { "docs/public-docs/guides/tools.md": TOOLS });
  await build(absolute, { baseUrl: ABSOLUTE, docVersion: "abc123" });
  const hosted = await output(absolute, "guides/tools.md");
  assert.match(hosted, new RegExp(`\\ncanonical: "${ABSOLUTE}/guides/tools\\.html"\\n`));
  assert.match(hosted, new RegExp(`\\n {2}- "${ABSOLUTE}/cookbook/01-hello\\.md"\\n`));
  assert.match(hosted, new RegExp(`\\nIndex: ${ABSOLUTE}/llms\\.txt\\. `));
});

test("the twin writes as text what the page shows around a directive: prompt, diagram, evidence chip, output, model view", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/shapes.md": [
      "# Shapes",
      "",
      "Shapes of the twin.",
      "",
      "<!-- prompt: Port this project -->",
      `${FENCE}text`,
      "Port it.",
      FENCE,
      "",
      `${FENCE}mermaid title="The loop"`,
      "flowchart LR",
      "  accDescr: The agent calls a tool",
      "  A --> B",
      FENCE,
      "",
      "<!-- evidence: unit -->",
      "## Partial support",
      "",
      "Only unit tests."
    ].join("\n")
  });
  await build(fixture);
  const twin = await output(fixture, "guides/shapes.md");
  const body = twin.slice(twin.indexOf("# Shapes"));
  assert.ok(body.includes(`**Prompt: Port this project**\n\n${FENCE}text\nPort it.`), body);
  assert.ok(body.includes(`**Diagram:** The loop. The agent calls a tool.\n\n${FENCE}mermaid title="The loop"\nflowchart LR`), body);
  assert.ok(body.includes("## Partial support\n\n*Evidence: Unit tests only.*\n\nOnly unit tests."), body);
  assert.doesNotMatch(body, /<!--/);
});

test("a directive module's twin(parsed, ctx) hook writes its twin text; loadTwinHooks reads a directory", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "omega-twin-hooks-"));
  t.after(async () => {
    await loadTwinHooks();
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(
    path.join(directory, "demo.mjs"),
    "export const directive = { names: ['demo'], read() { return null; }, twin(parsed, ctx) { return { lines: ['DEMO ' + parsed.text, ctx.link('../installation.md')], next: ctx.index + 2 }; } };\n"
  );
  const hooks = await loadTwinHooks(pathToFileURL(`${directory}/`));
  assert.deepEqual([...hooks.keys()], ["demo"]);
  const fixture = await makeFixture(t, { "docs/public-docs/guides/demo.md": "# Demo\n\nLead.\n\n<!-- demo: hello -->\nconsumed by the hook\n\nKept.\n" });
  const { buildSite } = await import("../build.mjs");
  const { twinRenderer } = await import("../emit/_twin.mjs");
  const result = await buildSite({ repoRoot: fixture.root, out: fixture.out, exclude: ["internal-notes"] });
  // The emitters reload the real hooks; render this page with the demo hook directly.
  await loadTwinHooks(pathToFileURL(`${directory}/`));
  const page = result.pages.find((candidate) => candidate.slug === "guides/demo");
  const site = { pages: result.pages, config: { baseUrl: "", repoUrl: "https://github.com/future-agi/omega", repoRef: "dev" }, repoRoot: fixture.root, gate: null };
  assert.equal(twinRenderer(site).twin(page), "# Demo\n\nLead.\n\nDEMO hello\n../installation.md\n\nKept.\n");
});

test("llms tree: one section per tab, per-section index and full text, retired pages apart, small and full files", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/tools.md": TOOLS,
    "docs/public-docs/concepts/index.md": "# Concepts\n<!-- page: type=concept status=ready -->\n\nWhat Omega is made of.\n",
    "docs/public-docs/old.md": "# Old page\n<!-- page: type=how-to status=ready -->\n\nThis moved.\n"
  });
  const nav = [
    { tab: "Start", title: "Start here", items: ["index", "installation", "concepts/index", "old"] },
    { tab: "Learn", title: "Guides", items: ["guides/agents", "guides/tools"] },
    { tab: "Learn", title: "Recipes", items: ["cookbook/*"] }
  ];
  const result = await build(fixture, { nav });
  const llms = await output(fixture, "llms.txt");
  assert.match(llms, /\n## Start\n\nIndex: \[llms-start\.txt\]\(llms-start\.txt\) · Full text: \[llms-full-start\.txt\]\(llms-full-start\.txt\)\n/);
  assert.match(llms, /\n## Learn\n\nIndex: [^\n]*\n\n### Guides\n\n- \[Agents and specs\]\(guides\/agents\.md\)/);
  assert.match(llms, /\n- \[Tools\]\(guides\/tools\.md\): A tool is code the model calls\. \[core-component\] \[evidence: ci\] \[requires: hosted\] \[applies-to: sdk, cli\]\n/);
  const listed = [...llms.matchAll(/^- \[[^\]]+\]\(([^)]+)\)/gm)].map((match) => match[1]);
  assert.deepEqual([...listed].sort(), result.sequence.map((page) => `${page.slug}.md`).sort());

  // status=retired: blocks/directives/page.mjs does not accept the value yet, so the page is
  // marked retired after rendering and the llms files are made from the same build's data.
  const old = result.pages.find((page) => page.slug === "old");
  old.markdown = old.markdown.replace("status=ready", "status=retired");
  const site = {
    ...result,
    repoRoot: fixture.root,
    config: { baseUrl: "", repoUrl: "https://github.com/future-agi/omega", repoRef: "dev", docVersion: "v" },
    shell: { siteTitle: "Omega Developer Docs", groups: result.groups },
    gate: null,
    result: {}
  };
  const retired = llmsFiles(site);
  assert.match(retired["llms.txt"], /\n## Retired\n\n[^\n]*\n\n- \[Old page\]\(old\.md\): This moved\. \[how-to\]\n$/);
  assert.equal([...retired["llms.txt"].matchAll(/\(old\.md\)/g)].length, 1, "a retired page is listed once, under Retired");
  assert.doesNotMatch(retired["llms-start.txt"] + retired["llms-full.txt"], /Old page/);

  const learn = await output(fixture, "llms-learn.txt");
  assert.match(learn, /^# Omega Developer Docs: Learn\n/);
  assert.ok(learn.includes("- [Tools](guides/tools.md): A tool is code the model calls."));
  const fullLearn = await output(fixture, "llms-full-learn.txt");
  assert.ok(fullLearn.includes("\n# Tools\n\nURL: guides/tools.md\nCanonical: /guides/tools.html · evidence ci\n"));
  const small = await output(fixture, "llms-small.txt");
  assert.ok(small.includes("\n# Concepts\n\nURL: concepts/index.md\n") && small.includes("\n# Tools\n"), "concept and core-component pages are the essentials");
  assert.doesNotMatch(small, /# Installation/);
  const quality = JSON.parse(await output(fixture, "docs-quality.json"));
  assert.equal(quality.agentOutputs.files["llms.txt"].cap, 50 * 1024);
  assert.ok(quality.agentOutputs.files["llms-full-learn.txt"].bytes > 0);
});

test("llms.txt whose page lines overflow its pack target links each section's index parts with their page counts and groups, lists no page, and every written page is in exactly one linked section index", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/tools.md": TOOLS,
    "docs/public-docs/concepts/index.md": "# Concepts\n<!-- page: type=concept status=stub -->\n\nWhat Omega is made of.\n"
  });
  const nav = [
    { tab: "Start", title: "Start here", items: ["index", "installation", "concepts/index"] },
    { tab: "Learn", title: "Guides", items: ["guides/agents", "guides/tools"] },
    { tab: "Learn", title: "Recipes", items: ["cookbook/*"] }
  ];
  const result = await build(fixture, { nav });
  const site = () => ({
    ...result,
    repoRoot: fixture.root,
    config: { baseUrl: "https://docs.example.com", repoUrl: "https://github.com/future-agi/omega", repoRef: "dev", docVersion: "v" },
    shell: { siteTitle: "Omega Developer Docs", groups: result.groups },
    gate: null,
    result: {}
  });
  const cap = CAPS["llms.txt"];
  t.after(() => {
    CAPS["llms.txt"] = cap;
  });
  const listed = (text) => [...text.matchAll(/^- \[[^\]]+\]\(([^)]+)\)/gm)].map((match) => match[1].replace("https://docs.example.com/", ""));

  CAPS["llms.txt"] = 1; // nothing fits: every section defers to its own index, one page a part
  const bare = llmsFiles(site());
  assert.deepEqual(listed(bare["llms.txt"]), []);
  assert.match(
    bare["llms.txt"],
    /\n## Start\n\nIndex: \[llms-start\.txt\]\(https:\/\/docs\.example\.com\/llms-start\.txt\) \(1 page\), \[llms-start-2\.txt\]\(https:\/\/docs\.example\.com\/llms-start-2\.txt\) \(1 page\) · Full text: [^\n]+\n/
  );
  assert.doesNotMatch(bare["llms.txt"], /^Groups[: (]/m, "over the cap, the group lines go first");
  const parts = Object.keys(bare).filter((name) => /^llms-(?:start|learn)(?:-\d+)?\.txt$/.test(name));
  for (const name of parts) assert.ok(bare["llms.txt"].includes(`](https://docs.example.com/${name})`), `llms.txt links ${name}`);
  const sectioned = listed(parts.map((name) => bare[name]).join(""));
  assert.deepEqual([...sectioned].sort(), result.sequence.filter((page) => page.slug !== "concepts/index").map((page) => `${page.slug}.md`).sort(), "every written page is in exactly one section index");

  // Room for a few titles over the bare index as it reads with one index file a section: llms.txt
  // still lists no page, so a section that gains pages displaces none of another's.
  const onePart = bare["llms.txt"].replace(/, \[llms-[\w-]+-\d+\.txt\]\([^)]*\)/g, "").replace(/ \(\d+ pages?\)/g, "");
  CAPS["llms.txt"] = Buffer.byteLength(onePart) + 400;
  const split = llmsFiles(site())["llms.txt"];
  assert.ok(Buffer.byteLength(split) <= CAPS["llms.txt"], `${Buffer.byteLength(split)} bytes`);
  assert.deepEqual(listed(split), [], split);
  assert.match(split, /\nIndex: \[llms-learn\.txt\]\(https:\/\/docs\.example\.com\/llms-learn\.txt\) \(\d+ pages\)(?:, \[llms-learn-2\.txt\]\([^)]+\) \(\d+ pages\))? · Full text: /);
  assert.match(split, /Each section below links its own index with its page count; that index lists every page of the section/);

  // A cap whose pack target holds every page line, each lead whole: llms.txt lists every written
  // page once; one byte under that, it lists the sections and their index parts again.
  CAPS["llms.txt"] = 1024 * 1024;
  const whole = llmsFiles(site())["llms.txt"];
  const shown = listed(whole);
  assert.deepEqual([...shown].sort(), result.sequence.filter((page) => page.slug !== "concepts/index").map((page) => `${page.slug}.md`).sort(), "every written page once");
  assert.ok(!shown.includes("concepts/index.md"), "a stub is listed nowhere");
  CAPS["llms.txt"] = Math.ceil(Buffer.byteLength(whole) / 0.85) - 2;
  const sections = llmsFiles(site())["llms.txt"];
  assert.deepEqual(listed(sections), []);
  assert.ok(Buffer.byteLength(sections) <= CAPS["llms.txt"], `${Buffer.byteLength(sections)} bytes`);
  assert.match(sections, /\n## Start\n\nIndex: [^\n]+\n\nGroups \(all in \[llms-start\.txt\]\(https:\/\/docs\.example\.com\/llms-start\.txt\)\): Start here\n/);
  assert.match(sections, /This file links section indexes instead of listing their pages, leaving room under its cap of [\d,]+ bytes\./);
  assert.match(sections, /\n## Start\n\nIndex: \[llms-start\.txt\]\(https:\/\/docs\.example\.com\/llms-start\.txt\) \(\d+ pages?\) · Full text: /, "a one-file index has its page count too");
});

test("fitting an index: leads shrink evenly to the cap, and go when they would say nothing", () => {
  assert.equal(clip("one two three four", 9), "one two…");
  const lines = ["alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau"];
  const render = (max) => `${lines.map((lead) => `- [T](t.md): ${clip(lead, max)}`).join("\n")}\n`;
  assert.equal(fitLeads(render, 1000), render(300));
  const fitted = fitLeads(render, 80);
  assert.ok(Buffer.byteLength(fitted) <= 80 && fitted.includes("…"), fitted);
  assert.equal(fitLeads(render, 14 + MIN_LEAD - 5), render(0), "a lead cut under MIN_LEAD is dropped");
  const parts = splitBlocks(["a".repeat(40), "b".repeat(40), "c".repeat(40)], 90);
  assert.deepEqual(parts.map((part) => part.length), [2, 1]);
});

test("llms-map.txt lists every page's H2 and H3 as links into its twin", async (t) => {
  const fixture = await makeFixture(t);
  const result = await build(fixture);
  const map = await output(fixture, "llms-map.txt");
  assert.ok(map.includes("\n- [Agents and specs](guides/agents.md)\n  - [Repeated](guides/agents.md#repeated)\n  - [Repeated](guides/agents.md#repeated-1)\n"), map);
  for (const page of result.sequence) assert.ok(map.includes(`](${page.slug}.md)\n`), `${page.slug} is on the map`);
});

test("a compact map keeps the model timing and cache link under its parent", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/production/observability.md": "# Observability\n\n## Spans\n\n### Example\n\n## Model call latency\n\n### Timing and cache\n"
  });
  const result = await build(fixture);
  const site = (baseUrl) => ({
    ...result,
    repoRoot: fixture.root,
    config: { baseUrl, repoUrl: "https://github.com/future-agi/omega", repoRef: "dev", docVersion: "v" },
    shell: { siteTitle: "Omega Developer Docs", groups: result.groups },
    gate: null,
    result: {}
  });
  const cap = CAPS["llms-map.txt"];
  t.after(() => { CAPS["llms-map.txt"] = cap; });
  for (const baseUrl of ["", ABSOLUTE]) {
    const url = `${baseUrl ? `${baseUrl}/` : ""}production/observability.md`;
    for (const perPage of [0, 1]) {
      const compact = llmsMap(site(baseUrl), { depth: 2, perPage });
      CAPS["llms-map.txt"] = Buffer.byteLength(compact);
      const fitted = fittedMap(site(baseUrl));
      assert.equal(fitted, compact);
      assert.ok(fitted.includes([
        `- [Observability](${url})`,
        ...(perPage === 1 ? [`  - [Spans](${url}#spans)`] : []),
        `  - [Model call latency](${url}#model-call-latency)`,
        `    - [Timing and cache](${url}#timing-and-cache)`
      ].join("\n")), fitted);
      assert.doesNotMatch(fitted, /#example/);
    }
  }
});

test("OMEGA-RULES.md: the keyless command, the rules from _agents/rules.md and the named signatures", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/_agents/rules.md": [
      "# Rules for coding agents",
      "",
      "<!-- signatures: runAgent, tool, missingName -->",
      "",
      "- Run one agent with `runAgent`. [Installation](../installation.md) · [tested](../../../examples/cookbook/01-hello/index.test.mjs)",
      "- Keep examples keyless."
    ].join("\n"),
    "docs/public-docs/reference/cli.md": "# CLI\n\n## Commands\n\n## `runAgent`\n\n### Signature\n\n```signature\nrunAgent(agent: AgentSpec, input: string): Promise<RunOutput>\n```\n",
    "scripts/docs/sdk-reference.exports.json": JSON.stringify({ sdk: [{ name: "tool", kind: "function", from: "@omega/core", summary: "Define a tool." }] }),
    "docs/public-docs/quickstart.md": "# Quickstart\n\nRun it.\n\n<!-- verified-by: examples/cookbook/01-hello/index.test.mjs -->\n```bash\nnode index.mjs\n```\n"
  });
  await build(fixture);
  const rules = await output(fixture, "OMEGA-RULES.md");
  assert.match(rules, /^# Omega rules for coding agents\n\nIndex: llms\.txt · doc-version \S+\nOmega is pre-release;/);
  assert.ok(rules.includes("No API key? Omega runs keyless: `node index.mjs` ([Quickstart](quickstart.md))."), rules);
  assert.ok(rules.includes("## Rules\n\n- Run one agent with `runAgent`. [Installation](installation.md) · [tested](https://github.com/future-agi/omega/blob/dev/examples/cookbook/01-hello/index.test.mjs)\n- Keep examples keyless.\n"), rules);
  assert.ok(rules.includes("### `runAgent` ([reference](reference/cli.md#runagent))\n\n```ts\nrunAgent(agent: AgentSpec, input: string): Promise<RunOutput>\n```"), rules);
  assert.ok(rules.includes("### `tool`\n\nfunction, from `@omega/core`: Define a tool."), rules);
  assert.doesNotMatch(rules, /missingName/);
  assert.ok(Buffer.byteLength(rules) <= 8 * 1024);
  const llms = await output(fixture, "llms.txt");
  assert.ok(llms.includes("\n## Instructions for coding agents\n\n- Run one agent with `runAgent`. [Installation](installation.md)"));

  const bare = await makeFixture(t);
  await build(bare);
  assert.equal(existsSync(path.join(bare.out, "OMEGA-RULES.md")), false, "no rules source, no rules file");
  assert.doesNotMatch(await output(bare, "llms.txt"), /OMEGA-RULES|Instructions for coding agents/);
});

test("every page carries JSON-LD: a TechArticle with doc-version and a BreadcrumbList; URLs only under an absolute base", async (t) => {
  const ldOf = (html) => JSON.parse(/<script type="application\/ld\+json">([^<]*)<\/script>/.exec(html)[1]);
  const fixture = await makeFixture(t);
  const result = await build(fixture, { docVersion: "abc123" });
  for (const page of result.sequence) {
    const data = ldOf(await read(fixture, page.slug));
    const [article, crumbs] = data["@graph"];
    assert.equal(article["@type"], "TechArticle");
    assert.equal(article.headline, page.title);
    assert.equal(article.version, "abc123");
    assert.equal(article.url, undefined);
    assert.equal(crumbs.itemListElement.at(-1).name, page.title);
  }
  const absolute = await makeFixture(t);
  await build(absolute, { baseUrl: ABSOLUTE });
  const [article, crumbs] = ldOf(await read(absolute, "guides/agents"))["@graph"];
  assert.equal(article.url, `${ABSOLUTE}/guides/agents.html`);
  assert.equal(crumbs.itemListElement.at(-1).item, `${ABSOLUTE}/guides/agents.html`);
});

test("the 404 page points agents at llms.txt and the .md twins, and suggests the nearest slugs", async (t) => {
  assert.deepEqual(nearestSlugs("/omega/guides/agent.html", ["index", "guides/tools", "guides/agents", "cookbook/01-hello"], 2), ["guides/agents", "guides/tools"]);
  assert.deepEqual(nearestSlugs("/quickstrat", ["installation", "quickstart"], 1), ["quickstart"]);
  const fixture = await makeFixture(t);
  await build(fixture, { redirects: { "old/agents": "guides/agents" } });
  const page = await read(fixture, "404");
  assert.match(page, /<a href="llms\.txt">llms\.txt<\/a>/);
  assert.match(page, /<code>\.md<\/code> in place of <code>\.html<\/code>/);
  assert.match(page, /<meta name="robots" content="noindex">\n<\/head>/);
  const script = /<script>\n\(function\(\)\{\nvar nearestSlugs=([\s\S]*?)\n<\/script>\n<\/body>/.exec(page);
  assert.ok(script, "the 404 script sits at the end of the body");
  assert.ok(script[1].includes('"old/agents"') && script[1].includes("search/engine.js"));
});

test("AGENTS.md and CLAUDE.md never become pages, llms entries or search entries", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/AGENTS.md": "# Rules for docs agents\n\nNot a page.\n",
    "docs/public-docs/guides/CLAUDE.md": "# Claude notes\n\nNot a page.\n"
  });
  const result = await build(fixture);
  assert.equal(result.pages.some((page) => /AGENTS|CLAUDE/.test(page.sourcePath)), false);
  assert.equal(existsSync(path.join(fixture.out, "AGENTS.html")), false);
  assert.doesNotMatch(await output(fixture, "llms.txt"), /AGENTS|CLAUDE|docs agents|Claude notes/);
  assert.doesNotMatch(await output(fixture, "search-index.json"), /Rules for docs agents|Claude notes/);
});

test("the build flags: --repo-public and --release are switches, --evidence takes a file", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-flags-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = parseArgs(["--repo-public", "--evidence", "results.json"], { repoRoot: root, repoRef: "dev" });
  assert.equal(options.repoPublic, true);
  assert.equal(options.evidence, path.resolve("results.json"));
  assert.equal(parseArgs([], { repoRoot: root, repoRef: "dev" }).repoPublic, undefined);
  assert.equal(parseArgs(["--release"], { repoRoot: root, repoRef: "dev" }).release, true);
  assert.equal(parseArgs([], { repoRoot: root, repoRef: "dev" }).release, undefined);
  assert.throws(() => parseArgs(["--evidence"], { repoRoot: root, repoRef: "dev" }), /--evidence needs a value/);
});
