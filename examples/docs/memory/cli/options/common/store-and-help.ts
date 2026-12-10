/**
 * Flags every `omega memory` subcommand reads: `--store` picks the store file, `--json` prints
 * machine-readable output, and `--help` prints usage without opening a store.
 * Prints the transcript the page shows.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { MemoryCliSession } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    cli.run([
      "put", "--content", "Deploys need the staging smoke test first.", "--importance", "0.8",
      "--workspace-id", "acme", "--store", "team/memory.json"
    ]);
    cli.run(["list", "--store", "team/memory.json", "--json"]);
    cli.run(["list"]);
    cli.run(["conflicts", "--help"]);
    console.log(cli.transcript);
    return {
      transcript: cli.transcript,
      runs: cli.runs,
      teamStore: existsSync(path.join(cli.dir, "team", "memory.json")),
      defaultStore: existsSync(path.join(cli.dir, ".omega", "memory.json"))
    };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
