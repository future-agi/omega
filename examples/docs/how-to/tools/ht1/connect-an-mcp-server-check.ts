// The command behind "Check that it works" on the how-to "Connect an MCP server". It starts the
// allowlisted notes server (cookbook 16's, a real MCP server over stdio) with its notes file in a
// temporary directory, runs the how-to's agent against three recorded OpenAI turns, then tries to
// mount a server that is on no allowlist. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/connect-an-mcp-server-check.ts
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry, connectAndRegisterMcpServer } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./connect-an-mcp-server.ts";

export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_1", name: "notes_add_note", arguments: { text: "The release is on Friday." } }]
    }, { tools: ["notes_add_note", "notes_list_notes"] }),
    replyExchange(MODELS.openai, {
      id: "02",
      toolCalls: [{ id: "call_2", name: "notes_list_notes", arguments: {} }]
    }, { toolResultIncludes: ["saved note 1"] }),
    replyExchange(MODELS.openai, { id: "03", text: "Saved. Your notes: The release is on Friday." }, {
      toolResultIncludes: ["The release is on Friday."]
    })
  ]
};

/** Try to mount a server that is in neither the catalog nor an allowlist. */
export async function mountUnlisted(): Promise<string> {
  try {
    await connectAndRegisterMcpServer("wiki", new ToolRegistry(), { allowlist: [] });
    return "mounted";
  } catch (error) {
    return error instanceof Error ? error.name : String(error);
  }
}

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-ht1-mcp-"));
  try {
    const notesFile = join(dir, "notes.json");
    const run = await withReplay(fixture, () => task(notesFile));
    console.log(`the notes file holds: ${readFileSync(notesFile, "utf8").replace(/\s+/g, " ").trim()}`);
    console.log(`mount "wiki": ${await mountUnlisted()}, nothing started`);
    return run;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
