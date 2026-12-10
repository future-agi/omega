// chat/sessions-and-context "Add files to the context" and "Memory that outlasts a session": /add pins
// a file, @path attaches it to one message, /learn stores a convention, and a new session in the same
// project lists it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { main } from "./context.ts";

test("pinned and mentioned files reach the model; a learned convention outlives the session", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines, [
    "$ omega chat --backend echo --json    # first session",
    "> /add README.md",
    "  pinned README.md (editable)",
    "> @README.md what does this say?",
    "  the reply (echo repeats what the model was sent):",
    "  | Echo: @README.md what does this say?",
    "  |",
    "  | Referenced files:",
    '  | <file path="README.md">',
    "  | # Billing service",
    "  | Issues invoices every Monday.",
    "  |",
    "  | </file>",
    "  |",
    "  | Pinned context:",
    '  | <pinned-file path="README.md" mode="editable">',
    "  | # Billing service",
    "  | Issues invoices every Monday.",
    "  |",
    "  | </pinned-file>",
    "> /learn always use pnpm, never npm",
    "  learned: always use pnpm, never npm",
    "$ omega chat --backend echo --json    # a new session in the same project",
    "> /learned",
    "  always use pnpm, never npm  (corrected, gate: promote)",
    "> /memory",
    "  2 records (1 convention) · scopes project 2 / session 0 · search yes · ops yes · rollback yes · no secret reads · no model turn · no network"
  ]);
  const page = readFileSync(new URL("../../../../docs/public-docs/chat/sessions-and-context-details.md", import.meta.url), "utf8");
  const output = /<!-- output-of: [^\n]*\bcontext\.ts[^\n]*-->\s*```text\n([\s\S]*?)\n```/.exec(page);
  assert.ok(output, "the page declares the context output block");
  assert.deepEqual(output[1]!.split("\n").map((line) => line.trimEnd()), lines.map((line) => line.trimEnd()),
    "the page's context output matches the CLI");
});
