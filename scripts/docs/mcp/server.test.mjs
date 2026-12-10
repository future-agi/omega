/**
 * The docs MCP server end to end (spec A4.8 verification 1, 2 and 5, and A4-CR2's learning path):
 * build this checkout's site with `server.mjs build` into a temporary directory, start the server
 * on it the way a client does, and check
 *   - initialize answers at once, echoes a protocol version it implements, and offers its newest
 *     for one it does not; tools/list lists every tool with schemas and annotations;
 *   - one call per tool, each structuredContent valid against the tool's outputSchema, with
 *     doc-version equal to this checkout's HEAD;
 *   - ranking parity: for the spec's must-pass queries, search_docs's first hit is the first hit
 *     of the site's own search engine (the emitted search/engine.js, run as a browser runs it);
 *   - the negative cases: an unknown tool is a JSON-RPC error; a pattern over 200 characters, a
 *     path outside the site and an untracked file are refused; a stale or missing site answers
 *     with the build command, and --auto-build builds it on the first call instead;
 *   - learning_step walks every step of the learning path and records progress.
 *
 *   node --test scripts/docs/mcp/server.test.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { validate } from "./schema.mjs";
import { STAMP } from "./site.mjs";
import { startClient } from "./test-client.mjs";

const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));
const REPO = path.resolve(path.dirname(SERVER), "..", "..", "..");
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).trim();
const scratch = mkdtempSync(path.join(tmpdir(), "omega-docs-mcp-test-"));
const site = path.join(scratch, "site");
const feedback = path.join(scratch, "feedback.jsonl");
const progress = path.join(scratch, "progress.json");
const env = { ...process.env, NODE_NO_WARNINGS: "1", OMEGA_DOCS_SITE: "" };
let client;
let tools;

const serverArgs = (...extra) => [SERVER, "--site", site, "--feedback", feedback, "--progress", progress, ...extra];

before(() => {
  execFileSync(process.execPath, serverArgs("build"), { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  client = startClient(process.execPath, serverArgs(), { cwd: scratch, env });
});

after(async () => {
  await client?.close();
  rmSync(scratch, { recursive: true, force: true });
});

async function call(name, args) {
  const result = await client.callTool(name, args);
  assert.equal(result.isError, false, `${name} failed: ${result.content?.[0]?.text}`);
  const schema = tools.find((tool) => tool.name === name).outputSchema;
  assert.deepEqual(validate(result.structuredContent, schema, name), [], `${name} output breaks its outputSchema`);
  assert.equal(result.content[0].type, "text");
  return result.structuredContent;
}

async function refused(name, args) {
  const result = await client.callTool(name, args);
  assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} should be refused`);
  return result.content[0].text;
}

test("build stamps the site with HEAD and writes api/mcp-tools.json", () => {
  const stamp = JSON.parse(readFileSync(path.join(site, STAMP), "utf8"));
  assert.equal(stamp["doc-version"], HEAD);
  const manifest = JSON.parse(readFileSync(path.join(site, "api", "mcp-tools.json"), "utf8"));
  assert.equal(manifest.server, "omega-docs");
  assert.ok(manifest.tools.every((tool) => tool.inputSchema && tool.annotations && typeof tool.annotations.readOnlyHint === "boolean"));
});

test("initialize answers at once and negotiates the protocol version", async () => {
  const started = Date.now();
  const result = await client.initialize("2025-06-18");
  assert.ok(Date.now() - started < 5000, "initialize must not wait for anything");
  assert.equal(result.protocolVersion, "2025-06-18");
  assert.equal(result.serverInfo.name, "omega-docs");
  assert.deepEqual(Object.keys(result.capabilities).sort(), ["prompts", "tools"]);
  for (const rule of ["get_options", "canonical", "training data", "submit_feedback"]) assert.match(result.instructions, new RegExp(rule));
  const newer = await client.request("initialize", { protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(newer.result.protocolVersion, "2025-11-25");
  assert.deepEqual((await client.request("ping")).result, {});
});

test("tools/list: every tool, with schemas and a readOnlyHint", async () => {
  tools = (await client.request("tools/list")).result.tools;
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["get_example", "get_options", "get_page", "get_symbol", "grep_docs", "learning_step", "list_pages", "search_docs", "submit_feedback"]);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object", tool.name);
    assert.equal(tool.outputSchema.type, "object", tool.name);
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean", tool.name);
  }
  const writers = tools.filter((tool) => !tool.annotations.readOnlyHint).map((tool) => tool.name).sort();
  assert.deepEqual(writers, ["learning_step", "submit_feedback"]);
});

test("search_docs treats a blank tab or type as no filter (models fill unused fields with empty strings)", async () => {
  const blank = await call("search_docs", { query: "OMEGA_OFFLINE", tab: "", type: "  ", limit: 3 });
  assert.equal(blank.hits[0].page, "reference/env");
});

test("one call per tool: valid output, HEAD as doc-version, a canonical to cite", async () => {
  const search = await call("search_docs", { query: "OMEGA_OFFLINE", limit: 5 });
  assert.equal(search["doc-version"], HEAD);
  assert.equal(search.hits[0].page, "reference/env");
  assert.match(search.hits[0].canonical, /^\/reference\/env\.html#/);

  const widened = await call("search_docs", { query: "zzzqqq-no-such-word", alternatives: ["OMEGA_OFFLINE"] });
  assert.equal(widened.hits[0].page, "reference/env", "an alternative phrasing is merged in");

  // The whole-site scan stops at 200 matches in sidebar order, and the Reference tab comes last, so scope
  // the grep to the tab that holds the variable's reference entry.
  const referenceTab = (await call("list_pages", {})).pages.find((entry) => entry.path === "reference/env").tab;
  const grep = await call("grep_docs", { pattern: "OMEGA_OFFLINE", fixed_strings: true, context: 1, tab: referenceTab });
  assert.ok(grep.matches.length > 0 && grep.matches.every((match) => match.text.includes("OMEGA_OFFLINE")));
  assert.ok(grep.matches.some((match) => match.page === "reference/env"));
  const everywhere = await call("grep_docs", { pattern: "OMEGA_OFFLINE", fixed_strings: true });
  assert.ok(everywhere.matches.length > 0 && (everywhere.truncated || everywhere.matches.some((match) => match.page === "reference/env")),
    "an unscoped grep either reaches reference/env or says it stopped early");

  const page = await call("get_page", { path: search.hits[0].canonical, lines: 5 });
  assert.equal(page.path, "reference/env");
  assert.match(page.text, /Network and updates/);
  assert.ok(page.total_lines > page.to_line && page.next_from_line === page.to_line + 1);

  const symbol = await call("get_symbol", { name: "runAgent" });
  assert.match(symbol.markdown, /runAgent/);
  assert.ok(symbol.canonical.startsWith("/"));

  const options = await call("get_options", { type: "RunAgentOptions" });
  assert.ok(options.fields.some((field) => field.name === "maxTurns"), "RunAgentOptions has maxTurns");
  assert.ok(options.fields.every((field) => typeof field.required === "boolean"));

  const example = await call("get_example", { path: "examples/cookbook/01-first-agent/index.mjs" });
  assert.equal(example.test_file, "examples/cookbook/01-first-agent/index.test.mjs");
  assert.equal(example.runner, "pnpm docs:cookbooks");
  assert.equal(example.covered_by_ci, true);
  assert.ok(example.included_by.length > 0);

  const pages = await call("list_pages", {});
  assert.equal(pages.count, pages.pages.length);
  assert.ok(pages.pages.some((entry) => entry.path === "reference/env"));
  const reference = await call("list_pages", { tab: pages.pages.find((entry) => entry.path === "reference/env").tab });
  assert.ok(reference.count < pages.count && reference.pages.every((entry) => entry.tab === reference.pages[0].tab));

  const report = await call("submit_feedback", { path: "reference/env", anchor: "network-and-updates", problem: "OMEGA_OFFLINE's row could say what it skips." });
  assert.equal(report.page_exists, true);
  assert.equal(report.issue_url, null, "no issue link unless the site was built with --repo-public");
  const saved = readFileSync(feedback, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(saved.at(-1), { ...saved.at(-1), path: "reference/env", anchor: "network-and-updates", "doc-version": HEAD });
});

/** The site's own search, run from the emitted files the way a browser runs them. */
function siteSearch(text) {
  const context = vm.createContext({});
  context.window = context;
  context.OmegaSearch = {
    inject(src, onError) {
      const file = path.join(site, ...src.split("/"));
      if (!existsSync(file)) return onError();
      vm.runInContext(readFileSync(file, "utf8"), context);
    }
  };
  vm.runInContext(readFileSync(path.join(site, "search", "engine.js"), "utf8"), context);
  return context.OmegaSearch.search(text).then((found) => JSON.parse(JSON.stringify(found)));
}

const PARITY = [
  "OMEGA_OFFLINE",
  "--trace-out",
  "emitMedia",
  "approval handler",
  "handler approval",
  "aproval",
  "Unknown model vendor 'ollama'",
  "McpServerNotAllowedError",
  "checkpointer",
  "RunAgentOptions.maxTurns",
  "crew",
  "migrate from mastra",
  "mcp server for docs"
];

test("ranking parity: search_docs's first hit is the site search's first hit", async () => {
  for (const query of PARITY) {
    const found = await siteSearch(query);
    const expected = found.pages[0]?.hits[0]?.path ?? null;
    const result = await client.callTool("search_docs", { query, limit: 1 });
    const actual = result.isError ? null : result.structuredContent.hits[0].path;
    assert.equal(actual, expected, `first hit for ${JSON.stringify(query)}`);
  }
});

test("negative cases are refused, and an unknown tool is a JSON-RPC error", async () => {
  const unknown = await client.request("tools/call", { name: "no_such_tool", arguments: {} });
  assert.equal(unknown.error.code, -32602);
  assert.match(await refused("grep_docs", { pattern: "a".repeat(201) }), /at most 200 characters/);
  assert.match(await refused("grep_docs", { pattern: "(unclosed" }), /Invalid regular expression/);
  for (const bad of ["../../etc/passwd", "/../secret", "..%2F..%2Fetc%2Fpasswd", "guides\\agents", "file:///etc/passwd"]) {
    assert.match(await refused("get_page", { path: bad }), /outside the docs site|not a page/, bad);
  }
  assert.match(await refused("get_example", { path: "../package.json" }), /not a path inside the repository/);
  assert.match(await refused("get_example", { path: "package.json" }), /not an example the docs show/);
  assert.match(await refused("search_docs", { query: "x", limit: 99 }), /20 or less/);
  assert.match(await refused("search_docs", { query: "x", surprise: true }), /not a known field/);
  const notJson = client.replyTo(null);
  client.sendLine("{not json");
  assert.equal((await notJson).error.code, -32700);
  assert.equal((await client.request("server/discover")).error.code, -32601);
});

test("prompts: omega-learning-path, and learning_step walks every step", async () => {
  const listed = (await client.request("prompts/list")).result.prompts;
  assert.deepEqual(listed.map((prompt) => prompt.name), ["omega-learning-path"]);
  const prompt = (await client.request("prompts/get", { name: "omega-learning-path", arguments: {} })).result;
  assert.match(prompt.messages[0].content.text, /learning_step/);
  const first = await call("learning_step", {});
  assert.equal(first.step, 1);
  let step = first;
  for (let n = 1; n <= first.total_steps; n += 1) {
    assert.equal(step.step, n);
    assert.ok(step.command || step.verified_by, `step ${n} has something CI runs`);
    if (step.command) assert.equal(typeof step.expected_output, "string", `step ${n} shows its expected output`);
    step = await call("learning_step", { n, completed: true });
  }
  assert.equal(step.next_step, null);
  assert.deepEqual(step.completed_steps, Array.from({ length: first.total_steps }, (_, index) => index + 1));
  assert.equal(JSON.parse(readFileSync(progress, "utf8")).page, first.page);
});

test("a stale site answers with the build command; nothing reaches stdout but JSON-RPC", async () => {
  // The doc-version comes from the JSON API when the build writes one, else from the stamp.
  const api = path.join(site, "api", "pages.json");
  const versionFile = existsSync(api) ? api : path.join(site, STAMP);
  const original = readFileSync(versionFile, "utf8");
  try {
    writeFileSync(versionFile, JSON.stringify({ ...JSON.parse(original), "doc-version": "0".repeat(40) }));
    assert.match(await refused("list_pages", {}), /was built from 000000000000.*server\.mjs build/s);
  } finally {
    writeFileSync(versionFile, original);
  }
  assert.equal((await client.callTool("list_pages", {})).isError, false, "restored");
  assert.deepEqual(client.stray, []);
});

test("a missing site: initialize still answers; tools name the build; --auto-build builds on the first call", async () => {
  const missing = path.join(scratch, "later-site");
  const cold = startClient(process.execPath, [SERVER, "--site", missing], { cwd: scratch, env });
  try {
    await cold.initialize("2024-11-05");
    const result = await cold.callTool("search_docs", { query: "OMEGA_OFFLINE" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /node scripts\/docs\/mcp\/server\.mjs build/);
    assert.equal(existsSync(missing), false, "no build without --auto-build");
  } finally {
    await cold.close();
  }
  const auto = startClient(process.execPath, [SERVER, "--site", missing, "--auto-build"], { cwd: scratch, env });
  try {
    await auto.initialize();
    assert.equal(existsSync(missing), false, "initialize builds nothing");
    const result = await auto.callTool("search_docs", { query: "OMEGA_OFFLINE", limit: 1 });
    assert.equal(result.isError, false, result.content[0].text);
    assert.equal(result.structuredContent.hits[0].page, "reference/env");
    assert.ok(statSync(path.join(missing, STAMP)).isFile());
    assert.deepEqual(auto.stray, []);
  } finally {
    await auto.close();
  }
});
