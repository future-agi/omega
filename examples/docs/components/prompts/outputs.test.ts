// Pins the lines the Prompts page's new output blocks show, one test per script.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as diff } from "./diff-output.ts";
import { main as fileRegistry } from "./file-registry-output.ts";
import { main as messageTemplate } from "./message-template-output.ts";

test("message-template-output.ts", async () => {
  assert.deepEqual(await messageTemplate(), [
    'pinned: version 1, tags ["prod"]',
    'user message sent: "Ticket from a team customer:\\nI was charged twice."',
    "answer: billing"
  ]);
});

test("file-registry-output.ts", async () => {
  assert.deepEqual(await fileRegistry(), [
    "writer created version 1, colleague created version 2",
    "version 2 points back to version 1: true",
    "writer's latestVersion: version 2",
    "unknown id: undefined",
    "file: format version 1, 2 prompt versions"
  ]);
});

test("diff-output.ts", async () => {
  assert.deepEqual(await diff(), [
    "changed: true",
    '  $.template changed: "Classify the ticket." -> "Classify the ticket. Reply with one word."',
    "summary fields: id, promptId, version, fingerprint, name, role, model, variables, tags, createdAt, previousVersionId",
    "stored label: 2026-09, template kept: true"
  ]);
});
