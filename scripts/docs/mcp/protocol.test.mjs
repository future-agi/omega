/**
 * The docs MCP server's parts, in process and without a site: JSON-RPC framing and errors
 * (protocol.mjs), the schema subset (schema.mjs), the tool contract (registry.mjs), and reading a
 * learning path from a page source (learn.mjs).
 *
 *   node --test scripts/docs/mcp/protocol.test.mjs
 */

import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { ToolError } from "./catalog.mjs";
import { parseSteps } from "./learn.mjs";
import { createHandler, PROTOCOL_VERSIONS, serveStdio } from "./protocol.mjs";
import { loadTools, toolManifest } from "./registry.mjs";
import { assertSupported, S, validate } from "./schema.mjs";

const noSite = { catalog: async () => { throw new ToolError("no site here"); }, repoRoot: "/", feedbackFile: "/dev/null", progressFile: "/dev/null" };
const handler = createHandler({ ctx: noSite, version: "9.9.9", log: () => {} });
const send = async (message) => JSON.parse((await handler.handleLine(typeof message === "string" ? message : JSON.stringify(message))) ?? "null");

test("framing: parse errors, invalid requests, notifications and batches", async () => {
  assert.deepEqual(await send("{oops"), { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  assert.equal((await send({ id: 1, method: "ping" })).error.code, -32600, "jsonrpc: 2.0 is required");
  assert.equal((await send({ jsonrpc: "2.0", id: null, method: "ping" })).error.code, -32600, "a request id cannot be null");
  assert.equal((await send({ jsonrpc: "2.0", id: 2 })).error.code, -32600, "no method");
  assert.equal(await send({ jsonrpc: "2.0", method: "notifications/initialized" }), null, "notifications get no reply");
  assert.equal(await send({ jsonrpc: "2.0", id: 3, result: {} }), null, "a response from the client gets no reply");
  assert.equal((await send([])).error.code, -32600);
  const batch = await send([{ jsonrpc: "2.0", id: "a", method: "ping" }, { jsonrpc: "2.0", method: "notifications/cancelled" }, { jsonrpc: "2.0", id: "b", method: "nope" }]);
  assert.deepEqual(batch.map((reply) => reply.id), ["a", "b"]);
  assert.equal(batch[1].error.code, -32601);
  assert.equal(await handler.handleLine("   "), null);
});

test("serveStdio: only a newline ends a message", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const done = serveStdio({ ctx: noSite, version: "9.9.9", input, output, log: () => {} });
  const bytes = Buffer.from(`{"jsonrpc":"2.0",\r"id":"a\u2028b","method":"ping"}\r\n{"jsonrpc":"2.0","id":"c\u2029d","method":"ping"}`);
  for (const byte of bytes) input.write(Buffer.of(byte));
  input.end();
  await done;
  const replies = output.read().toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(replies.map((reply) => reply.id), ["a\u2028b", "c\u2029d"]);
});

test("initialize: echoes a version it implements, offers its newest otherwise, never needs the site", async () => {
  for (const version of PROTOCOL_VERSIONS) {
    assert.equal((await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version } })).result.protocolVersion, version);
  }
  const reply = await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2031-01-01" } });
  assert.equal(reply.result.protocolVersion, PROTOCOL_VERSIONS[0]);
  assert.deepEqual(reply.result.serverInfo, { name: "omega-docs", title: "Omega docs", version: "9.9.9" });
});

test("tools/call: unknown tool and bad params are JSON-RPC errors; bad arguments and tool failures are isError results", async () => {
  const call = (params) => send({ jsonrpc: "2.0", id: 7, method: "tools/call", params });
  assert.equal((await call({ name: "no_such_tool" })).error.code, -32602);
  assert.equal((await call({})).error.code, -32602);
  assert.equal((await call({ name: "search_docs", arguments: [] })).error.code, -32602);
  const invalid = (await call({ name: "search_docs", arguments: {} })).result;
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /arguments\.query: is required/);
  const failed = (await call({ name: "search_docs", arguments: { query: "x" } })).result;
  assert.deepEqual(failed, { content: [{ type: "text", text: "no site here" }], isError: true });
  assert.equal((await send({ jsonrpc: "2.0", id: 8, method: "prompts/get", params: { name: "nope" } })).error.code, -32602);
});

test("every tool module keeps the contract, and the manifest lists them all", async () => {
  const tools = await loadTools();
  assert.equal(tools.length, 9);
  const manifest = await toolManifest();
  assert.deepEqual(manifest.tools.map((tool) => tool.name), tools.map((entry) => entry.tool.name));
  for (const { tool } of tools) assert.ok(tool.description.length > 80, `${tool.name} tells the model enough`);
});

test("schema subset: what the validator checks, and a keyword it does not check fails loudly", () => {
  const schema = S.object({ q: S.string("", { minLength: 1, maxLength: 3 }), n: S.integer("", { minimum: 1, maximum: 5 }), tags: S.array(S.string(""), "", { maxItems: 1 }) }, ["q"]);
  assert.deepEqual(validate({ q: "ab", n: 2, tags: ["x"] }, schema), []);
  assert.deepEqual(validate({ q: "abcd", n: 0, tags: ["x", "y"], z: 1 }, schema), [
    "value.q: must be at most 3 characters (got 4)",
    "value.n: must be 1 or more",
    "value.tags: must have at most 1 items",
    "value.z: is not a known field (known: q, n, tags)"
  ]);
  assert.deepEqual(validate({ n: 1.5 }, schema), ["value.q: is required", "value.n: must be integer, got number"]);
  assert.throws(() => assertSupported({ type: "string", pattern: "^a" }, "t"), /no `pattern`/);
});

test("learning path: a step is a section with a command CI runs; its output block is the expected output", () => {
  const source = [
    "# Quickstart",
    "",
    "## 1. First",
    "<!-- verified-by: examples/a.test.mjs -->",
    "```bash",
    "node a.mjs",
    "```",
    "<!-- output-of: node a.mjs timeout=30 -->",
    "",
    "```text",
    "hello",
    "## not a heading inside a fence",
    "```",
    "## Reading only",
    "Nothing to run.",
    "## 2. Second",
    "<!-- output-of: node b.mjs timeout=30 requires=mount-namespace -->",
    "```text",
    "b",
    "```"
  ].join("\n");
  assert.deepEqual(parseSteps(source), [
    { heading: "1. First", depth: 2, command: "node a.mjs", expected: "hello\n## not a heading inside a fence", verifiedBy: "examples/a.test.mjs" },
    { heading: "2. Second", depth: 2, command: "node b.mjs", expected: "b", verifiedBy: null }
  ]);
});
