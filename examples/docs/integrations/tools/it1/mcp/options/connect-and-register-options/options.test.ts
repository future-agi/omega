// ConnectAndRegisterOptions: what each option changes about the servers that may connect, the
// client that is built, and the names the tools are registered under.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectAndRegisterMcpServer, McpServerNotAllowedError, McpStdioClient, ToolRegistry } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { startNotesHttpServer } from "../../http-server.ts";
import { SAVE_TO_BOTH } from "../../replies.ts";
import { main as allowlist } from "./allowlist.ts";
import { main as viaHttp } from "./http.ts";
import { main as namespaceAndClient } from "./namespace-and-client.ts";
import { main as twoServers } from "./two-servers.ts";

test("an allowlisted server connects with the default namespace; an unknown id is refused", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-mcp-allow-"));
  try {
    const { mounted, registry } = await allowlist(dir);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
      "registered: notes.add_note, notes.list_notes, notes.server_env",
      'McpServerNotAllowedError: MCP server "scratchpad" is not allowed: it is not in the curated catalog or the caller allowlist'
    ]);
    assert.equal(mounted.fromCatalog, false);
    assert.equal(mounted.namespace, "notes.");
    assert.deepEqual(registry.list().map((tool) => tool.name), mounted.toolNames);
    assert.equal(registry.get("notes.add_note")!.annotations!.risk, "high", "untrusted unless the entry says trusted");
    // main() closed the client; the next call starts the server again, in the same cwd with the same
    // env grant, so the relative NOTES_FILE lands in dir.
    const saved = await registry.execute("notes.add_note", { text: "granted file" }, {} as never);
    await mounted.client.close?.();
    assert.equal(saved.ok, true);
    assert.deepEqual(JSON.parse(await readFile(join(dir, "notes.json"), "utf8")), ["granted file"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("namespace replaces the prefix, and an injected client is used as it is", async (t) => {
  t.mock.method(console, "log", () => {});
  const mounted = await namespaceAndClient();
  assert.equal(mounted.namespace, "team.");
  assert.deepEqual(mounted.toolNames, ["team.add_note", "team.list_notes", "team.server_env"]);
});

test("an injected client does not bypass the allowlist, and a catalog id reports fromCatalog", async () => {
  const client = new McpStdioClient({ command: process.execPath, args: ["-e", ""] });
  await assert.rejects(connectAndRegisterMcpServer("scratchpad", new ToolRegistry(), { client }), McpServerNotAllowedError);
  const fake = { listTools: async () => [{ name: "get_time" }], callTool: async () => ({ content: [] }) };
  const time = await connectAndRegisterMcpServer("time", new ToolRegistry(), { client: fake });
  assert.equal(time.fromCatalog, true);
  assert.deepEqual(time.toolNames, ["time.get_time"]);
  assert.equal(time.server.command, "uvx");
});

test("authToken, headers and fetch reach an http server from the allowlist", async (t) => {
  t.mock.method(console, "log", () => {});
  const server = await startNotesHttpServer();
  try {
    const { mounted, sent } = await viaHttp(server.url, "token-123");
    assert.deepEqual(mounted.toolNames, ["notes-remote.add_note", "notes-remote.list_notes"]);
    assert.equal(server.requests[0]!.headers.authorization, "Bearer token-123");
    assert.equal(server.requests[0]!.headers["x-tenant"], "acme");
    // Every request went through the fetch the call was given, the handshake included.
    assert.deepEqual(sent, ["initialize", "notifications/initialized", "tools/list"]);
    assert.deepEqual(server.requests.map((request) => request.body.method), sent);
  } finally {
    await server.close();
  }
});

test("two servers in one registry: both namespaces reach the model and each call reaches its server", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = await startNotesHttpServer();
  try {
    const { result: run, requests } = await withReplay({ exchanges: SAVE_TO_BOTH }, () => twoServers(server.url));
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
      "tools: notes.add_note, notes.list_notes, notes.server_env, team.add_note, team.list_notes",
      "called: notes.add_note, team.add_note",
      "answer: Saved in your notes and the team's."
    ]);
    // The model sees the dotted names with `_`; each call maps back to its registered tool.
    assert.deepEqual(requests[0]!.view.tools,
      ["notes_add_note", "notes_list_notes", "notes_server_env", "team_add_note", "team_list_notes"]);
    assert.deepEqual(run.result.toolResults.map((call) => [call.name, call.ok]),
      [["notes.add_note", true], ["team.add_note", true]]);
    assert.deepEqual(run.mounts.map((mount) => [mount.server.transport, mount.fromCatalog]),
      [["stdio", false], ["http", false]]);
    // The HTTP server received the team call; the stdio server answered the other.
    const calls = server.requests.filter((request) => request.body.method === "tools/call");
    assert.deepEqual(calls.map((request) => request.body.params?.name), ["add_note"]);
    assert.match(JSON.stringify(run.result.toolResults[0]!.content), /saved note 1/);
    // Both servers are untrusted: both add_note tools are high risk and need the approveTool handler.
    assert.equal(run.registry.get("notes.add_note")!.annotations!.risk, "high");
    assert.equal(run.registry.get("team.add_note")!.annotations!.risk, "high");
    assert.deepEqual(["notes.add_note", "team.add_note"].map((name) => run.registry.get(name)!.annotations!.approval?.mode),
      ["on-risk", "on-risk"]);
  } finally {
    await server.close();
  }
});

test("a descriptor passed as the server is looked up by its id: the allowlist entry is what connects", async () => {
  const stray = { id: "notes", name: "Notes", description: "Notes", transport: "stdio" as const, command: "not-a-command" };
  await assert.rejects(connectAndRegisterMcpServer(stray, new ToolRegistry()), McpServerNotAllowedError);
  const fake = { listTools: async () => [{ name: "get_time" }], callTool: async () => ({ content: [] }) };
  const mounted = await connectAndRegisterMcpServer({ ...stray, id: "time" }, new ToolRegistry(), { client: fake });
  assert.equal(mounted.server.command, "uvx", "the catalog entry for the id, not the descriptor passed in");
});
