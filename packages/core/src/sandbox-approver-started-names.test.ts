/** Whoever answers for a sandbox's commands is asked about a line that, by a variable, starts something else. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  judgeByRulesAlone,
  judgesByRulesAlone,
  rateAskedCommand,
  ratesCommand,
} from "./confined-line.js";
import { LocalSandbox, type LocalSandboxPolicy } from "./sandbox.js";
import { withSandboxCommandApprovalGate } from "./sandbox-command-approval-gate.js";
import { classifyHardenedCommandRisk } from "./sandbox-command-risk.js";
import type { SandboxRunCommand } from "./types.js";

const LINES = [
  "PATH=./bin:$PATH git status",
  "export PATH=./bin:$PATH && git status",
  "p=./bin; PATH=$p:$PATH git status",
];
const line = (command: string): SandboxRunCommand => ({ command: "bash", args: ["-c", command] });

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-approver-names-"));
  mkdirSync(path.join(root, "bin"));
  writeFileSync(path.join(root, "bin", "git"), "#!/bin/sh\n: > started\n", { mode: 0o755 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const local = (extra: Partial<LocalSandboxPolicy>): LocalSandbox =>
  new LocalSandbox({ mode: "local", root, confineShell: "off", commandApproval: {}, ...extra });
const hasStarted = () => existsSync(path.join(root, "started"));
/** An approver that keeps what it was asked. */
function approver(answer: boolean) {
  const asked: { command: string; riskLevel: string }[] = [];
  const commandApprover: LocalSandboxPolicy["commandApprover"] = ({ riskLevel }, { command }) => {
    asked.push({ command, riskLevel });
    return answer;
  };
  return { asked, commandApprover };
}

describe.skipIf(process.platform === "win32")("a sandbox with a commandApprover", () => {
  it.each(LINES)("asks it once, and a yes runs the line (%#)", async (command) => {
    const { asked, commandApprover } = approver(true);
    await local({ commandApprover }).run(line(command));
    expect(asked).toEqual([{ command: `bash -c '${command}'`, riskLevel: "high" }]);
    expect(hasStarted()).toBe(true);
  });

  it.each(LINES)("runs nothing after a no (%#)", async (command) => {
    const { asked, commandApprover } = approver(false);
    await expect(local({ commandApprover }).run(line(command))).rejects.toThrow(
      /^Sandbox command-approval requires_approval, not approved \(risk high\): /,
    );
    expect(asked).toHaveLength(1);
    expect(hasStarted()).toBe(false);
  });

  it("does not ask with the limit `high`, or where the policy says that nobody answers", async () => {
    for (const extra of [
      { commandApproval: { autoApproveMaxRisk: "high" } },
      { unattended: true },
    ] satisfies Partial<LocalSandboxPolicy>[]) {
      const { asked, commandApprover } = approver(false);
      await local({ ...extra, commandApprover }).run(line(LINES[0]!));
      expect(asked).toEqual([]);
      expect(hasStarted()).toBe(true);
      rmSync(path.join(root, "started"));
    }
  });

  it("does not ask about a line that starts what it says, or that omega chat would not ask about", async () => {
    const tools = path.join(root, "node_modules", ".bin");
    mkdirSync(tools, { recursive: true });
    writeFileSync(path.join(tools, "eslint"), "#!/bin/sh\n", { mode: 0o755 });
    const { asked, commandApprover } = approver(false);
    const sandbox = local({ commandApprover });
    for (const command of [
      "./bin/git status",
      "PATH=$PATH:/usr/sbin ls",
      "HOME=. ls",
      "PATH=node_modules/.bin:$PATH eslint .",
      "PATH=/usr/local/bin:$PATH node --version",
    ])
      await sandbox.run(line(command));
    expect(asked).toEqual([]);
  });

  it("asks about a script it gets on stdin", async () => {
    const { asked, commandApprover } = approver(false);
    const run = local({ commandApprover }).run({ command: "bash", args: ["-s"], stdin: LINES[0]! });
    await expect(run).rejects.toThrow("not approved");
    expect(asked).toHaveLength(1);
    expect(hasStarted()).toBe(false);
  });

  it("keeps to the rules of the policy, whatever it is asked about", async () => {
    const { asked, commandApprover } = approver(true);
    const rules = { deny: ["git push"], requireApprovalFor: ["touch"] };
    const sandbox = local({ commandApproval: rules, commandApprover });
    await expect(sandbox.run(line(`${LINES[0]}; git push`))).rejects.toThrow(/^[^—]* denied /);
    await expect(sandbox.run(line(`${LINES[0]}; bash -c 'git push'`))).rejects.toThrow(" denied ");
    expect(asked).toEqual([]);
    expect(hasStarted()).toBe(false);
    await sandbox.run(line(`${LINES[0]}; bash -c 'touch b'`));
    expect(asked).toHaveLength(1);
    await sandbox.run(line("PATH=node_modules/.bin:$PATH node --version"));
    expect(asked).toHaveLength(1);
  });

  it("rates the next line as always after a grade that throws", () => {
    const risk = () => classifyHardenedCommandRisk({ command: LINES[0]! }).level;
    for (const inside of [rateAskedCommand, judgeByRulesAlone]) {
      expect(() =>
        rateAskedCommand(() =>
          inside(() => {
            throw new Error("x");
          }),
        ),
      ).toThrow("x");
      expect([risk(), ratesCommand(), judgesByRulesAlone()]).toEqual(["low", false, false]);
    }
    const both = judgeByRulesAlone(() => rateAskedCommand(() => [risk(), judgesByRulesAlone()]));
    expect(both).toEqual(["high", true]);
  });

  it("reports the line as runnable on inspection, without asking", async () => {
    const { asked, commandApprover } = approver(false);
    expect(await local({ commandApprover }).inspectCommand(line(LINES[0]!))).not.toHaveProperty(
      "refusal",
    );
    expect(asked).toEqual([]);
  });

  it("does not ask where a kernel sandbox holds the line", async (context) => {
    const { asked, commandApprover } = approver(false);
    const sandbox = local({ commandApprover, confineShell: "auto" });
    const { shell } = sandbox.describeConfinement();
    if (shell.writeConfinement !== "enforced" || shell.mountNamespace?.enforced === false)
      return context.skip();
    await sandbox.run(line(LINES[0]!));
    expect(asked).toEqual([]);
    expect(hasStarted()).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("a sandbox without a commandApprover", () => {
  const ask = { ask: "approveTool" } as const;

  it("runs the line where nobody can be asked", async () => {
    for (const commandApproval of [{}, ask]) {
      await local({ commandApproval }).run(line(LINES[0]!));
      expect(hasStarted()).toBe(true);
      rmSync(path.join(root, "started"));
    }
  });

  it.each([true, false])("puts it to the run's approval gate, which says %s", async (approved) => {
    const asked: unknown[] = [];
    const run = withSandboxCommandApprovalGate(
      async ({ arguments: { command } }) => {
        asked.push(command);
        return { approved };
      },
      () => local({ commandApproval: ask }).run(line(LINES[0]!)),
    );
    if (approved) await run;
    else await expect(run).rejects.toThrow("requires_approval, not approved");
    expect(asked).toEqual([`bash -c '${LINES[0]}'`]);
    expect(hasStarted()).toBe(approved);
  });

  it("says on inspection that the gate is asked first, and asks nothing", async () => {
    const asked: unknown[] = [];
    const inspected = await withSandboxCommandApprovalGate(
      async (request) => {
        asked.push(request);
        return { approved: false };
      },
      () => local({ commandApproval: ask }).inspectCommand(line(LINES[0]!)),
    );
    expect(inspected.requiresApproval).toMatch(/^The run's approval gate asks .*\(risk high\)/);
    expect(inspected.refusal).toBeUndefined();
    expect(asked).toEqual([]);
  });
});
