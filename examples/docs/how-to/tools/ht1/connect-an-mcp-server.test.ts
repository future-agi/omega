// How-to "Connect an MCP server": the allowlisted server starts, the agent is offered only the tools
// it is given, every call of an untrusted server is asked about, and an unlisted id is refused. Also:
// a trusted entry believes the server's read-only hint, no handler means no call, and the server gets
// only the environment it is granted.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { McpServerNotAllowedError, ToolRegistry, connectAndRegisterMcpServer, runAgent } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { fixture, main as check, mountUnlisted } from "./connect-an-mcp-server-check.ts";
import { NOTES_SERVER, mountNotes } from "./connect-an-mcp-server.ts";

function tempNotes() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-ht1-mcp-test-"));
  return { file: join(dir, "notes.json"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("check that it works: mounted, both calls asked about, the note written by the server", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await check();
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "mounted notes: notes_add_note, notes_list_notes, notes_server_env",
    "approval asked: notes_add_note (risk high)",
    "approval asked: notes_list_notes (risk high)",
    "answer: Saved. Your notes: The release is on Friday.",
    'the notes file holds: [ "The release is on Friday." ]',
    'mount "wiki": McpServerNotAllowedError, nothing started'
  ]);
  assert.deepEqual(requests[0]!.view.tools, ["notes_add_note", "notes_list_notes"], "notes_server_env is not offered");
  assert.deepEqual(result.toolResults.map((c) => c.ok), [true, true]);
  assert.deepEqual((result.toolResults[1]!.content as { structuredContent: unknown }).structuredContent, {
    notes: ["The release is on Friday."]
  });
});

test("step 2: an id on no allowlist throws McpServerNotAllowedError", async () => {
  assert.equal(await mountUnlisted(), "McpServerNotAllowedError");
  await assert.rejects(connectAndRegisterMcpServer("wiki", new ToolRegistry()), McpServerNotAllowedError);
});

test("step 1: untrusted, every tool is high risk; trusted, the read-only hint is believed", async () => {
  const notes = tempNotes();
  const untrusted = await mountNotes(notes.file);
  const trusted = await connectAndRegisterMcpServer("notes", new ToolRegistry(), {
    allowlist: [{ ...NOTES_SERVER, trusted: true }],
    namespace: "notes_",
    env: { NOTES_FILE: notes.file }
  });
  try {
    const risks = (tools: typeof untrusted.tools) => tools.map((tool) => `${tool.name}:${tool.annotations?.risk}`);
    assert.deepEqual(risks(untrusted.tools), ["notes_add_note:high", "notes_list_notes:high", "notes_server_env:high"]);
    assert.equal(risks(trusted.tools).includes("notes_list_notes:low"), true);
  } finally {
    await untrusted.client.close?.();
    await trusted.client.close?.();
    notes.done();
  }
});

test("step 3: with no approveTool the call is refused and never reaches the server", async (t) => {
  t.mock.method(console, "log", () => {});
  const notes = tempNotes();
  const mounted = await mountNotes(notes.file);
  try {
    const exchanges = [
      fixture.exchanges[0]!,
      replyExchange(MODELS.openai, { id: "02", text: "I could not save it." }, { toolResultIncludes: ["approval"] })
    ];
    const { result } = await withReplay({ exchanges }, () =>
      runAgent(
        { name: "Note taker", instructions: "Save notes.", model: "openai:gpt-4o-mini", tools: mounted.tools.slice(0, 2) },
        "Remember that the release is on Friday."
      )
    );
    assert.equal(result.toolResults[0]!.error, "Tool approval is required, but no approval handler is configured.");
    const listed = await mounted.client.callTool("list_notes", {});
    assert.deepEqual(listed.structuredContent, { notes: [] });
  } finally {
    await mounted.client.close?.();
    notes.done();
  }
});

test("step 2: the server process gets only the variables it is granted, not this process's", async () => {
  const notes = tempNotes();
  process.env.HT1_SECRET_FOR_TEST = "do-not-leak";
  const mounted = await mountNotes(notes.file);
  try {
    const env = await mounted.client.callTool("server_env", {});
    const names = (env.content?.[0] as { text: string }).text.split(",");
    assert.equal(names.includes("NOTES_FILE"), true);
    assert.equal(names.includes("HT1_SECRET_FOR_TEST"), false);
  } finally {
    delete process.env.HT1_SECRET_FOR_TEST;
    await mounted.client.close?.();
    notes.done();
  }
});
