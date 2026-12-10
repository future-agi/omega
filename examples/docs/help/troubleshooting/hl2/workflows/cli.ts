// The `omega workflow` transcripts of the Workflows and durable runs troubleshooting page. Each case
// runs the built CLI in a fresh temporary directory with the keyless echo model; setup commands run
// hidden. Run, trace and checkpoint ids are replaced by placeholders. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve("packages/cli/dist/index.js");
const HERE = "examples/docs/help/troubleshooting/hl2/workflows";
const RUN = 'run release.workflow.json --input "Faster cold start" --run-store runs.json';

/** Each case: `omega workflow` argument lines, and whether each is shown. `<runId>` is the run's id. */
export const CASES: Readonly<Record<string, readonly (readonly [args: string, shown: boolean])[]>> = {
  "run-not-found": [["resume workflow_run_missing --run-store runs.json", true]],
  "unknown-agent": [[RUN, true]],
  "approval-not-found": [
    [`${RUN} --spec drafter.agent.json`, false],
    ["approve <runId> --approval sign-off --run-store runs.json", true],
    ["approve <runId> --approval release-manager", true]
  ],
  invalid: [["validate bad.workflow.json", true]],
  // The fixes: each exits 0.
  "fix-agent": [[`${RUN} --spec drafter.agent.json`, true]],
  "fix-approval": [
    [`${RUN} --spec drafter.agent.json`, false],
    ["approvals --run-store runs.json", true],
    ["approve <runId> --approval release-manager --run-store runs.json", true]
  ],
  "fix-list": [
    [`${RUN} --spec drafter.agent.json`, false],
    ["list --run-store runs.json", true]
  ]
};

const IDS = /\b(workflow_run|workflow_checkpoint|trace|run|session)_[0-9a-f-]{36}\b/g;

/** A copy of the release workflow with a cycle and an edge to a step that does not exist. */
function badWorkflow(dir: string): void {
  const graph = JSON.parse(readFileSync(join(dir, "release.workflow.json"), "utf8")) as { edges: object[] };
  graph.edges.push({ id: "final-draft", source: "final", target: "draft" });
  graph.edges.push({ id: "draft-review", source: "draft", target: "review" }); // no such step
  writeFileSync(join(dir, "bad.workflow.json"), JSON.stringify(graph, null, 2));
}

export function main(name = "run-not-found"): { transcript: string; statuses: number[] } {
  const steps = CASES[name];
  if (steps === undefined) throw new Error(`Unknown case ${name}; known: ${Object.keys(CASES).join(", ")}`);
  const dir = mkdtempSync(join(tmpdir(), "omega-hl2-workflow-"));
  const lines: string[] = [];
  const statuses: number[] = [];
  let runId = "";
  try {
    for (const file of ["release.workflow.json", "drafter.agent.json"]) copyFileSync(join(HERE, file), join(dir, file));
    badWorkflow(dir);
    for (const [line, shown] of steps) {
      const args = line.match(/"[^"]*"|\S+/g)!.map((arg) => (arg === "<runId>" ? runId : arg.replace(/^"|"$/g, "")));
      const run = spawnSync(process.execPath, [CLI, "workflow", ...args], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1", NO_COLOR: "1" }
      });
      runId ||= /^Run: (workflow_run_\S+)$/m.exec(run.stdout)?.[1] ?? "";
      statuses.push(run.status ?? 1);
      if (!shown) continue;
      const printed = `${run.stdout}${run.stderr}`.trimEnd()
        .replace(IDS, (_, kind: string) => `<${kind}>`)
        .replace(/^Output: .*$/m, (out) => (out.length > 120 ? `${out.slice(0, 117)}...` : out));
      if (lines.length > 0) lines.push("");
      lines.push(`$ omega workflow ${line}`, printed);
      if (run.status !== 0) lines.push(`(exit status ${run.status})`);
    }
    return { transcript: lines.join("\n"), statuses };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(main(process.argv[2]).transcript);
