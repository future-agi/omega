/**
 * How much a snapshot replay hands the agent: `--top-k` caps the recalled records and
 * `--context-budget` caps the estimated tokens. The bundle holds three deploy notes (set up first,
 * not shown). Prints the transcript the page shows.
 */
import { MemoryCliSession } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const setup = { hidden: true } as const;
    for (const note of ["Deploys need the staging smoke test first.", "Staging deploys run at 09:00.", "Smoke tests live in ops/smoke."]) {
      cli.run(["put", "--content", note, "--importance", "0.7", "--workspace-id", "acme"], setup);
    }
    cli.run(["snapshot", "export", "--out", "deploys.json"], setup);

    const replay = ["snapshot", "replay", "--bundle", "deploys.json", "--query", "staging smoke deploys", "--workspace-id", "acme"];
    cli.run(replay);
    cli.run([...replay, "--top-k", "1"]);
    cli.run([...replay, "--context-budget", "12"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
