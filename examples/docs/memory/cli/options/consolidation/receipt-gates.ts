/**
 * The evidence and gate flags of `consolidation receipt create`, `rehearse` and `apply`. The store,
 * its snapshot and a plan are set up first (not shown). Prints the transcript the page shows.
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

    const create = ["consolidation", "receipt", "create", "--plan", "plan.json"];
    cli.run([...create, "--review-status", "approved", "--reviewer", "dana", "--require-eval-evidence"]);
    cli.run([...create, "--review-status", "rejected", "--reviewer", "dana"]);
    cli.run([
      ...create, "--review-status", "approved", "--reviewer", "dana", "--review-ref", "review:OPS-12",
      "--eval-ref", "eval:retrieval", "--cycle-id", "weekly-39", "--actor-id", "ops-bot",
      "--retrieval-impact", '{"recallAt10":"unchanged"}', "--no-record", "--out", "receipt.json"
    ]);
    cli.run(["consolidation", "receipt", "rehearse", "--receipt", "receipt.json"]);
    cli.run([
      "consolidation", "receipt", "rehearse", "--receipt", "receipt.json",
      "--allow-missing-rehearsal", "--no-action-rehearsal", "--out", "rehearsal.json"
    ]);
    const apply = ["consolidation", "receipt", "apply", "--receipt", "receipt.json", "--bundle", "before.json"];
    cli.run(apply);
    cli.run([...apply, "--no-rehearsal"]);
    cli.run(["put", "--content", "Retro moved to Thursday.", "--importance", "0.4", "--workspace-id", "acme"]);
    cli.run([...apply, "--rehearsal", "rehearsal.json", "--mode", "apply"]);
    cli.run([
      ...apply, "--rehearsal", "rehearsal.json", "--mode", "apply", "--allow-source-snapshot-drift",
      "--include-candidate-bundle", "--out", "apply.json"
    ]);
    cli.run(["consolidation", "receipt", "list"]);
    console.log(cli.transcript);
    return {
      transcript: cli.transcript,
      runs: cli.runs,
      receipt: cli.readJson("receipt.json"),
      applied: cli.readJson("apply.json"),
      store: cli.readJson<StoreFile>()
    };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
