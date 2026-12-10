// Install the plugin with the CLI in a temporary OMEGA_HOME, then run use-from-code.ts against it,
// first without its configuration and then with it.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { omegaCli } from "./cli.ts";
import { writePlugin } from "./install-a-plugin.ts";
import { main as example } from "./use-from-code.ts";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-plugins-code-"));
  try {
    const home = join(dir, "home");
    await writePlugin(join(dir, "notes-plugin"));
    await omegaCli(dir, home)(["plugins", "add", "./notes-plugin", "--yes"]);
    const unconfigured = await example(home, {});
    const configured = await example(home, { NOTES_FILE: join(dir, "notes.json") });
    return { unconfigured, configured };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
