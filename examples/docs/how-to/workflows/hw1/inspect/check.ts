// The check on "Inspect a workflow run". In a new directory, the CLI runs the release-notes workflow
// twice with its keyless echo provider and approves the first run, so the store holds one finished
// run with a continuation and one waiting run. Then it prints what `list`, `get` and `evidence` show,
// and what history.ts reads from code, with ids replaced and long lines cut. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { omega, redact, tempDir } from "../plumbing.ts";
import { history } from "./history.ts";

const HERE = fileURLToPath(new URL("./", import.meta.url));
const WIDTH = 110;

/** Two runs of the release-notes workflow, the first one approved. */
export function makeRuns(dir: string) {
  for (const file of ["release.workflow.json", "writer.agent.json"]) copyFileSync(join(HERE, file), join(dir, file));
  const start = (changes: string) => {
    const run = omega(dir, ["workflow", "run", "release.workflow.json", "--spec", "writer.agent.json", "--input", changes]);
    const id = /^Run: (workflow_run_\S+)$/m.exec(run.stdout)?.[1];
    if (run.status !== 0 || id === undefined) throw new Error(`workflow run failed:\n${run.stdout}${run.stderr}`);
    return id;
  };
  const approved = start("Faster cold start");
  const waiting = start("New CSV export");
  const decision = omega(dir, ["workflow", "approve", approved, "--reason", "Ship it."]);
  if (decision.status !== 0) throw new Error(`approve failed:\n${decision.stdout}${decision.stderr}`);
  return { approved, waiting };
}

/** The inspection commands on the page; `<approved>` stands for the approved run's id. */
export const COMMANDS: readonly (readonly string[])[] = [
  ["workflow", "list"],
  ["workflow", "get", "<approved>"],
  ["workflow", "evidence", "<approved>"]
];

const cut = (line: string) => (line.length > WIDTH ? `${line.slice(0, WIDTH - 3)}...` : line);

export async function main(): Promise<string[]> {
  const dir = tempDir("omega-howto-inspect-");
  try {
    const { approved, waiting } = makeRuns(dir);
    const labels = { [approved]: "<approved>", [waiting]: "<waiting>" };
    const lines: string[] = [];
    for (const command of COMMANDS) {
      const run = omega(dir, command.map((arg) => (arg === "<approved>" ? approved : arg)));
      lines.push(`$ omega ${command.join(" ")}`, ...redact(`${run.stdout}${run.stderr}`.trimEnd(), labels).split("\n"), "");
    }
    const read = await history(approved, join(dir, ".omega/workflow-runs.json"));
    lines.push(
      "history.ts:",
      `steps: ${read.steps.join(" | ")}`,
      `lineage: ${read.lineage.status}, ${String(read.lineage.continuationCount)} continuation`,
      ...read.continuations.map((line) => `continuation: ${line}`),
      `run ids: ${read.runIds.join(", ")}`
    );
    return lines.map((line) => cut(redact(line, labels)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
