import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox } from "./index.js";
import { withSandboxCommandApprovalGate } from "./sandbox-command-approval-gate.js";
import type { SandboxRunCommand } from "./types.js";

// Known issue 68: DockerSandbox.inspectCommand must never drift from run. The Docker executable here is
// a path that is never created, and run's first step after its pre-spawn checks is the check of that executable. So a run that
// rejects with "Docker executable ... is missing or not executable" passed every pre-spawn check, and any other rejection is a
// refusal before spawn. No container, daemon or Docker CLI is involved.
describe("DockerSandbox.inspectCommand parity with run", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  interface Calls { asks: number; reports: number }

  async function make(extra: Record<string, unknown>): Promise<{ sandbox: DockerSandbox; docker: string }> {
    const root = await mkdtemp(path.join(tmpdir(), "omega-docker-parity-root-"));
    const bin = await mkdtemp(path.join(tmpdir(), "omega-docker-parity-bin-"));
    dirs.push(root, bin);
    await writeFile(path.join(root, ".env"), "SECRET=1\n");
    await writeFile(path.join(root, "keep.txt"), "keep\n");
    const docker = path.join(bin, "docker");
    return { sandbox: new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: docker, ...extra } as never), docker };
  }

  const sh = (line: string): SandboxRunCommand => ({ command: "sh", args: ["-c", line] });
  const approver = (calls: Calls, answer: boolean) => () => { calls.asks += 1; return answer; };
  const onViolation = (calls: Calls) => () => { calls.reports += 1; };

  interface Row {
    readonly name: string;
    readonly policy: (calls: Calls) => Record<string, unknown>;
    readonly command: SandboxRunCommand;
    /** The refusal both must give, else undefined when run passes every pre-spawn check. */
    readonly refusal: string | RegExp | undefined;
    readonly unresolved?: "some";
    /** What run alone does with the approver and onViolation; inspectCommand always does neither. */
    readonly run?: { readonly asks?: number; readonly reports?: number };
  }

  const rows: readonly Row[] = [
    {
      name: "allowlist miss",
      policy: () => ({ commandAllowlist: ["python3"] }),
      command: { command: "bash", args: ["-c", "true"] },
      refusal: "Sandbox command is not in commandAllowlist: bash"
    },
    {
      name: "denylist hit",
      policy: () => ({ commandDenylist: ["rm", "curl"] }),
      command: sh("echo ok && curl https://example.com"),
      refusal: "Sandbox command is denied by policy: curl"
    },
    {
      name: "forbidden token",
      policy: (calls) => ({ antiLeak: { forbiddenCommandTokens: ["ki68-probe"], onViolation: onViolation(calls) } }),
      command: { command: "echo", args: ["ki68-probe"] },
      refusal: "Sandbox anti-leak policy forbids command referencing protected token: ki68-probe",
      run: { reports: 1 }
    },
    {
      name: "forbidden path",
      policy: (calls) => ({ antiLeak: { forbiddenPaths: [".env"], onViolation: onViolation(calls) } }),
      command: { command: "bash", args: ["-c", "cat .env"] },
      refusal: /^Sandbox anti-leak policy forbids command referencing protected path: /,
      run: { reports: 1 }
    },
    {
      name: "approval denied",
      policy: (calls) => ({ commandApproval: { deny: ["rm"] }, commandApprover: approver(calls, true) }),
      command: sh("rm keep.txt"),
      refusal: /^Sandbox command-approval denied /
    },
    {
      name: "approval required, with an approver that approves",
      policy: (calls) => ({ commandApproval: { requireApprovalFor: ["touch"] }, commandApprover: approver(calls, true) }),
      command: sh("touch a.txt"),
      refusal: undefined
    },
    {
      name: "approval required, without an approver",
      policy: () => ({ commandApproval: { requireApprovalFor: ["touch"] } }),
      command: sh("touch a.txt"),
      refusal: /^Sandbox command-approval requires_approval /
    },
    {
      name: "approval required under the approveTool opt-in, with no run's gate open",
      policy: () => ({ commandApproval: { requireApprovalFor: ["touch"], ask: "approveTool" } }),
      command: sh("touch a.txt"),
      refusal: /^Sandbox command-approval requires_approval /
    },
    {
      name: "unresolved under a denylist",
      policy: () => ({ commandDenylist: ["rm"] }),
      command: sh("eval \"$X\""),
      refusal: undefined,
      unresolved: "some"
    },
    {
      name: "an unresolvable line with no denylist or protected path, which the guard never walks",
      policy: () => ({ antiLeak: { forbiddenCommandTokens: ["ki68-probe"] } }),
      command: sh("eval \"$X\""),
      refusal: undefined
    },
    {
      name: "an allowed line",
      policy: () => ({ commandDenylist: ["rm"] }),
      command: { command: "python3", args: ["-c", "print(1)"] },
      refusal: undefined
    },
    // The commandAllowlist guard (fi-sandbox allowlist r1-r4): run's pre-spawn path filters the policy's env.PATH, matches a
    // path-qualified name only by its path, then, after the denylist walk, refuses every program, construct, variable and shell
    // the line starts that the allowlist does not cover, before commandApproval and the protected-path check.
    {
      name: "allowlist: a policy env.PATH with a relative entry",
      policy: () => ({ commandAllowlist: ["sh", "tool"], env: { PATH: "bin" } }),
      command: sh("tool"),
      refusal: /^Sandbox command is not in commandAllowlist: the policy's env\.PATH names a relative or non-canonical \("bin"\) directory, which resolves program names inside the workspace$/
    },
    {
      name: "allowlist: a policy env.PATH of absolute directories, then an allowed line",
      policy: () => ({ commandAllowlist: ["sh", "ls"], env: { PATH: "/usr/local/bin:/usr/bin:/bin" } }),
      command: sh("ls"),
      refusal: undefined
    },
    {
      name: "allowlist: the policy env.PATH refusal comes before the dash-name refusal",
      policy: () => ({ commandAllowlist: ["sh"], env: { PATH: "./bin" } }),
      command: { command: "-rf", args: [] },
      refusal: /^Sandbox command is not in commandAllowlist: the policy's env\.PATH names /
    },
    {
      name: "allowlist: the policy env.PATH refusal comes before the anti-leak token check",
      policy: (calls) => ({ commandAllowlist: ["echo"], env: { PATH: "bin" }, antiLeak: { forbiddenCommandTokens: ["ki68-probe"], onViolation: onViolation(calls) } }),
      command: { command: "echo", args: ["ki68-probe"] },
      refusal: /^Sandbox command is not in commandAllowlist: the policy's env\.PATH names /,
      run: { reports: 0 }
    },
    {
      name: "allowlist: a path-qualified program is not matched by its base name",
      policy: () => ({ commandAllowlist: ["sh", "git", "ls"] }),
      command: { command: "./bin/git", args: ["status"] },
      refusal: "Sandbox command is not in commandAllowlist: ./bin/git"
    },
    {
      name: "allowlist: the path-qualified name refusal comes before the anti-leak token check",
      policy: (calls) => ({ commandAllowlist: ["git"], antiLeak: { forbiddenCommandTokens: ["ki68-probe"], onViolation: onViolation(calls) } }),
      command: { command: "./bin/git", args: ["ki68-probe"] },
      refusal: "Sandbox command is not in commandAllowlist: ./bin/git",
      run: { reports: 0 }
    },
    {
      name: "allowlist: the anti-leak token check comes before the line's programs",
      policy: (calls) => ({ commandAllowlist: ["sh"], antiLeak: { forbiddenCommandTokens: ["ki68-probe"], onViolation: onViolation(calls) } }),
      command: sh("curl ki68-probe"),
      refusal: "Sandbox anti-leak policy forbids command referencing protected token: ki68-probe",
      run: { reports: 1 }
    },
    {
      name: "allowlist: a program the line starts that the allowlist does not name",
      policy: () => ({ commandAllowlist: ["sh", "echo"] }),
      command: sh("echo hi; unlisted-program"),
      refusal: "Sandbox command is not in commandAllowlist: unlisted-program"
    },
    {
      name: "allowlist: the denylist refusal comes before the allowlist's",
      policy: () => ({ commandAllowlist: ["sh"], commandDenylist: ["curl"] }),
      command: sh("curl x"),
      refusal: "Sandbox command is denied by policy: curl"
    },
    {
      name: "allowlist: a line it cannot check program by program, with nothing reported unresolved",
      policy: () => ({ commandAllowlist: ["sh"] }),
      command: sh("eval \"$X\""),
      refusal: /^Sandbox command is not in commandAllowlist: /
    },
    {
      name: "allowlist: a line that sets a variable that runs code",
      policy: () => ({ commandAllowlist: ["sh", "ls"] }),
      command: sh("LD_PRELOAD=./x ls"),
      refusal: /^Sandbox command is not in commandAllowlist: /
    },
    {
      name: "allowlist: an arithmetic test that evaluates its operands",
      policy: () => ({ commandAllowlist: ["sh", "ls"] }),
      command: sh("(( IDX + 1 ))"),
      refusal: /^Sandbox command is not in commandAllowlist: /
    },
    {
      name: "allowlist: a call env value holding a command substitution",
      policy: () => ({ commandAllowlist: ["bash", "ls"] }),
      command: { command: "bash", args: ["-c", "ls"], env: { X: "$(id)" } },
      refusal: /^Sandbox command is not in commandAllowlist: X: an environment value holds a command substitution/
    },
    {
      name: "allowlist: a call env variable that makes git run another program",
      policy: () => ({ commandAllowlist: ["git"] }),
      command: { command: "git", args: ["status"], env: { GIT_PAGER: "x" } },
      refusal: /^Sandbox command is not in commandAllowlist: /
    },
    {
      name: "allowlist: a policy env variable that runs code in the programs it starts",
      policy: () => ({ commandAllowlist: ["git"], env: { LD_PRELOAD: "/opt/x.so" } }),
      command: { command: "git", args: ["status"] },
      refusal: /^Sandbox command is not in commandAllowlist: /
    },
    {
      name: "allowlist: the call's environment sets PATH",
      policy: () => ({ commandAllowlist: ["sh", "ls"] }),
      command: { command: "sh", args: ["-c", "ls"], env: { PATH: "/opt/bin" } },
      refusal: /^Sandbox command is not in commandAllowlist: /
    },
    {
      name: "allowlist: the call's environment overrides HOME",
      policy: () => ({ commandAllowlist: ["bash", "ls"] }),
      command: { command: "bash", args: ["-c", "ls"], env: { HOME: "/tmp/x" } },
      refusal: /^Sandbox command is not in commandAllowlist: /
    },
    {
      name: "allowlist: a login shell",
      policy: () => ({ commandAllowlist: ["bash", "ls"] }),
      command: { command: "bash", args: ["-lc", "ls"] },
      refusal: /^Sandbox command is not in commandAllowlist: /
    },
    {
      name: "allowlist: a builtin that is a program needs its own entry",
      policy: () => ({ commandAllowlist: ["sh", "ls"] }),
      command: sh("export A=1"),
      refusal: /^Sandbox command is not in commandAllowlist: /
    },
    {
      name: "allowlist: a launcher that runs the program its arguments name",
      policy: () => ({ commandAllowlist: ["sh", "busybox", "ls"] }),
      command: sh("busybox ls"),
      refusal: /^Sandbox command is not in commandAllowlist: /
    },
    {
      name: "allowlist: the allowlist refusal comes before commandApproval, and the approver is never asked",
      policy: (calls) => ({ commandAllowlist: ["sh", "ls"], commandApproval: { requireApprovalFor: ["curl"] }, commandApprover: approver(calls, true) }),
      command: sh("curl x"),
      refusal: "Sandbox command is not in commandAllowlist: curl",
      run: { asks: 0 }
    },
    {
      name: "allowlist: the allowlist refusal comes before the protected-path check, and nothing is reported",
      policy: (calls) => ({ commandAllowlist: ["sh", "cat"], antiLeak: { forbiddenPaths: [".env"], onViolation: onViolation(calls) } }),
      command: sh("curl x; cat .env"),
      refusal: "Sandbox command is not in commandAllowlist: curl",
      run: { reports: 0 }
    }
  ];

  for (const row of rows) it(`${row.name}: inspectCommand refuses iff run refuses before spawn, with the same message`, async () => {
    const calls: Calls = { asks: 0, reports: 0 };
    const { sandbox, docker } = await make(row.policy(calls));

    const inspection = await sandbox.inspectCommand(row.command);
    expect(calls, "inspectCommand asks no approver and reports no violation").toEqual({ asks: 0, reports: 0 });
    if (row.refusal === undefined) expect(inspection.refusal).toBeUndefined();
    else expect(inspection.refusal).toMatch(row.refusal);
    if (row.unresolved === "some") expect(inspection.unresolved.length).toBeGreaterThan(0);
    else expect(inspection.unresolved).toEqual([]);

    const outcome = await sandbox.run(row.command).then(() => undefined, (error: unknown) => error);
    expect(outcome, "the Docker executable never exists, so run always rejects").toBeInstanceOf(Error);
    const message = (outcome as Error).message;
    const passedPreSpawnChecks = message.includes(`Docker executable ${docker} is missing or not executable`);
    expect(inspection.refusal !== undefined, message).toBe(!passedPreSpawnChecks);
    if (inspection.refusal !== undefined) expect(message).toBe(inspection.refusal);
    if (row.run?.reports !== undefined) expect(calls.reports).toBe(row.run.reports);
    if (row.run?.asks !== undefined) expect(calls.asks).toBe(row.run.asks);
  });

  it("asks the approver in run only: inspectCommand reports a line it would decide as runnable", async () => {
    const calls: Calls = { asks: 0, reports: 0 };
    const { sandbox, docker } = await make({ commandApproval: { requireApprovalFor: ["touch"] }, commandApprover: approver(calls, true) });
    expect(await sandbox.inspectCommand(sh("touch a.txt"))).toEqual({ unresolved: [] });
    expect(calls.asks).toBe(0);
    await expect(sandbox.run(sh("touch a.txt"))).rejects.toThrow(`Docker executable ${docker} is missing or not executable`);
    expect(calls.asks).toBeGreaterThan(0);
  });

  // The agreed exception to the parity above: inspectCommand never asks, so it cannot know the approver will say no.
  it("reports runnable for a line whose approver then refuses it in run", async () => {
    const calls: Calls = { asks: 0, reports: 0 };
    const { sandbox, docker } = await make({ commandApproval: { requireApprovalFor: ["touch"] }, commandApprover: approver(calls, false) });
    expect(await sandbox.inspectCommand(sh("touch a.txt"))).toEqual({ unresolved: [] });
    expect(calls.asks).toBe(0);
    const outcome = await sandbox.run(sh("touch a.txt")).then(() => undefined, (error: unknown) => error);
    expect((outcome as Error).message).toMatch(/^Sandbox command-approval requires_approval, not approved /);
    expect((outcome as Error).message).not.toContain(docker);
    expect(calls.asks).toBe(1);
  });

  // Under the approveTool opt-in with the run's gate open, run asks the gate before the container; inspectCommand says so in
  // requiresApproval, as LocalSandbox does, and never asks it.
  it("reports requiresApproval for a line run would put to the run's open approval gate, and never asks the gate", async () => {
    const { sandbox, docker } = await make({ commandApproval: { requireApprovalFor: ["touch"], ask: "approveTool" } });
    let asked = 0;
    await withSandboxCommandApprovalGate(async () => { asked += 1; return { approved: true }; }, async () => {
      const inspection = await sandbox.inspectCommand(sh("touch a.txt"));
      expect(inspection.refusal).toBeUndefined();
      expect(inspection.unresolved).toEqual([]);
      expect(inspection.requiresApproval).toMatch(/^The run's approval gate asks about this command first \(risk [a-z]+\): /);
      expect(asked).toBe(0);
      await expect(sandbox.run(sh("touch a.txt"))).rejects.toThrow(`Docker executable ${docker} is missing or not executable`);
      expect(asked).toBe(1);
    });
  });
});
