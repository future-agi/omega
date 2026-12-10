/**
 * Where consolidation keeps its records, and the short forms: a receipt and rollback store of your
 * own, a receipt read back by id, `--commit` and `preview`, and a proof receipt saved for the run.
 * The store, its snapshot and a plan are set up first (not shown). Prints the transcript the page
 * shows.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { MemoryCliSession } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const setup = { hidden: true } as const;
    cli.run(["put", "--content", "Standup moved to 10:00.", "--importance", "0.4", "--workspace-id", "acme",
      "--kind", "working"], setup);
    cli.run(["snapshot", "export", "--out", "before.json"], setup);
    cli.run(["consolidation", "plan", "--bundle", "before.json", "--max-working-memory-age-ms", "0", "--out", "plan.json"], setup);

    const receipts = ["--receipt-store", "audit/receipts.json"];
    cli.run([
      "consolidation", "receipt", "create", "--plan", "plan.json", "--review-status", "approved",
      "--reviewer", "dana", ...receipts, "--conflict-impact", '{"open":0}', "--retention-impact", '{"pruned":0}'
    ]);
    cli.run(["consolidation", "receipt", "list", ...receipts]);
    cli.run([
      "consolidation", "receipt", "apply", "{memconrec_1}", ...receipts, "--bundle", "before.json",
      "--no-rehearsal", "--commit"
    ]);
    cli.run([
      "consolidation", "rollback", "preview", "--receipt", "{memconrec_1}", ...receipts,
      "--rollback-bundle", "before.json", "--allow-missing-undo-rehearsal", "--allow-missing-applied-result",
      "--allow-current-state-drift", "--rollback-store", "audit/rollbacks.json",
      "--save-proof", "--proof-source", "nightly-job"
    ]);
    cli.run(["consolidation", "rollback", "list", "--rollback-store", "audit/rollbacks.json", "--receipt-id", "{memconrec_1}"]);
    cli.run([
      "consolidation", "cycle", "--schedule-id", "hourly", "--interval-ms", "3600000",
      "--no-receipt", "--no-bundle", "--max-working-memory-age-ms", "0", "--low-importance-threshold", "0.5"
    ]);
    console.log(cli.transcript);
    const exists = (name: string) => existsSync(path.join(cli.dir, name));
    return {
      transcript: cli.transcript,
      runs: cli.runs,
      files: {
        receipts: exists("audit/receipts.json"),
        rollbacks: exists("audit/rollbacks.json"),
        defaultReceipts: exists(".omega/memory-consolidation-receipts.json"),
        proofs: exists(".omega/proof-receipts.json")
      },
      proofs: cli.readJson(".omega/proof-receipts.json"),
      receiptStore: cli.readJson("audit/receipts.json")
    };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
