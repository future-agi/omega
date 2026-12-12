// The `omega memory` transcripts of the Memory troubleshooting page. Each case runs the built CLI in
// a fresh temporary directory with no credentials; setup commands run hidden, and the transcript shows
// the command that fails and what it printed. Memory ids and times are replaced by placeholders.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { OpsSession } from "../../../../deploy/memory-operations/ops-session.ts";

const PUT = 'omega memory put --content "Deploys run on Fridays"';
const STORED = `${PUT} --importance 0.6 --workspace-id acme`;

/** Each case: the commands to run, and whether each is shown in the transcript. */
export const CASES: Readonly<Record<string, readonly (readonly [command: string, shown: boolean])[]>> = {
  importance: [[`${PUT} --workspace-id acme`, true]],
  "tenant-id": [[`${PUT} --importance 0.6 --scope workspace`, true]],
  "scope-needs-id": [[STORED, false], ['omega memory search --query "deploys" --scope workspace', true]],
  "no-tenant": [[STORED, false], ['omega memory search --query "deploys"', true]],
  "global-only": [[STORED, false], ['omega memory search --query "deploys" --scope global', true]],
  // An empty store file reads as a new, empty store: exit 0, nothing listed.
  "empty-store": [[STORED, false], [": > .omega/memory.json", false], ["omega memory list", true]],
  // A non-empty file that is not a sealed envelope (here, cut-off JSON) fails closed with `sealed_damaged`.
  "damaged-store": [[STORED, false], ["printf '{\"version\":2,\"records\":[' > .omega/memory.json", false], ["omega memory list", true]],
  // The fixes, run by the test: each exits 0.
  "fix-put": [[STORED, true]],
  "fix-search": [[STORED, false], ['omega memory search --query "deploys" --workspace-id acme', true]],
  "fix-restore": [
    [STORED, false],
    ["omega memory snapshot export --out backups/before.json", true],
    ["printf '{\"version\":2,\"records\":[' > .omega/memory.json", false],
    ["mv .omega/memory.json .omega/memory.json.damaged", true],
    ["omega memory snapshot restore --bundle backups/before.json", true],
    ["omega memory list", true]
  ]
};

export function main(name = "importance"): { transcript: string; statuses: number[] } {
  const steps = CASES[name];
  if (steps === undefined) throw new Error(`Unknown case ${name}; known: ${Object.keys(CASES).join(", ")}`);
  const session = new OpsSession();
  try {
    for (const [command, shown] of steps) session.sh(command, { hidden: !shown });
    return { transcript: session.transcript, statuses: session.runs.map((run) => run.status) };
  } finally {
    session.dispose();
  }
}

if (process.argv[1] === import.meta.filename) console.log(main(process.argv[2]).transcript);
