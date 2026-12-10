import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryScopeRef, createMemoryWriteGate } from "@omega/memory";
import { main } from "./extra-detectors.ts";

test("an extra detector runs on the text and on every string in data, and its span drives redaction", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();

  assert.equal(result.verdict, "flagged");
  assert.equal(result.blocked, false, "pii findings redact, they do not block");
  assert.deepEqual(result.content, {
    text: "Approver is [REDACTED:pii.acme-employee-id].",
    data: { reviewer: "[REDACTED:pii.acme-employee-id]" }
  });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "pii.acme-employee-id in text: EMP-…(10 chars)",
    "pii.acme-employee-id in data.reviewer: EMP-…(10 chars)",
    'blocked: false, safe copy: {"text":"Approver is [REDACTED:pii.acme-employee-id].","data":{"reviewer":"[REDACTED:pii.acme-employee-id]"}}'
  ]);
});

test("without the extra detector the built-ins pass the same content through", () => {
  const scope = createMemoryScopeRef({ id: "w", scope: "workspace", workspaceId: "acme" });
  const result = createMemoryWriteGate().screen({ scope, content: { text: "Approver is EMP-4417-Q." } });
  assert.equal(result.verdict, "clean");
  assert.equal(result.content.text, "Approver is EMP-4417-Q.");
});
