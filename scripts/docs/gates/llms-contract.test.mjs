import assert from "node:assert/strict";
import test from "node:test";
import { a4Tree, checkEnv, findings } from "./_fixture-a4.mjs";
import { AGENT_SKILLS_SCHEMA, checkLlms, discoveryProblems, expectedOutputs, indexLines } from "./llms-contract.mjs";
import { BASE_URL } from "./_site.mjs";

const PAGES = [
  { slug: "index", sourcePath: "docs/public-docs/index.md", headings: [{ id: "start-here" }] },
  { slug: "how-to/retry", sourcePath: "docs/public-docs/how-to/retry.md", headings: [{ id: "steps" }] }
];

/** Every output the A4 builder writes, for a two-page site: the clean fixture. */
function cleanFiles() {
  return {
    "index.md": "# Home\n",
    "how-to/retry.md": "# Retry\n",
    "llms.txt": [
      "# Omega",
      "",
      "## Instructions for coding agents",
      "",
      `- Run one agent with runAgent ([proof](${BASE_URL}/how-to/retry.md#steps)).`,
      "",
      "## Start here",
      "",
      `- [Home](${BASE_URL}/index.md): Use when you start. [ci]`,
      `- [Retry a failed model call](${BASE_URL}/how-to/retry.md): Use when a model call fails. [ci] [applies-to: sdk]`,
      ""
    ].join("\n"),
    "llms-full.txt": ["# Omega", "", "---", "", "# Home", "", `URL: ${BASE_URL}/index.md`, "", `See [retry](${BASE_URL}/how-to/retry.md#steps).`, "", "```md", "[not a link](missing.md)", "```", ""].join("\n"),
    "llms-small.txt": `# Omega, small\n\n[Retry](${BASE_URL}/how-to/retry.md)\n`,
    "llms-omega.txt": `# Omega, the framework\n\n- [Retry a failed model call](${BASE_URL}/how-to/retry.md): Use when a model call fails. [ci]\n`,
    "llms-map.txt": `- [Retry](${BASE_URL}/how-to/retry.md)\n  - [Steps](${BASE_URL}/how-to/retry.md#steps)\n`,
    "OMEGA-RULES.md": "# Omega rules\n\n- Use `runAgent` for one run.\n",
    "skill.md": "---\nname: omega-core\n---\n",
    ".well-known/skills/index.json": JSON.stringify({ skills: [{ name: "omega-core", description: "Build with Omega", files: ["SKILL.md"] }] }),
    ".well-known/agent-skills/index.json": JSON.stringify({ $schema: AGENT_SKILLS_SCHEMA, skills: [{ name: "omega-core", type: "archive", description: "Build with Omega", url: "omega-core.tar.gz", digest: `sha256:${"a".repeat(64)}` }] }),
    ".well-known/ai-catalog.json": JSON.stringify({
      specVersion: "1.0",
      host: { displayName: "Omega", identifier: "omega", documentationUrl: `${BASE_URL}/` },
      entries: [{ identifier: "llms", displayName: "llms.txt", type: "llms", url: `${BASE_URL}/llms.txt`, description: "The index", tags: ["docs"], representativeQueries: ["How do I retry?", "What is runAgent?"] }]
    })
  };
}

function run(files, { pages = PAGES, groups = [{ title: "Start here", tab: null }], meta = {} } = {}) {
  const site = { baseUrl: BASE_URL, pages, bySlug: new Map(pages.map((page) => [page.slug, page])), files: Object.keys(files), file: (relative) => files[relative] ?? null, groups };
  const notes = [];
  const context = { note: (text) => notes.push(text), pageByFile: new Map(Object.entries(meta).map(([file, values]) => [file, { meta: { values } }])) };
  const found = [];
  checkLlms(site, context, (file, _line, code, _message, detail) => found.push([file, code, detail.key]));
  return { found: found.sort((left, right) => left.join("\0").localeCompare(right.join("\0"))), notes };
}

test("llms-contract: a site with every A4 output, each page listed once with a lead and tags, passes (clean)", () => {
  assert.deepEqual(run(cleanFiles()).found, []);
});

test("llms-contract: missing and oversized outputs, listing faults, broken links and bad discovery files are reported (known positive)", () => {
  const files = cleanFiles();
  delete files["llms-small.txt"];
  files["llms.txt"] = [
    "# Omega",
    "",
    "## Start here",
    "",
    `- [Home](${BASE_URL}/index.md): Use when you start. [ci]`,
    `- [Home again](${BASE_URL}/index.md): Use when you start. [ci]`,
    `- [Other](${BASE_URL}/how-to/other.md)`,
    `- [Gone](${BASE_URL}/gone.md): Use when never. [ci]`,
    "",
    `> ${"x".repeat(51 * 1024)}`,
    ""
  ].join("\n");
  files["llms-map.txt"] = `- [Retry](${BASE_URL}/how-to/retry.md#no-such-heading)\n`;
  files[".well-known/ai-catalog.json"] = JSON.stringify({ specVersion: "1.0", host: {}, entries: [] });
  files["how-to/other.md"] = "# Other\n";
  const pages = [...PAGES, { slug: "how-to/other", sourcePath: "docs/public-docs/how-to/other.md", headings: [] }, { slug: "templates/page", sourcePath: "docs/public-docs/_templates/page.md", headings: [] }];
  const { found } = run(files, { pages });
  const codes = found.map(([file, code, key]) => `${code} ${file} ${key}`);
  for (const expected of [
    "llms-missing-output docs/public-docs/site/emit/llms.mjs llms-small.txt",
    "llms-oversize docs/public-docs/site/emit/llms.mjs llms.txt",
    "llms-line-no-lead docs/public-docs/how-to/other.md lead",
    "llms-line-no-tags docs/public-docs/how-to/other.md tags",
    "llms-page-repeated docs/public-docs/index.md llms.txt",
    "llms-page-missing docs/public-docs/how-to/retry.md llms.txt",
    `llms-link-unresolved docs/public-docs/site/emit/llms.mjs llms.txt->${BASE_URL}/gone.md`,
    "llms-anchor-unresolved docs/public-docs/site/emit/llms.mjs llms-map.txt->how-to/retry.md#no-such-heading",
    "llms-forbidden-page docs/public-docs/_templates/page.md docs/public-docs/_templates/page.md"
  ]) {
    assert.ok(codes.includes(expected), `expected "${expected}" in:\n${codes.join("\n")}`);
  }
  assert.ok(codes.some((line) => line.startsWith("discovery-shape docs/public-docs/site/emit/index.mjs .well-known/ai-catalog.json")), codes.join("\n"));
});

test("llms-contract: llms-omega.txt is expected, capped at 100 KB, and is not a section index (its lines do not repeat pages)", () => {
  const files = cleanFiles();
  delete files["llms-omega.txt"];
  assert.deepEqual(run(files).found.map(([, code, key]) => `${code} ${key}`), ["llms-missing-output llms-omega.txt"]);
  const big = cleanFiles();
  big["llms-omega.txt"] = `# Omega\n\n> ${"x".repeat(101 * 1024)}\n`;
  assert.deepEqual(run(big).found.map(([, code, key]) => `${code} ${key}`), ["llms-oversize llms-omega.txt"]);
});

test("llms-contract: a stub page is left out of llms.txt without a finding, and listing one is a finding", () => {
  const meta = { "docs/public-docs/how-to/retry.md": { status: "stub" } };
  const files = cleanFiles();
  files["llms.txt"] = files["llms.txt"].replace(/^- \[Retry[^\n]*\n/m, "");
  assert.deepEqual(run(files, { meta }).found, []);
  assert.deepEqual(run(cleanFiles(), { meta }).found.map(([, code]) => code), ["llms-stub-listed"]);
});

test("llms-contract: a retired page belongs under ## Retired only; per-tab bundles are expected once NAV has tabs", () => {
  const files = cleanFiles();
  const meta = { "docs/public-docs/how-to/retry.md": { status: "retired" } };
  assert.deepEqual(
    run(files, { meta }).found.map(([, code]) => code),
    ["llms-retired-misplaced"]
  );
  files["llms.txt"] = files["llms.txt"].replace("- [Retry a failed", "## Retired\n\n- [Retry a failed");
  assert.deepEqual(run(files, { meta }).found, []);
  assert.deepEqual(
    expectedOutputs(["Get started"]).slice(-2).map((output) => output.path),
    ["llms-get-started.txt", "llms-full-get-started.txt"]
  );
  const { found } = run(cleanFiles(), { groups: [{ title: "Start here", tab: "Get started" }] });
  assert.deepEqual(found.map(([, code, key]) => `${code} ${key}`), ["llms-missing-output llms-full-get-started.txt", "llms-missing-output llms-get-started.txt"]);
});

test("llms-contract: a page listed by title in llms.txt passes when its tab's index gives the lead", () => {
  const files = cleanFiles();
  files["llms.txt"] = files["llms.txt"].replace(": Use when a model call fails. [ci] [applies-to: sdk]", ": [how-to]");
  assert.deepEqual(run(files).found.map(([, code]) => code), ["llms-line-no-lead"]);
  files["llms-start-here.txt"] = `## Start here\n\n- [Retry a failed model call](${BASE_URL}/how-to/retry.md): Use when a model call fails. [how-to]\n`;
  assert.deepEqual(run(files).found, []);
});

test("llms-contract: a page llms.txt leaves to its section index is listed there, once (the over-cap fallback)", () => {
  const files = cleanFiles();
  files["llms.txt"] = files["llms.txt"].replace(/- \[Retry a failed model call\][^\n]*\n/, `- 1 more page: [llms-start-here.txt](${BASE_URL}/llms-start-here.txt)\n`);
  // The section index is not written yet: the page is missing, and so is the file llms.txt links.
  assert.deepEqual(run(files).found.map(([file, code]) => `${code} ${file}`).sort(), [
    "llms-link-unresolved docs/public-docs/site/emit/llms.mjs",
    "llms-page-missing docs/public-docs/how-to/retry.md"
  ]);
  const line = `- [Retry a failed model call](${BASE_URL}/how-to/retry.md): Use when a model call fails. [how-to]\n`;
  files["llms-start-here.txt"] = `## Start here\n\n${line}`;
  assert.deepEqual(run(files).found, []);
  files["llms-start-here.txt"] += line;
  assert.deepEqual(run(files).found.map(([file, code]) => `${code} ${file}`), ["llms-page-repeated docs/public-docs/how-to/retry.md"]);
});

test("llms-contract: each section index part has the llms.txt cap, and counts only when llms.txt links it", () => {
  const files = cleanFiles();
  const line = `- [Retry a failed model call](${BASE_URL}/how-to/retry.md): Use when a model call fails. [how-to]\n`;
  files["llms.txt"] = files["llms.txt"].replace(
    /- \[Retry a failed model call\][^\n]*\n/,
    `- 1 more page: [llms-start-here.txt](${BASE_URL}/llms-start-here.txt), [llms-start-here-2.txt](${BASE_URL}/llms-start-here-2.txt)\n`
  );
  files["llms-start-here.txt"] = "## Start here\n";
  files["llms-start-here-2.txt"] = `## Start here\n\n${line}`;
  assert.deepEqual(run(files).found, []);
  files["llms-start-here-2.txt"] += `\n> ${"x".repeat(51 * 1024)}\n`;
  assert.deepEqual(run(files).found.map(([, code, key]) => `${code} ${key}`), ["llms-oversize llms-start-here-2.txt"]);
  // A part llms.txt does not link lists its page for no reader: the page is missing.
  files["llms-start-here-2.txt"] = `## Start here\n\n${line}`;
  const unlinked = files["llms.txt"].replace(`, [llms-start-here-2.txt](${BASE_URL}/llms-start-here-2.txt)`, "");
  files["llms.txt"] = unlinked;
  assert.deepEqual(run(files).found.map(([file, code]) => `${code} ${file}`), ["llms-page-missing docs/public-docs/how-to/retry.md"]);
  // A link inside code is not one a reader follows.
  files["llms.txt"] = `${unlinked}\nSee \`[part 2](llms-start-here-2.txt)\`.\n\n\`\`\`md\n[part 2](${BASE_URL}/llms-start-here-2.txt)\n\`\`\`\n`;
  assert.deepEqual(run(files).found.map(([file, code]) => `${code} ${file}`), ["llms-page-missing docs/public-docs/how-to/retry.md"]);
  // Repeats count across every section index, linked or not.
  files["llms.txt"] = unlinked;
  files["llms-start-here.txt"] = `## Start here\n\n${line}`;
  assert.deepEqual(run(files).found.map(([file, code]) => `${code} ${file}`), ["llms-page-repeated docs/public-docs/how-to/retry.md"]);
});

test("llms-contract: a tab whose slug starts like a special file (omega-…, small-…, map-…) is a section index, capped", () => {
  const files = cleanFiles();
  files["llms.txt"] = files["llms.txt"].replace(/- \[Retry a failed model call\][^\n]*\n/, `- 1 more page: [llms-omega-framework-2.txt](${BASE_URL}/llms-omega-framework-2.txt)\n`);
  files["llms-omega-framework-2.txt"] = `## Omega framework\n\n- [Retry a failed model call](${BASE_URL}/how-to/retry.md): Use when a model call fails. [how-to]\n`;
  assert.deepEqual(run(files).found, []);
  files["llms-omega-framework-2.txt"] += `\n> ${"x".repeat(51 * 1024)}\n`;
  assert.deepEqual(run(files).found.map(([, code, key]) => `${code} ${key}`), ["llms-oversize llms-omega-framework-2.txt"]);
});

test("llms-contract: index lines, and the three pinned discovery shapes (A4-CR3.12)", () => {
  const lines = indexLines("## Instructions for coding agents\n\n- [rule](a.md): never\n\n## Guides\n\n- [Tools](tools.md): Use when adding tools. [unit] [requires: hosted]\n");
  assert.deepEqual(lines, [{ line: 6, section: "Guides", title: "Tools", href: "tools.md", lead: "Use when adding tools.", tags: "[unit] [requires: hosted]" }]);
  assert.deepEqual(indexLines("- [Install](i.md): [how-to]\n- [Home](index.md)\n").map((entry) => [entry.lead, entry.tags]), [["", "[how-to]"], ["", ""]]);
  assert.deepEqual(discoveryProblems(".well-known/skills/index.json", '{"skills":[{"name":"x","description":"y","files":[]}]}'), ["skills[0].files must list at least one file"]);
  assert.deepEqual(discoveryProblems(".well-known/agent-skills/index.json", '{"skills":[{"name":"x","type":"archive","description":"y","url":"x.tgz","digest":"md5:1"}]}'), [
    `\`$schema\` must be ${AGENT_SKILLS_SCHEMA}`,
    "skills[0].digest must be sha256:<64 hex>"
  ]);
  assert.deepEqual(discoveryProblems(".well-known/ai-catalog.json", "{"), [`is not JSON (${(() => { try { JSON.parse("{"); } catch (error) { return error.message; } })()})`]);
});

test("llms-contract: on a built fixture site, findings warn on a pull request and fail --release (A4 E13.8)", (t) => {
  const root = a4Tree(t);
  const development = checkEnv(root, ["--only", "llms-contract"]);
  assert.equal(development.status, 0, development.stdout + development.stderr);
  assert.deepEqual(development.json.violations, []);
  const warned = findings(development, "llms-contract");
  assert.ok(!warned.some(([, code]) => code === "site-unbuilt"), JSON.stringify(warned));
  const release = checkEnv(root, ["--only", "llms-contract", "--release"]);
  assert.equal(release.status, warned.length > 0 ? 1 : 0, release.stdout);
  assert.deepEqual(findings(release, "llms-contract"), warned);
});
