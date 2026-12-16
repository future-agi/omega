// MCP tool names: a local spec runs with the one-underscore `<server>_<tool>` name; the gateway's
// `<server>__<tool>` name is blocked by the agent contract, and omega run says which name to use.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, NAMES } from "./tool-names.ts";

test("a local spec takes <server>_<tool>; the gateway's <server>__<tool> is not registered locally", async () => {
  const { transcript, runs } = await main();
  const [, gateway, local] = runs;
  assert.equal(gateway?.status, 1, gateway?.stderr);
  assert.match(gateway!.stderr, new RegExp(`No tool is registered for '${NAMES.gateway}'`));
  assert.match(
    gateway!.stderr,
    new RegExp(`a local spec names this tool ${NAMES.local} \\(<server>_<tool>, one underscore\\)`),
  );
  assert.equal(local?.status, 0, local?.stderr);
  assert.match(
    local!.stderr,
    /mcp: notes connected, 3 tool\(s\): notes_add_note, notes_list_notes, notes_server_env/,
  );
  assert.doesNotMatch(local!.stderr, /No tool is registered/);
  assert.match(transcript, /Echo: What notes are there\?/);
});
