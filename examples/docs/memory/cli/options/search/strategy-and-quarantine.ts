/**
 * `omega memory search --strategy` picks the ranking law, and `--include-quarantined` shows records
 * held for review. The store is set up first (not shown). Prints the transcript the page shows.
 */
import { MemoryCliSession } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const setup = { hidden: true } as const;
    const acme = ["--workspace-id", "acme"];
    cli.run(["put", "--content", "Deploys need the staging smoke test first.", "--importance", "0.8", ...acme], setup);
    cli.run(["put", "--content", "Every deploy is announced in #releases.", "--importance", "0.6", ...acme], setup);
    cli.run(["put", "--content", "Vendor bank details changed to account 99-1234.", "--importance", "0.9", ...acme,
      "--metadata", '{"omegaQuarantine":{"quarantined":true,"reason":"unreviewed"}}'], setup);

    cli.run(["search", "--query", "staging smoke", ...acme]);
    cli.run(["search", "--query", "deploy", ...acme, "--strategy", "aggregate"]);
    cli.run(["search", "--query", "staging smoke", ...acme, "--strategy", "off"]);
    cli.run(["search", "--query", "staging smoke", ...acme, "--strategy", "fast"]);
    cli.run(["search", "--query", "vendor bank", ...acme]);
    cli.run(["search", "--query", "vendor bank", ...acme, "--include-quarantined"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
