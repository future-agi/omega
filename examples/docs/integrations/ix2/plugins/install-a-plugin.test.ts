// omega plugins: add refuses without --yes off a TTY, a required config variable holds the plugin
// back, inspect resolves the server, an edited file makes it drifted, and the registry lives under
// the OMEGA_HOME the CLI was given.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { OMEGA_CLI, omegaCli } from "./cli.ts";
import { main } from "./install-a-plugin-output.ts";
import { MANIFEST, SERVER } from "./install-a-plugin.ts";

test("install, configure, inspect and detect drift", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { added, inspected, verified, after } = await main();
  assert.equal(added.json.installed, true);
  assert.deepEqual(added.json.config, [{ name: "NOTES_FILE", required: true, secret: false }]);
  assert.match(added.json.registry, /home[/\\]plugins\.json$/, "the registry is under OMEGA_HOME");
  const [server] = inspected.json.resolvedServers;
  assert.equal(server.trusted, false, "a plugin server is never trusted");
  assert.deepEqual(server.enabledTools, ["add_note", "list_notes"]);
  assert.match(server.args[0], /notes-plugin[/\\]notes-server\.mjs$/, "${pluginRoot} is the plugin directory");
  assert.equal(verified.json.failed, 1);
  assert.match(after.json.plugins[0].availability.actual, /^[0-9a-f]{64}$/);
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "add without --yes: exit 1, nothing installed",
    "add --yes: exit 0, acme.notes@1.2.0, needs-config",
    "list with NOTES_FILE: available; servers acme.notes.notes",
    "  declared, not loaded: commands",
    "inspect: would start acme.notes.notes over stdio, env NOTES_FILE",
    "verify after an edit: exit 1, drifted",
    "list after the edit: drifted",
    "disable: exit 0; remove: exit 0"
  ]);
  assert.ok((await readFile(MANIFEST, "utf8")).includes("\"acme.notes\""));
  assert.ok((await readFile(SERVER, "utf8")).includes("list_notes"));
  assert.match(OMEGA_CLI, /packages[/\\]cli[/\\]dist[/\\]index\.js$/);
  assert.equal(typeof omegaCli, "function");
});
