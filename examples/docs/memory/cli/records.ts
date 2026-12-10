/**
 * The smallest `omega memory` session: store two facts for a workspace, list them, and recall one.
 * Prints the transcript the page shows (ids and times as placeholders).
 */
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    cli.run([
      "put",
      "--content", "Deploys need the staging smoke test first.",
      "--importance", "0.8",
      "--workspace-id", "acme",
      "--kind", "procedural"
    ]);
    cli.run([
      "put",
      "--content", "Invoices above 50000 USD need a second signature.",
      "--importance", "0.9",
      "--workspace-id", "acme"
    ]);
    cli.run(["list"]);
    cli.run(["search", "--query", "staging smoke", "--workspace-id", "acme"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs, store: cli.readJson<StoreFile>() };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
