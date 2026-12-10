// Keyless test for cookbook 16. Run: node --test examples/cookbook/16-mcp-notes-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { McpServerNotAllowedError, ToolRegistry, connectAndRegisterMcpServer } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import { scriptedModel } from "@omega/core/testing";
import {
  NOTE,
  createModel,
  inspectNotesServer,
  mountNotesServer,
  openNotesClient,
  recordingApprover,
  registerWithCli,
  runNotesAgent
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const freshNotesFile = () => join(tempDir("omega-cookbook-16-test-"), "notes.json");
const readNotes = (file) => JSON.parse(readFileSync(file, "utf8"));

test("McpStdioClient reads the server's tools, resource and prompt", async () => {
  const client = openNotesClient({ notesFile: freshNotesFile() });
  try {
    const seen = await inspectNotesServer(client);
    assert.deepEqual(seen.tools, ["add_note", "list_notes", "server_env"]);
    assert.deepEqual(seen.resources, ["notes://all"]);
    assert.equal(seen.notesResource, "[]");
    assert.deepEqual(seen.prompts, ["summarize_notes"]);
    assert.equal(seen.promptText, "Summarize these 0 note(s) in a terse style.");
  } finally {
    await client.close();
  }
});

test("the server process gets a minimal environment plus the explicit grant, never this process's secrets", async () => {
  process.env.OMEGA_COOKBOOK_16_SECRET = "must-not-reach-the-server";
  const client = openNotesClient({ notesFile: freshNotesFile() });
  try {
    const result = await client.callTool("server_env", {});
    const keys = result.content[0].text.split(",");
    assert.ok(keys.includes("NOTES_FILE"), "the explicit env grant reaches the server");
    assert.ok(keys.includes("PATH"));
    assert.ok(!keys.includes("OMEGA_COOKBOOK_16_SECRET"), `server saw: ${keys.join(",")}`);
  } finally {
    delete process.env.OMEGA_COOKBOOK_16_SECRET;
    await client.close();
  }
});

test("an untrusted server's tools are all gated: the approver sees both calls, then the note is on disk", async () => {
  const model = createModel();
  const approvals = [];
  const notesFile = freshNotesFile();
  const { output, mounted, events } = await runNotesAgent({ model, notesFile, approveTool: recordingApprover(approvals) });

  // Imported with the notes_ namespace; every tool is risk high, approval on-risk, not read-only.
  assert.deepEqual(mounted.toolNames, ["notes_add_note", "notes_list_notes", "notes_server_env"]);
  assert.equal(mounted.fromCatalog, false);
  for (const tool of mounted.tools) {
    assert.equal(tool.annotations.risk, "high", tool.name);
    assert.equal(tool.annotations.approval.mode, "on-risk", tool.name);
    assert.equal(tool.annotations.readOnly, false, tool.name);
    assert.equal(tool.annotations.metadata.trustedServer, false, tool.name);
  }
  assert.deepEqual(model.requests[0].tools.map((schema) => schema.name), mounted.toolNames);

  // The approver saw both calls, the read-only list included, with the model's arguments.
  assert.deepEqual(approvals, [
    { toolName: "notes_add_note", arguments: { text: NOTE }, risk: "high" },
    { toolName: "notes_list_notes", arguments: {}, risk: "high" }
  ]);
  assert.deepEqual(
    events.filter((event) => event.kind === "tool.approval.resolved").map((event) => [event.data.toolName, event.data.approved]),
    [["notes_add_note", true], ["notes_list_notes", true]]
  );

  // The calls reached the server: the note is in the server's file, and list_notes returned it.
  assert.deepEqual(readNotes(notesFile), [NOTE]);
  const [added, listed] = output.toolResults;
  assert.equal(added.ok, true);
  assert.deepEqual(added.content, { content: [{ type: "text", text: "saved note 1" }], isError: false });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.content.structuredContent, { notes: [NOTE] });

  // The model was shown the list before it answered.
  const shown = model.requests[1].messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  assert.deepEqual(shown[1].structuredContent, { notes: [NOTE] });
  assert.equal(output.content, `Saved. You have 1 note(s): ${NOTE}.`);
});

test("with no approver, every call to an untrusted server is denied and the server never writes", async () => {
  const notesFile = freshNotesFile();
  const { output } = await runNotesAgent({ model: createModel(), notesFile });
  assert.deepEqual(
    output.toolResults.map((call) => [call.name, call.ok, call.error]),
    [
      ["notes_add_note", false, "Tool approval is required, but no approval handler is configured."],
      ["notes_list_notes", false, "Tool approval is required, but no approval handler is configured."]
    ]
  );
  assert.equal(existsSync(notesFile), false, "add_note never reached the server");
});

test("trusted: true believes readOnlyHint (list runs ungated) but add_note stays gated", async () => {
  const notesFile = freshNotesFile();
  const model = scriptedModel({
    id: "scripted-trusted",
    turns: [
      { content: "", toolCalls: [{ id: "a", name: "notes_add_note", arguments: { text: "x" } }, { id: "l", name: "notes_list_notes", arguments: {} }] },
      "done"
    ]
  });
  const { output, mounted } = await runNotesAgent({ model, notesFile, trusted: true });

  const modes = Object.fromEntries(mounted.tools.map((tool) => [tool.name, [tool.annotations.risk, tool.annotations.approval.mode]]));
  assert.deepEqual(modes, {
    notes_add_note: ["high", "on-risk"],
    notes_list_notes: ["low", "never"],
    notes_server_env: ["low", "never"]
  });
  const [added, listed] = output.toolResults;
  assert.equal(added.ok, false);
  assert.equal(added.error, "Tool approval is required, but no approval handler is configured.");
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.content.structuredContent, { notes: [] });
  assert.equal(existsSync(notesFile), false);
});

test("a result with isError: true becomes a failed tool call carrying the server's message", async () => {
  const model = scriptedModel({
    id: "scripted-empty-note",
    turns: [{ content: "", toolCalls: [{ id: "a", name: "notes_add_note", arguments: { text: "   " } }] }, "Nothing saved."]
  });
  const { output } = await runNotesAgent({ model, notesFile: freshNotesFile(), approveTool: recordingApprover([]) });
  assert.equal(output.toolResults.length, 1);
  assert.equal(output.toolResults[0].ok, false);
  assert.equal(output.toolResults[0].error, "note text is empty");
  assert.deepEqual(JSON.parse(model.requests[1].messages.at(-1).content), { ok: false, error: "note text is empty" });
});

test("a server id outside the catalog and the allowlist is refused before any client is used", async () => {
  const registry = new ToolRegistry();
  // An injected client stands in for the process; the allowlist is enforced before it is touched.
  const spy = { calls: 0, async listTools() { this.calls += 1; return []; }, async callTool() { this.calls += 1; return {}; } };
  await assert.rejects(connectAndRegisterMcpServer("notes", registry, { client: spy }), (error) => {
    assert.ok(error instanceof McpServerNotAllowedError);
    assert.equal(error.serverId, "notes");
    assert.ok(error.allowedIds.includes("filesystem"), "the curated catalog ids are listed");
    return true;
  });
  assert.equal(spy.calls, 0);
  assert.equal(registry.list().length, 0);

  // The same id with an allowlist entry mounts.
  const mounted = await mountNotesServer({ notesFile: freshNotesFile(), registry });
  try {
    assert.deepEqual(registry.list().map((tool) => tool.name), ["notes_add_note", "notes_list_notes", "notes_server_env"]);
  } finally {
    await mounted.client.close();
  }
});

test("omega mcp add / get / test register and probe the same server under a temp HOME", () => {
  const notesFile = freshNotesFile();
  const cli = registerWithCli({ notesFile });

  assert.equal(cli.add.status, 0, cli.add.stderr);
  assert.match(cli.add.stdout, /^Added MCP server 'notes' \(user scope, gated\)\./);
  const config = JSON.parse(readFileSync(join(cli.home, ".omega", "config.json"), "utf8"));
  assert.deepEqual(config.mcpServers, [{ name: "notes", command: process.execPath, args: [fileURLToPath(new URL("./notes-server.mjs", import.meta.url))], env: { NOTES_FILE: notesFile } }]);

  // get masks env values (the config file keeps them).
  assert.equal(cli.get.status, 0, cli.get.stderr);
  const got = JSON.parse(cli.get.stdout);
  assert.deepEqual(got.server.env, { NOTES_FILE: "[redacted]" });
  assert.deepEqual(got.safety, { secretValuesPrinted: false });

  // test connects, lists the tools, and does not leave the server running.
  assert.equal(cli.probe.status, 0, cli.probe.stderr);
  const probe = JSON.parse(cli.probe.stdout);
  assert.equal(probe.connected, true);
  assert.equal(probe.transport, "stdio");
  assert.deepEqual(probe.toolNames, ["add_note", "list_notes", "server_env"]);
  assert.deepEqual(probe.safety, { secretValuesPrinted: false, serverKeptRunning: false });
  assert.equal(existsSync(notesFile), false, "probing does not call any tool");
});

test("node examples/cookbook/16-mcp-notes-agent/index.mjs prints the approvals, the answer and the CLI receipts", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^server tools: add_note, list_notes, server_env$/m);
  assert.match(run.stdout, /^approvals asked: notes_add_note, notes_list_notes$/m);
  assert.match(run.stdout, /^answer: Saved\. You have 1 note\(s\): Ship the MCP cookbook on Friday\.$/m);
  assert.match(run.stdout, /^omega mcp get --json -> env \{"NOTES_FILE":"\[redacted\]"\}$/m);
  assert.match(run.stdout, /^omega mcp test --json -> connected=true tools=add_note,list_notes,server_env$/m);
});
