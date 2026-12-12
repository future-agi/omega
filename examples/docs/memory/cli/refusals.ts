/**
 * What `omega memory` refuses, and why: a write with no importance or no tenant, and a recall that
 * names no tenant. Prints the transcript the page shows.
 */
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const rule = "Deploys need the staging smoke test first.";
    cli.run(["put", "--content", rule, "--workspace-id", "acme"]);
    cli.run(["put", "--content", rule, "--importance", "0.8", "--scope", "workspace"]);
    cli.run(["put", "--content", rule, "--importance", "0.8", "--workspace-id", "acme"]);
    cli.run(["search", "--query", "staging smoke"]);
    cli.run(["search", "--query", "staging smoke", "--scope", "workspace"]);
    cli.run(["search", "--query", "staging smoke", "--scope", "global"]);
    cli.run(["search", "--query", "staging smoke", "--json"]);
    cli.run(["list"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs, store: cli.readJson<StoreFile>() };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
