// The command behind "Check that it works" on "Gate a release in CI": run release-gate.sh on a
// scratch copy of the example project, then on a copy whose eval suite has a case the agent fails,
// and print what the gate prints, its exit code and the releases it recorded. The deployment is a
// stand-in health endpoint; release ids change on every run, so they are masked. From the root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startHealthEndpoint } from "../support/local-servers.ts";
import { mask, scratchProject, type CommandRun } from "../support/omega-cli.ts";

export const PROJECT = fileURLToPath(new URL("./project", import.meta.url));
export const SCRIPT = fileURLToPath(new URL("./release-gate.sh", import.meta.url));

/** The change the second run makes: a case for a new rule, which the agent does not meet yet. */
export const NEW_CASE = {
  id: "drops-the-ticket-number",
  input: "Ticket 4413: password reset emails arrive an hour late.",
  judges: [{ id: "no-ticket-number", kind: "output.regex", params: { pattern: "^(?![\\s\\S]*Ticket \\d+)" } }]
};

export interface GateRun extends CommandRun {
  readonly label: string;
  /** Each record in `.omega/releases.json`, as `<status> <environment>`. */
  readonly releases: readonly string[];
}

export async function main(): Promise<{ lines: string[]; runs: GateRun[] }> {
  const health = await startHealthEndpoint();
  const lines: string[] = [];
  const runs: GateRun[] = [];
  try {
    for (const label of ["the project as committed", "a new case the agent fails"]) {
      const project = scratchProject(PROJECT, "omega-release-gate-");
      try {
        if (label !== "the project as committed") {
          const suite = JSON.parse(readFileSync(join(project.dir, "omega.eval.json"), "utf8")) as { cases: unknown[] };
          project.write("omega.eval.json", JSON.stringify({ ...suite, cases: [...suite.cases, NEW_CASE] }, null, 2));
        }
        const run = await project.bash(SCRIPT, [], { HEALTH_URL: health.healthUrl });
        const store = join(project.dir, ".omega/releases.json");
        const records = existsSync(store)
          ? (JSON.parse(readFileSync(store, "utf8")) as { releases: { status: string; environment: string }[] }).releases
          : [];
        const releases = records.map((record) => `${record.status} ${record.environment}`);
        runs.push({ ...run, label, releases });
        lines.push(`$ bash release-gate.sh   # ${label}`, ...mask(run.stdout).trimEnd().split("\n"), `(exit ${run.exit})`);
        lines.push(`releases recorded: ${releases.length === 0 ? "none" : releases.join(", ")}`);
      } finally {
        project.remove();
      }
    }
  } finally {
    await health.close();
  }
  for (const line of lines) console.log(line);
  return { lines, runs };
}

if (process.argv[1] === import.meta.filename) await main();
