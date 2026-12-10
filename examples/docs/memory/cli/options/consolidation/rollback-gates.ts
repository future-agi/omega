/**
 * The evidence and gate flags of `consolidation rollback rehearse` and `apply`. A plan has been
 * applied first (not shown): its receipt, apply result and the snapshots before and after it are
 * on disk. Prints the transcript the page shows.
 */
import { MemoryCliSession, type StoreFile } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const setup = { hidden: true } as const;
    cli.run(["put", "--content", "Standup moved to 10:00.", "--importance", "0.4", "--workspace-id", "acme",
      "--kind", "working"], setup);
    cli.run(["snapshot", "export", "--out", "before.json"], setup);
    cli.run(["consolidation", "plan", "--bundle", "before.json", "--max-working-memory-age-ms", "0", "--out", "plan.json"], setup);
    cli.run(["consolidation", "receipt", "create", "--plan", "plan.json", "--review-status", "approved",
      "--reviewer", "dana", "--out", "receipt.json"], setup);
    cli.run(["consolidation", "receipt", "apply", "--receipt", "receipt.json", "--bundle", "before.json",
      "--no-rehearsal", "--mode", "apply", "--out", "apply.json"], setup);
    cli.run(["snapshot", "export", "--out", "after.json"], setup);

    const rehearse = ["consolidation", "rollback", "rehearse", "--receipt", "receipt.json"];
    cli.run(rehearse);
    cli.run([
      ...rehearse, "--apply-result", "apply.json", "--release-id", "rel-7",
      "--rollback-ref", "rollback:drill-3", "--out", "undo.json"
    ]);
    const rollback = [
      "consolidation", "rollback", "apply", "--receipt", "receipt.json", "--rollback-bundle", "before.json"
    ];
    cli.run(rollback);
    const evidence = ["--undo-rehearsal", "undo.json", "--apply-result", "apply.json"];
    cli.run([...rollback, ...evidence, "--expected-current-bundle", "after.json", "--require-approval"]);
    cli.run([
      "consolidation", "rollback", "dry-run", "--receipt", "receipt.json", "--rollback-bundle", "before.json",
      ...evidence, "--expected-current-bundle", "after.json", "--require-approval",
      "--approval-ref", "approval:OPS-12", "--approved-by", "dana", "--include-bundles",
      "--proof-out", "proof.json", "--proof-store", "proofs.json", "--proof-tag", "drill", "--out", "rollback.json"
    ]);
    cli.run([...rollback, ...evidence, "--allow-current-state-drift", "--mode", "apply", "--no-record"]);
    cli.run([
      ...rollback, ...evidence, "--allow-current-state-drift", "--mode", "apply", "--no-record",
      "--approval-ref", "approval:OPS-12"
    ]);
    cli.run(["consolidation", "rollback", "list"]);
    console.log(cli.transcript);
    return {
      transcript: cli.transcript,
      runs: cli.runs,
      rollback: cli.readJson("rollback.json"),
      proof: cli.readJson("proof.json"),
      proofs: cli.readJson("proofs.json"),
      store: cli.readJson<StoreFile>()
    };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
