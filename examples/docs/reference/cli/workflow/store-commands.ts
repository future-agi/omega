// The commands behind the reference page for `omega workflow` (the run-store commands): two runs that
// wait at an approval with a deadline are saved in a file store, the deadline passes, and the built
// `omega` CLI lists, reads, resumes and decides them in separate processes. Run ids print as labels.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/reference/cli/workflow/store-commands.ts
import { rmSync } from "node:fs";
import { join } from "node:path";
import { FileWorkflowRunStore, approvalStep, createOmega, defineWorkflow, inputStep, outputStep } from "@omega/core";
import { omega, redact, tempDir } from "../../../how-to/workflows/hw1/plumbing.ts";

/** A sign-off that expires 300 ms after it starts waiting; `onExpire` rejects it. */
export const signOff = defineWorkflow({
  name: "Release sign-off",
  steps: [
    inputStep(),
    approvalStep("sign-off", {
      expiresAfterMs: 300,
      onExpire: { value: { approved: false, reason: "No one signed off in time." } }
    }),
    outputStep("final", { inputFrom: "nodes.sign-off" })
  ]
});

/** The reader's commands; `<first>` and `<second>` stand for the two run ids. */
export const COMMANDS: readonly (readonly string[])[] = [
  ["workflow", "list", "--status", "waiting"],
  ["workflow", "list", "--status", "expired"],
  ["workflow", "get", "<first>"],
  ["workflow", "resume", "<first>"],
  ["workflow", "approve", "<second>", "--reason", "Late, but fine."]
];

const quote = (arg: string) => (/^[\w@%+=:,./<>-]+$/.test(arg) ? arg : `"${arg}"`);

/** The store header and run list print whole; a run's report keeps its `Status:` and `Output:` lines, or the error when it fails. */
function shown(command: readonly string[], printed: string, status: number | null): string {
  if (command[1] === "list") return printed;
  const report = printed
    .split("\n")
    .filter((line) => /^(Status|Output): /.test(line))
    .join("\n")
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>") // the deadline moves with the clock
    .replace(/"approvedBy":"[^"]*"/, '"approvedBy":"<you>"'); // the OS user that ran the command
  if (report.length > 0) return report;
  return status !== 0 ? printed : report;
}

export async function main(): Promise<string[]> {
  const dir = tempDir("omega-docs-reference-workflow-");
  const storePath = join(dir, ".omega/workflow-runs.json");
  try {
    const app = createOmega();
    const store = new FileWorkflowRunStore(storePath);
    const saved = [];
    for (const version of ["2.4.0", "2.5.0"]) {
      const input = { input: { version } };
      saved.push(await store.save({ workflow: signOff.workflow, input, run: await app.runWorkflow(signOff, input.input) }));
    }
    await new Promise((resolve) => setTimeout(resolve, 600)); // nobody answers
    const labels = { [saved[0]!.id]: "<first>", [saved[1]!.id]: "<second>" };
    const ids: Record<string, string> = { "<first>": saved[0]!.id, "<second>": saved[1]!.id };
    const lines: string[] = [];
    for (const command of COMMANDS) {
      const run = omega(dir, command.map((arg) => ids[arg] ?? arg));
      const printed = redact(`${run.stdout}${run.stderr}`.trimEnd(), labels);
      lines.push(`$ omega ${command.map(quote).join(" ")}`, shown(command, printed, run.status), `exit ${run.status}`, "");
    }
    lines.pop();
    return lines;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
