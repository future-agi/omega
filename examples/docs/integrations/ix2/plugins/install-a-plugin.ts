// The plugins page's minimal example, as CI runs it: install the notes plugin with the CLI, see it
// wait for its configuration, inspect what would start, then edit a file and watch verify refuse it.
// Every command runs in a temporary directory with its own OMEGA_HOME.
import { appendFile, cp } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { omegaCli } from "./cli.ts";

export const PLUGIN = fileURLToPath(new URL("./notes-plugin", import.meta.url));
export const MANIFEST = fileURLToPath(new URL("./notes-plugin/omega.plugin.json", import.meta.url));
/** The plugin's server: cookbook 16's notes server, copied into the plugin directory. */
export const SERVER = fileURLToPath(
  new URL("../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);

/** Lay out the plugin in `dir`: its manifest and the server it runs. */
export async function writePlugin(dir: string) {
  await cp(PLUGIN, dir, { recursive: true });
  await cp(SERVER, join(dir, "notes-server.mjs"));
}

export async function main(dir: string) {
  const plugin = join(dir, "notes-plugin");
  await writePlugin(plugin);
  const omega = omegaCli(dir, join(dir, "home"));
  const configured = { NOTES_FILE: join(dir, "notes.json") };

  const refused = await omega(["plugins", "add", "./notes-plugin"]);
  console.log(`add without --yes: exit ${refused.exit}, nothing installed`);
  const added = await omega(["plugins", "add", "./notes-plugin", "--yes", "--json"]);
  const status = added.json.availability.status;
  console.log(`add --yes: exit ${added.exit}, ${added.json.id}@${added.json.version}, ${status}`);
  const listed = await omega(["plugins", "list", "--json"], configured);
  const [row] = listed.json.plugins;
  console.log(`list with NOTES_FILE: ${row.availability.status}; servers ${row.servers}`);
  console.log(`  declared, not loaded: ${row.unsupportedContributions}`);
  const inspected = await omega(["plugins", "inspect", "acme.notes", "--json"], configured);
  const [server] = inspected.json.resolvedServers;
  console.log(`inspect: would start ${server.name} over ${server.transport}, env ${server.envKeys}`);

  await appendFile(join(plugin, "notes-server.mjs"), "\n// edited after it was approved\n");
  const verified = await omega(["plugins", "verify", "--json"]);
  console.log(`verify after an edit: exit ${verified.exit}, ${verified.json.results[0].status}`);
  const after = await omega(["plugins", "list", "--json"], configured);
  console.log(`list after the edit: ${after.json.plugins[0].availability.status}`);
  const disabled = await omega(["plugins", "disable", "acme.notes"]);
  const removed = await omega(["plugins", "remove", "acme.notes"]);
  console.log(`disable: exit ${disabled.exit}; remove: exit ${removed.exit}`);
  return { added, listed, inspected, verified, after };
}
