// A project-scope MCP server is recorded but never loaded; the doctor warns; at user scope it runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli.ts";

test("project scope is recorded and ignored; user scope connects", async () => {
  const { transcript, runs } = await main();
  assert.deepEqual(runs.map((run) => run.status), [0, 0, 0, 0]);
  assert.match(transcript, /note: project-scope servers never auto-load \(safety floor\)/);
  assert.match(transcript, /▲ MCP config · 1 server\(s\) declared in the project chat\.config\.json are ignored for safety/u);
  assert.match(transcript, /status: {4}✓ connected \(<n>ms\) · 3 tools/u);
});
