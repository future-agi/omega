// Connect an MCP server, live: the page's notes server, started as a real stdio subprocess, with the
// page's tool filter and approval handler, on a real model. The note is saved to a file and read back.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/tools/ht1/connect-an-mcp-server.live.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { mountNotes } from "./connect-an-mcp-server.ts";

const live = liveModel();

test("a real model saves and lists a note through the mounted MCP server", { skip: live.skip }, async () => {
  const file = join(mkdtempSync(join(tmpdir(), "omega-notes-")), "notes.json");
  const notes = await mountNotes(file);
  try {
    const asked: string[] = [];
    const result = await runAgent(
      { name: "Note taker", instructions: "Save notes with notes_add_note and read them with notes_list_notes.", model: live.id!, tools: notes.tools.filter((t) => ["notes_add_note", "notes_list_notes"].includes(t.name)) },
      "Remember that the release is on Friday, then list my notes.",
      { providers: [live.provider!], approveTool: (request) => { asked.push(`${request.toolName} (risk ${request.risk})`); return { approved: true, reviewerId: "you" }; } }
    );
    liveLog(`model: ${live.label}`);
    liveLog(`mounted ${notes.server.id}: ${notes.toolNames.join(", ")}`);
    for (const line of asked) liveLog(`approval asked: ${line}`);
    liveLog(`answer: ${liveText(result.content)}`);
    assert.match(readFileSync(file, "utf8"), /Friday/);
    assert.ok(asked.some((line) => line.startsWith("notes_add_note")));
    assert.match(liveText(result.content), /Friday/);
  } finally {
    await notes.client.close?.();
  }
});
