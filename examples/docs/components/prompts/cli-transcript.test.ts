// The `omega prompt` transcript the prompts page shows, run against the built CLI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli-transcript.ts";

test("every command prints what the page shows, and render without a required variable exits 1", () => {
  const lines = main();
  assert.equal(lines[1], "prompt promptv_53613fd7c9bc94fb v1 stored (support-triage)");
  assert.equal(lines[3], "prompt promptv_c3ba122ad12af183 v2 stored (support-triage)");
  assert.equal(
    lines[9],
    [
      "promptv_f2a92a0a4712a4cb v1 agent:order-support:instructions Order support instructions",
      "promptv_53613fd7c9bc94fb v1 support-triage Support triage",
      "promptv_c3ba122ad12af183 v2 support-triage Support triage",
      "promptv_f989ac71b83e65b3 v1 ticket-message Ticket message"
    ].join("\n")
  );
  assert.equal(lines[13], "prompt diff changed (1 changes)\nchanged $.template");
  assert.equal(lines[15], "Ticket from a free customer: Where is my invoice?");
  assert.equal(lines[17], "Missing required prompt variables: ticket (exit 1)");
});
