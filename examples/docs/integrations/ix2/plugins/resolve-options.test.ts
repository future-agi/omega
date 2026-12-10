// Each resolve option decides whether the plugin's server starts: configuration, engine version,
// a server name already taken, and a changed plugin tree.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./resolve-options.ts";

test("what holds a plugin back", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { plugin } = await main();
  assert.equal(plugin.manifest.engines.omega, ">=0.0.1");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "configured     acme.notes.notes /opt/plugins/notes/notes-server.mjs",
    "no NOTES_FILE  not started: needs-config",
    "older omega    not started: engine-mismatch",
    "name taken     not started: name-collision",
    "files changed  not started: drifted"
  ]);
});
