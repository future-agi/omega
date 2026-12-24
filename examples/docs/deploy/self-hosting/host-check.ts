/**
 * The self-hosting page's check: an agent spec, a run queued in a SQLite run store, a worker that
 * drains it, the state that leaves behind, and `omega serve` refusing to start without a bearer token.
 * Every command runs for real in a temporary directory. From the repository root:
 *   node --import tsx examples/docs/deploy/self-hosting/host-check.ts
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpsSession } from "../memory-operations/ops-session.ts";

/** The spec the page's first step shows, as a file in the working directory. */
export const SPEC = {
  id: "nightly-digest",
  name: "Nightly digest",
  instructions: "Write tonight's digest of the day's support tickets in three bullet points.",
  model: "echo"
};

/** The page's queue-and-drain step, verbatim. */
export const QUEUE_AND_DRAIN = [
  'omega run --spec omega.agent.json --input "Digest for today" --durable --queued --run-store .omega/runs.sqlite',
  "omega worker --run-store .omega/runs.sqlite --worker-id host-1 --max-runs 1"
] as const;

export async function main() {
  const ops = new OpsSession({ ownHome: true });
  try {
    writeFileSync(join(ops.dir, "omega.agent.json"), `${JSON.stringify(SPEC, null, 2)}\n`);
    for (const command of QUEUE_AND_DRAIN) ops.sh(command);
    ops.sh("find .omega -type f");
    ops.sh("omega serve");
    console.log(ops.transcript);
    return { transcript: ops.transcript, runs: ops.runs };
  } finally {
    ops.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
