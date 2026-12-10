// loadOmegaMcpServers + connectOmegaMcpServers: a server recorded at user scope (here written the way
// `omega mcp add notes node notes-server.mjs` writes it) loads with its three tools outside chat.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { main } from "./user-servers.ts";

const NOTES_SERVER = fileURLToPath(new URL("../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url));

test("the user-scope notes server loads with its tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const home = mkdtempSync(join(tmpdir(), "omega-mcp-user-servers-"));
  const saved = { home: process.env.OMEGA_HOME, profile: process.env.OMEGA_PROFILE };
  try {
    writeFileSync(join(home, "config.json"), JSON.stringify({ mcpServers: [{ name: "notes", command: process.execPath, args: [NOTES_SERVER] }] }));
    process.env.OMEGA_HOME = home;
    delete process.env.OMEGA_PROFILE;
    const { lines, toolNames } = await main();
    assert.deepEqual(lines, ["notes: connected, notes_add_note, notes_list_notes, notes_server_env"]);
    assert.deepEqual(toolNames, ["notes_add_note", "notes_list_notes", "notes_server_env"]);
  } finally {
    if (saved.home === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = saved.home;
    if (saved.profile !== undefined) process.env.OMEGA_PROFILE = saved.profile;
    rmSync(home, { recursive: true, force: true });
  }
});
