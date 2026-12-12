/**
 * Consolidation plan and cycle flags. The store is set up first (not shown): a working note, an
 * important episode, and a procedure stored twice. Prints the transcript the page shows.
 */
import { MemoryCliSession } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const setup = { hidden: true } as const;
    const acme = ["--workspace-id", "acme"];
    const deploy = "Deploys need the staging smoke test first.";
    cli.run(["put", "--content", "Standup moved to 10:00.", "--importance", "0.4", ...acme, "--kind", "working"], setup);
    cli.run(["put", "--content", "The March outage came from an expired certificate.", "--importance", "0.9", ...acme,
      "--kind", "episodic"], setup);
    cli.run(["put", "--content", deploy, "--importance", "0.8", ...acme, "--kind", "procedural"], setup);
    cli.run(["put", "--content", deploy, "--importance", "0.8", ...acme, "--kind", "procedural", "--allow-duplicate"], setup);

    const fresh = ["--max-working-memory-age-ms", "0", "--max-episodic-age-ms", "0"];
    cli.run(["consolidation", "plan"]);
    cli.run(["consolidation", "plan", ...fresh]);
    cli.run(["consolidation", "plan", ...fresh, "--replay-importance-threshold", "0.95"]);
    cli.run(["consolidation", "plan", ...fresh, "--no-prune-duplicates"]);
    cli.run(["consolidation", "plan", "--now", "2030-01-01T00:00:00.000Z"]);
    cli.run([
      "consolidation", "plan", "--reviewer-id", "dana", "--reason", "Weekly tidy-up",
      "--metadata", '{"ticket":"OPS-12"}', "--out", "plan.json"
    ]);
    cli.run(["consolidation", "cycle", "--schedule-id", "nightly"]);
    cli.run(["consolidation", "cycle", "--schedule-id", "nightly"]);
    cli.run([
      "consolidation", "cycle", "--schedule-id", "nightly", "--force", "--dry-run",
      "--out", "cycle.json", "--plan-out", "cycle-plan.json", "--receipt-out", "cycle-receipt.json"
    ]);
    cli.run(["consolidation", "cycle", "--schedule-id", "weekly", "--last-run-at", "2020-01-01T00:00:00.000Z", "--no-record"]);
    cli.run(["consolidation", "receipt", "list"]);
    console.log(cli.transcript);
    return {
      transcript: cli.transcript,
      runs: cli.runs,
      plan: cli.readJson("plan.json"),
      cycle: cli.readJson("cycle.json"),
      cyclePlan: cli.readJson("cycle-plan.json"),
      cycleReceipt: cli.readJson("cycle-receipt.json")
    };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
