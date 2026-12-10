/**
 * The agent outputs (docs spec A4.6, packet B8), part 2: the JSON an agent or a tool reads.
 * The static JSON API, the published schemas, both skills indexes (and the archive digest),
 * the AI catalog, and the documented shapes they are checked against. Part 1 (text) is
 * tests/agent-outputs.test.mjs.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { checkShape, shapeOf } from "../emit/_shapes.mjs";
import { tarGz } from "../emit/_tar.mjs";
import { build, FENCE, makeFixture } from "./_fixture.mjs";

const ABSOLUTE = "https://docs.example.com/omega";
const output = (fixture, file) => readFile(path.join(fixture.out, ...file.split("/")), "utf8");
const json = async (fixture, file) => JSON.parse(await output(fixture, file));
const sha = (data) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

const DATA_TREE = {
  "docs/public-docs/guides/tools.md": [
    "# Tools",
    "<!-- page: type=core-component status=ready evidence=ci -->",
    "",
    "A tool is code the model calls.",
    "",
    "## Options",
    "",
    "<!-- fields: ToolOptions -->",
    "| Name | Type | Required | Default | Description | Providers |",
    "| --- | --- | --- | --- | --- | --- |",
    "| `name` | `string` | Yes | — | The tool's name. | |",
    "| `timeoutMs` | `number` | No | `30000` | How long a call may run. | openai, anthropic |",
    "<!-- /fields -->",
    "",
    "## Calling it",
    "",
    "<!-- include: examples/cookbook/01-hello/index.mjs#L1-L2 -->",
    `${FENCE}js`,
    "const one = 1;",
    "const two = 2;",
    FENCE
  ].join("\n"),
  "docs/public-docs/help/troubleshooting.md": "# Troubleshooting\n<!-- page: type=troubleshooting status=ready -->\n\n## Unknown model vendor 'ollama'\n\nUse a provider.\n",
  "docs/public-docs/reference/cli.md": "# CLI\n\n## Commands\n\n## `runAgent`\n\n```signature\nrunAgent(agent, input)\n```\n\n| Export | Kind |\n| --- | --- |\n| `tool` | function |\n",
  "scripts/docs/sdk-reference.exports.json": JSON.stringify({
    sdk: [
      { name: "tool", kind: "function", from: "@omega/core", summary: "Define a tool." },
      { name: "runAgent", kind: "function", from: "@omega/core", summary: "Run one agent once." },
      { name: "nowhere", kind: "const", from: "@omega/core", summary: "Not on any page." }
    ]
  }),
  "scripts/docs/options-types.json": JSON.stringify({ types: [{ id: "ToolOptions", name: "ToolOptions", module: "@omega/core", declaredIn: "x.ts", fields: ["name", { name: "timeoutMs", from: "Base" }] }, { id: "Other", name: "Other", fields: ["a"] }] }),
  "schemas/agent-spec.schema.json": JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", $id: "https://omega.futureagi.dev/schemas/agent-spec.schema.json", title: "Omega AgentSpec" }),
  "schemas/proof-receipt.schema.json": JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", title: "Receipt" }),
  "skills/omega-core/SKILL.md": "---\nname: omega-core\ndescription: >-\n  Build agents with Omega.\n  Read the local docs first.\n---\n\n# Omega core\n\nStart at [installation](../../docs/public-docs/installation.md).\n",
  "skills/omega-core/references/run-apis.md": "# Run APIs\n",
  "skills/omega-migrate-from-x/SKILL.md": "---\nname: omega-migrate-from-x\ndescription: \"Port an agent from X.\"\n---\n\n# From X\n"
};

test("the JSON API: pages, symbols, options, examples and errors, each in its documented shape", async (t) => {
  const fixture = await makeFixture(t, DATA_TREE);
  const evidence = path.join(fixture.root, "docs-evidence.json");
  await writeFile(evidence, JSON.stringify({ schema: "omega-docs-evidence/1", sha: "s", dirty: false, ci: true, runners: {}, results: [{ file: "examples/cookbook/01-hello/index.test.mjs", runner: "docs:cookbooks", pass: true }] }));
  const result = await build(fixture, { docVersion: "abc123", evidence });
  const files = readdirSync(path.join(fixture.out, "api"), { recursive: true }).filter((name) => name.endsWith(".json"));
  for (const file of files) {
    const name = shapeOf(`api/${file.split(path.sep).join("/")}`);
    assert.ok(name, `api/${file} has a documented shape`);
    assert.deepEqual(checkShape(name, await json(fixture, `api/${file}`)), [], `api/${file}`);
  }

  const pages = await json(fixture, "api/pages.json");
  assert.equal(pages["doc-version"], "abc123");
  assert.deepEqual(pages.pages.map((page) => page.slug), result.sequence.map((page) => page.slug));
  const tools = pages.pages.find((page) => page.slug === "guides/tools");
  assert.deepEqual([tools.url, tools.markdown, tools.canonical, tools.type, tools.evidence], ["guides/tools.html", "guides/tools.md", "/guides/tools.html", "core-component", "ci"]);
  assert.equal(tools.sourceUrl, undefined, "no source link without --repo-public");
  assert.deepEqual(tools.headings.map((heading) => heading.id), ["tools", "options", "calling-it"]);

  const symbols = (await json(fixture, "api/symbols.json")).symbols;
  const byName = Object.fromEntries(symbols.map((symbol) => [symbol.name, symbol]));
  assert.deepEqual([byName.runAgent.page, byName.runAgent.anchor, byName.runAgent.signature, byName.runAgent.surface], ["reference/cli", "runagent", "runAgent(agent, input)", "sdk"]);
  assert.deepEqual([byName.tool.page, byName.tool.anchor, byName.tool.summary], ["reference/cli", "runagent", "Define a tool."]);
  assert.equal(byName.nowhere.page, null);

  const options = await json(fixture, "api/options/ToolOptions.json");
  assert.deepEqual([options.page, options.anchor, options.url], ["guides/tools", "options", "guides/tools.html#options"]);
  assert.deepEqual(options.fields[1], { name: "timeoutMs", type: "number", required: false, default: "30000", description: "How long a call may run.", providers: ["openai", "anthropic"], example: null });
  assert.deepEqual((await json(fixture, "api/options/Other.json")).fields.map((field) => field.name), ["a"], "a type no page shows keeps its field names");
  assert.deepEqual((await json(fixture, "api/options/index.json")).types.map((type) => type.file), ["options/Other.json", "options/ToolOptions.json"]);

  const examples = (await json(fixture, "api/examples.json")).examples;
  const hello = examples.find((example) => example.path === "examples/cookbook/01-hello/index.mjs");
  assert.deepEqual([hello.runner, hello.test, hello.evidence.status], ["docs:cookbooks", "examples/cookbook/01-hello/index.test.mjs", "passed"]);
  assert.ok(hello.pages.some((use) => use.page === "guides/tools" && use.anchor === "calling-it" && use.lines === "L1-L2"));

  const errors = await json(fixture, "api/errors.json");
  assert.ok(errors.messages.some((message) => message.text === "Unknown model vendor 'ollama'" && message.page === "help/troubleshooting"));

  const open = await makeFixture(t, DATA_TREE);
  await build(open, { repoPublic: true });
  assert.match((await json(open, "api/pages.json")).pages[0].sourceUrl, /^https:\/\/github\.com\/future-agi\/omega\/blob\/dev\//);
  assert.equal((await json(open, "api/examples.json")).examples[0].evidence.status, "no-evidence-file");
});

test("schemas are published under schemas/ byte for byte, with a stable $id", async (t) => {
  const fixture = await makeFixture(t, DATA_TREE);
  await build(fixture);
  assert.equal(await output(fixture, "schemas/agent-spec.schema.json"), DATA_TREE["schemas/agent-spec.schema.json"]);
  assert.equal((await json(fixture, "schemas/proof-receipt.schema.json")).$id, "urn:omega:schema:proof-receipt");
  const broken = await makeFixture(t, { "schemas/bad.schema.json": "[1, 2]" });
  await assert.rejects(build(broken), /schemas\/bad\.schema\.json: a published schema must be a JSON object with a \$schema/);
});

test("skills: both discovery indexes, a skill-md or an archive per skill with its digest, and skill.md", async (t) => {
  const fixture = await makeFixture(t, DATA_TREE);
  await build(fixture);
  const simple = await json(fixture, ".well-known/skills/index.json");
  assert.deepEqual(simple.skills.map((skill) => [skill.name, skill.files]), [["omega-core", ["SKILL.md", "references/run-apis.md"]], ["omega-migrate-from-x", ["SKILL.md"]]]);
  assert.equal(simple.skills[0].description, "Build agents with Omega. Read the local docs first.");
  assert.ok(existsSync(path.join(fixture.out, ".well-known/skills/omega-core/references/run-apis.md")));
  const discovery = await json(fixture, ".well-known/agent-skills/index.json");
  assert.deepEqual(checkShape(".well-known/agent-skills/index.json", discovery), []);
  const [core, migrate] = discovery.skills;
  assert.deepEqual([core.type, core.url, migrate.type, migrate.url], ["archive", "omega-core.tar.gz", "skill-md", "omega-migrate-from-x/SKILL.md"]);
  const archive = await readFile(path.join(fixture.out, ".well-known/agent-skills/omega-core.tar.gz"));
  assert.equal(core.digest, sha(archive));
  assert.equal(migrate.digest, sha(await readFile(path.join(fixture.out, ".well-known/agent-skills/omega-migrate-from-x/SKILL.md"))));
  const tar = gunzipSync(archive);
  assert.equal(tar.subarray(0, 8).toString(), "SKILL.md", "the archive's SKILL.md is at its root");
  assert.match(await output(fixture, "skill.md"), /^---\nname: omega-core\n[\s\S]*Start at \[installation\]\(installation\.md\)\.\n$/);

  const again = await makeFixture(t, DATA_TREE);
  await build(again);
  assert.equal((await json(again, ".well-known/agent-skills/index.json")).skills[0].digest, core.digest, "the archive is the same bytes on every build");
  const hosted = await makeFixture(t, DATA_TREE);
  await build(hosted, { baseUrl: ABSOLUTE });
  assert.equal((await json(hosted, ".well-known/agent-skills/index.json")).skills[0].url, `${ABSOLUTE}/.well-known/agent-skills/omega-core.tar.gz`);

  const bad = await makeFixture(t, { "skills/wrong/SKILL.md": "---\nname: other\ndescription: x\n---\n" });
  await assert.rejects(build(bad), /skills\/wrong\/SKILL\.md names itself "other"/);
  const none = await makeFixture(t);
  await build(none);
  assert.deepEqual(await json(none, ".well-known/skills/index.json"), { skills: [] });
});

test("the tar writer: sorted ustar entries, mtime 0, the Unix OS byte, and no path that escapes", () => {
  const first = tarGz([{ path: "b.txt", data: "b" }, { path: "a/x.md", data: "x" }]);
  assert.deepEqual(first, tarGz([{ path: "a/x.md", data: "x" }, { path: "b.txt", data: "b" }]));
  assert.equal(first[9], 3);
  const tar = gunzipSync(first);
  assert.equal(tar.subarray(0, 6).toString(), "a/x.md");
  assert.equal(tar.subarray(257, 262).toString(), "ustar");
  assert.equal(tar.subarray(136, 147).toString(), "00000000000");
  assert.throws(() => tarGz([{ path: "../escape", data: "" }]), /refusing path/);
});

test("the AI catalog lists what the build wrote, in Cloudflare's shape", async (t) => {
  const fixture = await makeFixture(t, DATA_TREE);
  await build(fixture, { docVersion: "abc123" });
  const catalog = await json(fixture, ".well-known/ai-catalog.json");
  assert.deepEqual(checkShape(".well-known/ai-catalog.json", catalog), []);
  assert.equal(catalog.host.identifier, "urn:air:omega-docs");
  assert.equal(catalog["doc-version"], "abc123");
  const urls = catalog.entries.map((entry) => entry.url);
  for (const url of urls) assert.ok(existsSync(path.resolve(fixture.out, ".well-known", url)), `${url} was written`);
  assert.ok(urls.includes("../llms.txt") && urls.includes("../api/pages.json") && urls.includes("../schemas/agent-spec.schema.json"));
  assert.ok(!urls.includes("../OMEGA-RULES.md"), "no rules source, no rules entry");
  for (const entry of catalog.entries) assert.equal(entry.representativeQueries.length, 2);

  const hosted = await makeFixture(t, DATA_TREE);
  await build(hosted, { baseUrl: ABSOLUTE });
  const remote = await json(hosted, ".well-known/ai-catalog.json");
  assert.equal(remote.host.identifier, "did:web:docs.example.com:omega");
  assert.equal(remote.entries[0].identifier, "urn:air:docs.example.com:docs:llms-txt");
  assert.equal(remote.entries[0].url, `${ABSOLUTE}/llms.txt`);
});

test("the shape checker fires on a known positive and passes the clean value", () => {
  assert.deepEqual(checkShape(".well-known/skills/index.json", { skills: [{ name: "ok-name", description: "d", files: ["SKILL.md"] }] }), []);
  const problems = checkShape(".well-known/agent-skills/index.json", { $schema: "x", skills: [{ name: "Bad_Name", type: "zip", description: "d", url: "u", digest: "md5:1" }] });
  assert.equal(problems.length, 4, problems.join("\n"));
  assert.deepEqual(checkShape("api/errors.json", { "doc-version": "v", errors: [] }), ["messages: missing"]);
});
