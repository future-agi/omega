// Pins what the "Check that it works" script prints, so the page's output block and this test agree.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./check.ts";

export const EXPECTED = [
  "$ omega workflow approvals",
  "Workflow approval queue: .omega/workflow-runs.json",
  "Approvals: 2",
  "",
  "- <2.4.0> approval=release-approval workflow=release node=approval checkpoint=<workflow_checkpoint>",
  "  Read the notes, then approve or reject the release.",
  "- <2.5.0> approval=release-approval workflow=release node=approval checkpoint=<workflow_checkpoint>",
  "  Read the notes, then approve or reject the release.",
  "",
  "$ omega workflow get <2.4.0>",
  "Status: waiting",
  'Output: {"waiting":{"kind":"approval","nodeId":"approval","reason":"Read the notes, then approve or reject the release.","approvalId":"release-approval","input":"# 2.4.0\\n- Faster cold start\\n- Fixes the login redirect loop"}}',
  "",
  '$ omega workflow approve <2.4.0> --reason "Notes match the changes."',
  "Status: succeeded",
  'Output: {"action":"publish","version":"2.4.0","notes":"# 2.4.0\\n- Faster cold start\\n- Fixes the login redirect loop"}',
  "",
  '$ omega workflow approve <2.5.0> --reject --reason "Dropping Node 20 needs a migration note."',
  "Status: succeeded",
  'Output: {"action":"hold","version":"2.5.0","because":"Dropping Node 20 needs a migration note."}',
  "",
  "2.4.0: published=true",
  "2.5.0: published=false",
  "CHANGELOG.md:",
  "# 2.4.0",
  "- Faster cold start",
  "- Fixes the login redirect loop"
];

test("the check approves 2.4.0, holds 2.5.0 and publishes only the approved release", async () => {
  const lines = await main();
  assert.deepEqual(lines.join("\n").split("\n"), EXPECTED);
});
