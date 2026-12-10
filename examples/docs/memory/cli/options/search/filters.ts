/**
 * `omega memory list` and `search` filters. The store is set up first (not shown): a workspace with a
 * procedural deploy rule tagged `deploys`, a semantic invoice rule, and Ada's metric-units preference.
 * Prints the transcript the page shows.
 */
import { MemoryCliSession } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const setup = { hidden: true } as const;
    const acme = ["--workspace-id", "acme"];
    cli.run(["put", "--content", "Deploys need the staging smoke test first.", "--importance", "0.8", ...acme,
      "--kind", "procedural", "--tag", "deploys"], setup);
    cli.run(["put", "--content", "Deploys to production need two approvals.", "--importance", "0.7", ...acme,
      "--kind", "semantic", "--tag", "deploys"], setup);
    cli.run(["put", "--content", "Wants metric units in reports about deploys.", "--importance", "0.6",
      "--scope", "user", "--owner-id", "ada", "--kind", "preference"], setup);

    cli.run(["list", "--kind", "procedural"]);
    cli.run(["list", "--kinds", "semantic,preference"]);
    cli.run(["list", "--scope", "user", "--owner-id", "ada"]);
    cli.run(["list", "--tag", "deploys", "--workspace-id", "acme"]);
    cli.run(["search", "-q", "deploys", "--workspace-id", "acme", "--limit", "1"]);
    cli.run(["search", "deploys", "--workspace-id", "acme", "--kind", "semantic"]);
    cli.run(["search", "--query", "deploys", "--scopes", "workspace,user", "--workspace-id", "acme", "--owner-id", "ada"]);
    cli.run(["search", "--query", "deploys", "--workspace-id", "acme", "--tag", "deploys", "--kind", "semantic"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
