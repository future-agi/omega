/**
 * The operation log and the projection: filter the log by kind, actor and target, and project the
 * store as a graph of nodes, edges and a timeline. Prints the transcript the page shows.
 */
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const acme = ["--workspace-id", "acme"];
    cli.run(["put", "--content", "Deploys need the staging smoke test first.", "--importance", "0.8", ...acme]);
    cli.run(["put", "--content", "Refunds need a ticket id.", "--importance", "0.7", ...acme]);
    cli.run([
      "block", "create", "--label", "style", "--content", "Answer in British English.",
      ...acme, "--actor-user-id", "dana"
    ]);
    cli.run([
      "link", "create", "--source-id", "{mem_1}", "--target-id", "{memblock_1}",
      "--actor-agent-id", "support-bot"
    ]);
    cli.run(["operations"]);
    cli.run(["operations", "--kind", "record.put", "--limit", "1"]);
    cli.run(["operations", "--actor-user-id", "dana"]);
    cli.run(["ops", "--actor-agent-id", "support-bot"]);
    cli.run(["ops", "--memory-id", "{mem_2}"]);
    cli.run(["project"]);
    cli.run(["project", "--workspace-id", "acme", "--no-operations"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs, store: cli.readJson<StoreFile>() };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
