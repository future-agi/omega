/**
 * Read back consolidation receipts and rollbacks: list with filters, and get one by id. Two cycles
 * and a rollback dry run have been recorded first (not shown). Prints the transcript the page shows.
 */
import { MemoryCliSession } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const setup = { hidden: true } as const;
    cli.run(["put", "--content", "Standup moved to 10:00.", "--importance", "0.4", "--workspace-id", "acme",
      "--kind", "working"], setup);
    cli.run(["consolidation", "cycle", "--schedule-id", "nightly", "--max-working-memory-age-ms", "0",
      "--receipt-out", "held.json"], setup);
    cli.run(["consolidation", "cycle", "--schedule-id", "weekly", "--max-working-memory-age-ms", "0",
      "--review-status", "approved", "--reviewer", "dana", "--eval-ref", "eval:retrieval", "--bundle-out", "before.json", "--receipt-out", "ready.json"], setup);
    cli.run(["consolidation", "rollback", "apply", "--receipt", "ready.json", "--rollback-bundle", "before.json",
      "--allow-missing-undo-rehearsal", "--allow-missing-applied-result", "--allow-current-state-drift",
      "--release-id", "rel-9"], setup);

    cli.run(["consolidation", "receipt", "list"]);
    cli.run(["consolidation", "receipt", "list", "--status", "ready", "--apply-decision", "apply"]);
    cli.run(["consolidation", "receipt", "list", "--review-status", "pending", "--limit", "1"]);
    cli.run(["consolidation", "receipt", "get", "{memconrec_1}"]);
    cli.run(["consolidation", "receipt", "get", "memconrec_missing"]);
    cli.run(["consolidation", "rollback", "list", "--release-id", "rel-9", "--mode", "dry_run"]);
    cli.run(["consolidation", "rollback", "get", "{memconrollback_1}"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
