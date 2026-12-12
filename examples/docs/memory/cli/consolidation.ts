/**
 * Governed consolidation from the command line: plan from a snapshot, record an approved receipt,
 * rehearse it, apply it, then rehearse and apply the rollback.
 * Prints the transcript the page shows.
 */
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const acme = ["--workspace-id", "acme"];
    const deploy = "Deploys need the staging smoke test first.";
    cli.run(["put", "--content", "Standup moved to 10:00.", "--importance", "0.4", ...acme, "--kind", "working"]);
    cli.run(["put", "--content", deploy, "--importance", "0.8", ...acme, "--kind", "procedural"]);
    cli.run(["put", "--content", deploy, "--importance", "0.8", ...acme, "--kind", "procedural", "--allow-duplicate"]);
    cli.run(["snapshot", "export", "--out", "backups/before.json"]);
    cli.run([
      "consolidation", "plan", "--bundle", "backups/before.json",
      "--max-working-memory-age-ms", "0", "--out", "plan.json"
    ]);
    cli.run(["consolidation", "receipt", "create", "--plan", "plan.json"]);
    cli.run([
      "consolidation", "receipt", "create", "--plan", "plan.json", "--review-status", "approved",
      "--reviewer", "dana", "--eval-ref", "eval:retrieval-smoke", "--out", "receipt.json"
    ]);
    cli.run([
      "consolidation", "receipt", "rehearse", "--receipt", "receipt.json",
      "--rehearsal-ref", "rehearsal:staging", "--rehearsed-action", "all", "--out", "rehearsal.json"
    ]);
    const applyArgs = [
      "consolidation", "receipt", "apply", "--receipt", "receipt.json",
      "--bundle", "backups/before.json", "--rehearsal", "rehearsal.json"
    ];
    cli.run(applyArgs);
    cli.run([...applyArgs, "--mode", "apply", "--out", "apply.json"]);
    cli.run(["list"]);
    const afterApply = cli.readJson<StoreFile>();
    cli.run(["snapshot", "export", "--out", "backups/after.json"]);
    cli.run([
      "consolidation", "rollback", "rehearse", "--receipt", "receipt.json", "--apply-result", "apply.json",
      "--rehearsal-ref", "rehearsal:rollback", "--release-id", "rel-42", "--out", "undo.json"
    ]);
    cli.run([
      "consolidation", "rollback", "apply", "--receipt", "receipt.json",
      "--rollback-bundle", "backups/before.json", "--undo-rehearsal", "undo.json",
      "--apply-result", "apply.json", "--expected-current-bundle", "backups/after.json",
      "--mode", "apply", "--approved-by", "dana", "--approval-ref", "approval:ticket-42"
    ]);
    cli.run(["list"]);
    cli.run(["consolidation", "receipt", "list"]);
    cli.run(["consolidation", "rollback", "list"]);
    console.log(cli.transcript);
    return {
      transcript: cli.transcript,
      runs: cli.runs,
      afterApply,
      store: cli.readJson<StoreFile>(),
      plan: cli.readJson("plan.json"),
      receipt: cli.readJson("receipt.json")
    };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
