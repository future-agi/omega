/**
 * Snapshots from the command line: export a baseline, diff and review a change, replay what an agent
 * would have been given, roll back through the review gate, and restore.
 * Prints the transcript the page shows.
 */
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const acme = ["--workspace-id", "acme"];
    cli.run(["put", "--content", "Deploys need the staging smoke test first.", "--importance", "0.8", ...acme]);
    cli.run(["snapshot", "create", "--label", "baseline"]);
    cli.run(["snapshot", "export", "--out", "backups/baseline.json", "--label", "baseline"]);
    cli.run(["put", "--content", "Refunds need a ticket id.", "--importance", "0.7", ...acme]);
    cli.run(["snapshot", "diff", "--from", "backups/baseline.json"]);
    cli.run(["snapshot", "export", "--out", "backups/current.json", "--label", "current"]);
    cli.run(["snapshot", "replay", "--bundle", "backups/current.json", "--query", "refund ticket", ...acme]);
    cli.run(["snapshot", "review", "--from", "backups/current.json", "--to", "backups/baseline.json"]);
    cli.run(["snapshot", "apply", "--from", "backups/current.json", "--to", "backups/baseline.json"]);
    cli.run([
      "snapshot", "apply", "--from", "backups/current.json", "--to", "backups/baseline.json",
      "--reviewed-gate", "destructive_changes_reviewed", "--reviewer", "dana", "--reason", "Refund rule withdrawn"
    ]);
    cli.run(["list"]);
    const afterApply = cli.readJson<StoreFile>();
    cli.run(["snapshot", "restore", "--bundle", "backups/current.json"]);
    cli.run(["list"]);
    console.log(cli.transcript);
    return {
      transcript: cli.transcript,
      runs: cli.runs,
      afterApply,
      store: cli.readJson<StoreFile>(),
      baseline: cli.readJson("backups/baseline.json")
    };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
