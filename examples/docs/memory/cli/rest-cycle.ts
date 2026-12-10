/**
 * One rest-cycle tick from the command line: measure consolidation pressure, then ask the scheduler
 * whether a cycle is due, then apply the plan once a named reviewer approves it. The store holds three
 * working notes (written first, not shown).
 * Prints the transcript the page shows.
 */
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    for (const note of ["Release branch cut.", "QA sign-off pending.", "Changelog drafted."]) {
      cli.run(["put", "--content", note, "--importance", "0.3", "--workspace-id", "acme", "--kind", "working"], { hidden: true });
    }
    cli.run(["consolidation", "pressure", "--schedule-id", "nightly", "--out", "idle.json"]);
    cli.run(["rest-cycle", "--pressure", "idle.json"]);
    cli.run([
      "consolidation", "pressure", "--schedule-id", "nightly",
      "--max-working-memory-age-ms", "0", "--out", "pressure.json"
    ]);
    cli.run(["rest-cycle", "--pressure", "pressure.json"]);
    cli.run(["rest-cycle", "--pressure", "pressure.json", "--apply"]);
    cli.run(["rest-cycle", "--pressure", "pressure.json", "--apply", "--approved-by", "ops-lead"]);
    cli.run(["rest-cycle"]);
    console.log(cli.transcript);
    return {
      transcript: cli.transcript,
      runs: cli.runs,
      store: cli.readJson<StoreFile>(),
      pressure: cli.readJson("pressure.json")
    };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
