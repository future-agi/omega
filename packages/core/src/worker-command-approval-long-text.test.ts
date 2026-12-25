/**
 * A command that writes a long text in quotes is rated as one with a short text is. A judgement reads each text once, however
 * often its rules, its rating and the programs of the line ask for it; the tests bound what it reads, not how long it takes.
 */
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { rateAskedLine } from "./confined-line.js";
import { gradeSandboxCommandApproval } from "./sandbox-command-risk.js";
import { DockerSandbox } from "./sandbox.js";
import {
  classifyOmegaCommandRisk,
  formatOmegaShellArgv,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";
import { ShellReadBudget, withinShellReadBudget } from "./worker-command-segments.js";

/** Lines of each kind of text; none holds a single quote, and no two are the same. */
const LINES: Record<string, (index: number) => string> = {
  "plain text": (i) => `line ${i} of a plain text\n`,
  JavaScript: (i) => `const a${i} = { b: "c${i}", d: [1, ${i}] }; // e\n`,
  JSON: (i) => `  { "name": "a-${i}", "size": ${i}, "tags": ["x", "y"], "on": true },\n`,
  Python: (i) => `def run${i}(a, b=None):  # note\n    return {"a": a, "b": [b, ${i}]}\n`,
  "a shell script": (i) => `if [ -n "$A${i}" ]; then echo "$(date) $A${i}" | tee -a log; fi\n`,
  Markdown: (i) =>
    `- a **word** ${i} with [a link](https://h.invalid/x?a=${i}&b=2) and \`code\`.\n`,
};
const LONG = 120_000; // Linux takes at most 131,072 bytes in one argument of a program

function text(kind: string, length: number): string {
  const lines: string[] = [];
  for (let index = 0, written = 0; written < length; index += 1) {
    lines.push(LINES[kind]!(index));
    written += lines.at(-1)!.length;
  }
  return lines.join("");
}

const policy: OmegaWorkerCommandApprovalPolicy = {
  autoApproveMaxRisk: "moderate",
  requireApprovalFor: ["git push", "rm -rf", "sudo"],
};
const docker = new DockerSandbox({
  mode: "docker",
  image: "unused:test",
  root: tmpdir(),
  dockerExecutable: path.join(tmpdir(), "never-created-docker"),
  commandApproval: policy,
} as never);
const inspected = (line: string) => docker.inspectCommand({ command: "bash", args: ["-c", line] });

describe.each(Object.keys(LINES))("a long text in quotes: %s", (kind) => {
  it("is read a few times and allowed", async () => {
    const line = `printf '%s' '${text(kind, LONG)}' > out.txt`;
    const command = formatOmegaShellArgv(["bash", "-c", line]);
    const budget = new ShellReadBudget(command.length);
    const { decision, riskFactors } = withinShellReadBudget(budget, () =>
      gradeSandboxCommandApproval({ command, policy }),
    );
    expect({ decision, riskFactors }).toEqual({ decision: "allowed", riskFactors: [] });
    expect(budget.spent / command.length).toBeLessThan(35);
    expect(await inspected(line)).toEqual({ unresolved: [] });
  }, 60_000);
  it("hides no command before, behind or beside it", async () => {
    for (const length of [100, LONG]) {
      const long = text(kind, length);
      for (const line of [
        `git push; printf '%s' '${long}' > out.txt`,
        `printf '%s' '${long}' > out.txt; git push`,
        `printf '%s' '${long}' > out.txt\ngit push`,
        `printf '%s' '${long}'"$(git push)" > out.txt`,
        `cat > out.txt <<'EOF'\n${long}\nEOF\ngit push`,
      ])
        expect((await inspected(line)).refusal, `${length} ${line.slice(0, 40)}`).toContain(
          'matched require-approval rule "git push"',
        );
    }
  }, 60_000);
});

it("rates a line again where it counts whether somebody can be asked", () => {
  const line = "export PATH=./bin:$PATH; git status";
  const both = () => [
    classifyOmegaCommandRisk(line),
    rateAskedLine(() => classifyOmegaCommandRisk(line)),
  ];
  const [alone, asked] = both();
  expect(asked).not.toEqual(alone);
  expect(withinShellReadBudget(new ShellReadBudget(1_000), both)).toEqual([alone, asked]);
  expect(withinShellReadBudget(new ShellReadBudget(1_000), () => both().reverse())).toEqual([
    asked,
    alone,
  ]);
});
