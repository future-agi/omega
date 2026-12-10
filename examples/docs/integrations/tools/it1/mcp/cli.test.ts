// `omega mcp` in a fresh home: add a stdio server, probe it, disable it, remove it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, probeFrom } from "./cli.ts";

test("omega mcp add, test, disable and remove, as the page shows them", async () => {
  const lines = await main();
  assert.deepEqual(lines, [
    '$ omega mcp add notes node "$PWD/examples/cookbook/16-mcp-notes-agent/notes-server.mjs"',
    "Added MCP server 'notes' (user scope, gated). Run 'omega chat' to use its tools.",
    "$ omega mcp test notes",
    'MCP probe "notes" (user scope)',
    "  transport: stdio · node $PWD/examples/cookbook/16-mcp-notes-agent/notes-server.mjs",
    "  enabled:   yes",
    "  auth:      none required",
    "  status:    ✓ connected (NNms) · 3 tools",
    "  tools:     3 — add_note, list_notes, server_env",
    "$ omega mcp disable notes",
    "Disabled 'notes' (config kept). Chat skips it until you enable.",
    "Re-enable: omega mcp enable notes",
    "$ omega mcp remove notes",
    "Removed MCP server 'notes' (user scope)."
  ]);
});

test("the server a user-scope add records starts from any directory with an absolute path, and only from the checkout with a relative one", async () => {
  const absolute = await probeFrom("absolute");
  assert.match(absolute.added, /^Added MCP server 'notes' \(user scope, gated\)/);
  assert.match(absolute.probe, /status: {4}✓ connected \(\d+ms\) · 3 tools/, absolute.probe);
  // The relative path the page used to show: stored as written, so from another directory the
  // server cannot start (known positive for the page change).
  const relative = await probeFrom("relative");
  assert.match(relative.probe, /✗ not connected/, relative.probe);
  assert.match(relative.probe, /MCP stdio server exited with code 1/, relative.probe);
});
