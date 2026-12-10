// Reference page `omega workflow`: the run-store commands print what the page shows, with the exit codes it lists.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./store-commands.ts";

test("an expired run lists under waiting, is refused as a status, and resumes to its onExpire answer", async () => {
  const lines = await main();
  const text = lines.join("\n");
  assert.deepEqual(lines.filter((line) => line.startsWith("exit ")), ["exit 0", "exit 1", "exit 0", "exit 0", "exit 0"]);
  assert.match(text, /\$ omega workflow list --status waiting\n[^$]*- <first> expired workflow=release-sign-off/);
  assert.match(text, /Unknown workflow run status: expired\nexit 1/);
  assert.match(text, /\$ omega workflow get <first>\nStatus: expired/);
  assert.match(text, /\$ omega workflow resume <first>\nStatus: succeeded\nOutput: [^\n]*"approved":false[^\n]*"expired":true/);
  assert.match(text, /\$ omega workflow approve <second>[^\n]*\nStatus: succeeded\nOutput: [^\n]*"approved":true/);
});
