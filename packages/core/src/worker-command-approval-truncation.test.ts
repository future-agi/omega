/**
 * PPOLL-SANDBOX-b, lead ruling 226: an approval that holds only the first 4,000 bytes of a command says so in its
 * payload, with the command's whole length (`commandBytes`) and a reference to its full text (`commandSha256`); the
 * sandbox hands its `commandApprover` the whole line beside the approval; and `omegaWorkerCommandApprovalTruncation`
 * gives every surface the same notice (`<n> more bytes not shown (the command is <total> bytes)`) and approve label
 * (`approve (runs the full <total>-byte command)`). A short command carries none of it (the control).
 *
 * The approver's `context.command` is the whole line on every path, the program-level ones included: when a rule meets
 * one program the line starts (`sh -c '...; /bin/echo $D'` meets `/bin/echo danger`), the approval grades that program,
 * and the approver gets the program as `context.program` and the whole line that runs as `context.command`, in
 * LocalSandbox and DockerSandbox (the verify's HIGH-1: at 4ab4092b9 `context.command` was only the program's 16 bytes
 * while a 5,000-byte line ran).
 */
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";
import { createOmegaWorkerCommandApproval, formatOmegaShellArgv, type OmegaWorkerCommandApproval } from "./worker-command-approval.js";

/** A `/bin/echo` line of exactly `bytes` UTF-8 bytes. */
function echoLine(bytes: number, fill = "a"): string {
  const head = "/bin/echo ";
  return head + fill.repeat(bytes - head.length);
}
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const own = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined);

let root: string;
beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "ruling-226-")));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("lead ruling 226: a truncated worker-command approval carries the whole command's length and a full-text reference", () => {
  it("a 4,100-byte command: commandBytes 4,100, the full text's SHA-256, and the notice and approve label every surface shows", async () => {
    const command = echoLine(4_100);
    const approval = createOmegaWorkerCommandApproval({ command, policy: { requireApprovalFor: ["*"] } });
    expect(approval.commandTruncated).toBe(true);
    expect(Buffer.byteLength(approval.command, "utf8")).toBe(4_000);
    expect(own(approval, "commandBytes")).toBe(4_100);
    expect(own(approval, "commandSha256")).toBe(sha256(command));
    const { omegaWorkerCommandApprovalTruncation } = await import("./worker-command-approval.js");
    expect(omegaWorkerCommandApprovalTruncation(approval)).toEqual({
      shownBytes: 4_000,
      totalBytes: 4_100,
      hiddenBytes: 100,
      notice: "100 more bytes not shown (the command is 4,100 bytes)",
      approveLabel: "approve (runs the full 4,100-byte command)"
    });
  });

  it("two commands that share their first 4,000 bytes get different ids (the record covers the whole command's digest)", () => {
    const first = createOmegaWorkerCommandApproval({ command: `${echoLine(4_000)} one`, policy: { requireApprovalFor: ["*"] } });
    const second = createOmegaWorkerCommandApproval({ command: `${echoLine(4_000)} two`, policy: { requireApprovalFor: ["*"] } });
    expect(first.command).toBe(second.command);
    expect(first.approvalId).not.toBe(second.approvalId);
  });

  it("control: a short command holds every byte, so it carries no length, no reference and no notice", async () => {
    const approval = createOmegaWorkerCommandApproval({ command: "/bin/echo short", policy: { requireApprovalFor: ["*"] } });
    expect(own(approval, "commandTruncated")).toBeUndefined();
    expect(own(approval, "commandBytes")).toBeUndefined();
    expect(own(approval, "commandSha256")).toBeUndefined();
    const { omegaCommandTruncation, omegaWorkerCommandApprovalTruncation } = await import("./worker-command-approval.js");
    expect(omegaWorkerCommandApprovalTruncation(approval)).toBeUndefined();
    expect(omegaCommandTruncation(15, 15)).toBeUndefined();
  });
});

describe("lead ruling 226: a sandbox hands its commandApprover the whole line beside a truncated approval", () => {
  it("LocalSandbox: the approver sees the 4,100-byte line byte for byte, and it hashes to the approval's commandSha256", async () => {
    const command = echoLine(4_100);
    const seen: { approval: OmegaWorkerCommandApproval; context: unknown }[] = [];
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      commandApproval: { requireApprovalFor: ["*"] },
      commandApprover: (approval: OmegaWorkerCommandApproval, ...rest: unknown[]) => {
        seen.push({ approval, context: rest[0] });
        return true;
      }
    });
    const result = await sandbox.run({ command: "/bin/echo", args: [command.slice("/bin/echo ".length)] });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim().length).toBe(4_090);
    expect(seen.length).toBeGreaterThan(0);
    const { approval, context } = seen[0]!;
    expect(approval.commandTruncated).toBe(true);
    const full = (context as { command?: unknown } | undefined)?.command;
    expect(typeof full).toBe("string");
    expect(Buffer.byteLength(full as string, "utf8")).toBe(own(approval, "commandBytes"));
    expect(sha256(full as string)).toBe(own(approval, "commandSha256"));
    expect((full as string).startsWith(approval.command)).toBe(true);
    expect((full as string).endsWith(command.slice(-50))).toBe(true);
  });

  it("control: for a short line the approver's full text is the approval's command", async () => {
    const seen: unknown[] = [];
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      commandApproval: { requireApprovalFor: ["*"] },
      commandApprover: (approval: OmegaWorkerCommandApproval, ...rest: unknown[]) => {
        seen.push({ command: approval.command, full: (rest[0] as { command?: unknown } | undefined)?.command });
        return true;
      }
    });
    await sandbox.run({ command: "/bin/echo", args: ["short"] });
    expect(seen[0]).toEqual({ command: "/bin/echo short", full: "/bin/echo short" });
  });
});

/** What a `commandApprover` saw on one call: the approval's command and the context's own fields. */
interface Seen {
  readonly approval: string;
  readonly truncated: unknown;
  readonly context: { readonly command?: unknown; readonly program?: unknown; readonly keys: string[] } | undefined;
}
function recordingApprover(seen: Seen[], answer: boolean) {
  return (approval: OmegaWorkerCommandApproval, ...rest: unknown[]): boolean => {
    const context = rest[0] as Record<string, unknown> | undefined;
    seen.push({
      approval: approval.command,
      truncated: own(approval, "commandTruncated"),
      context: context === undefined ? undefined : { command: own(context, "command"), program: own(context, "program"), keys: Object.keys(context).sort() }
    });
    return answer;
  };
}

/** A shell line whose only program a `/bin/echo danger` rule meets is the last one, built from `$D` at run time. */
function programLine(padding: number): { readonly command: string; readonly args: string[]; readonly whole: string } {
  const script = padding === 0 ? "/bin/echo $D" : `: ${"q".repeat(padding)}; /bin/echo $D`;
  return { command: "/bin/sh", args: ["-c", script], whole: formatOmegaShellArgv(["/bin/sh", "-c", script]) };
}

describe("lead ruling 226 (verify HIGH-1): a program-level approval hands the approver the whole line as context.command", () => {
  const rule = { requireApprovalFor: ["/bin/echo danger"] };

  for (const padding of [5_000, 0]) {
    it(`LocalSandbox: the approver sees the program and the whole ${padding === 0 ? "short" : "5,000-byte"} line, and the whole line runs`, async () => {
      const line = programLine(padding);
      const seen: Seen[] = [];
      const sandbox = new LocalSandbox({ mode: "local", root, commandApproval: rule, commandApprover: recordingApprover(seen, true) });
      const result = await sandbox.run({ command: line.command, args: line.args, env: { D: "danger" } });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("danger\n");
      expect(seen).toEqual([{ approval: "/bin/echo danger", truncated: undefined, context: { command: line.whole, program: "/bin/echo danger", keys: ["command", "program"] } }]);
      if (padding > 0) expect(Buffer.byteLength(line.whole, "utf8")).toBeGreaterThan(5_000);
    });
  }

  it("LocalSandbox: an approval of the whole line names no program (control)", async () => {
    const seen: Seen[] = [];
    const sandbox = new LocalSandbox({ mode: "local", root, commandApproval: rule, commandApprover: recordingApprover(seen, true) });
    await sandbox.run({ command: "/bin/echo", args: ["danger"] });
    expect(seen).toEqual([{ approval: "/bin/echo danger", truncated: undefined, context: { command: "/bin/echo danger", program: undefined, keys: ["command"] } }]);
  });

  // No Docker daemon is needed: the approver refuses, so the run stops before any container (the "docker" executable is
  // node itself, as in sandbox-docker-denylist.test.ts).
  const docker = (extra: Record<string, unknown>): DockerSandbox =>
    new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: process.execPath, ...extra } as ConstructorParameters<typeof DockerSandbox>[0]);

  for (const padding of [5_000, 0]) {
    it(`DockerSandbox: the approver sees the program and the whole ${padding === 0 ? "short" : "5,000-byte"} line`, async () => {
      const line = programLine(padding);
      const seen: Seen[] = [];
      await expect(docker({ commandApproval: rule, commandApprover: recordingApprover(seen, false) }).run({ command: line.command, args: line.args, env: { D: "danger" } }))
        .rejects.toThrow(/requires_approval, not approved/u);
      expect(seen).toEqual([{ approval: "/bin/echo danger", truncated: undefined, context: { command: line.whole, program: "/bin/echo danger", keys: ["command", "program"] } }]);
    });
  }

  it("DockerSandbox: a truncated approval of the whole line hands the approver every byte, hashing to commandSha256", async () => {
    const command = echoLine(4_100);
    const seen: { approval: OmegaWorkerCommandApproval; context: Record<string, unknown> | undefined }[] = [];
    const approver = (approval: OmegaWorkerCommandApproval, ...rest: unknown[]): boolean => {
      seen.push({ approval, context: rest[0] as Record<string, unknown> | undefined });
      return false;
    };
    await expect(docker({ commandApproval: { requireApprovalFor: ["*"] }, commandApprover: approver }).run({ command: "/bin/echo", args: [command.slice("/bin/echo ".length)] }))
      .rejects.toThrow(/requires_approval, not approved/u);
    const { approval, context } = seen[0]!;
    expect(approval.commandTruncated).toBe(true);
    expect(context === undefined ? undefined : own(context, "command")).toBe(command);
    expect(context === undefined ? undefined : own(context, "program")).toBeUndefined();
    expect(sha256(command)).toBe(own(approval, "commandSha256"));
  });

  it("no context has a prototype on any path (LocalSandbox and DockerSandbox, line and program level), so a program Object.prototype carries never reaches a line-level context", async () => {
    const contexts: unknown[] = [];
    const approver = (answer: boolean) => (_approval: OmegaWorkerCommandApproval, ...rest: unknown[]): boolean => { contexts.push(rest[0]); return answer; };
    const line = programLine(0);
    await new LocalSandbox({ mode: "local", root, commandApproval: rule, commandApprover: approver(true) }).run({ command: "/bin/echo", args: ["danger"] });
    await new LocalSandbox({ mode: "local", root, commandApproval: rule, commandApprover: approver(true) }).run({ command: line.command, args: line.args, env: { D: "danger" } });
    await expect(docker({ commandApproval: rule, commandApprover: approver(false) }).run({ command: "/bin/echo", args: ["danger"] }))
      .rejects.toThrow(/requires_approval, not approved/u);
    await expect(docker({ commandApproval: rule, commandApprover: approver(false) }).run({ command: line.command, args: line.args, env: { D: "danger" } }))
      .rejects.toThrow(/requires_approval, not approved/u);
    // Each path was the one meant: line-level contexts hold only `command`, program-level ones also `program`.
    expect(contexts.map((context) => Object.keys(context as object).sort())).toEqual([["command"], ["command", "program"], ["command"], ["command", "program"]]);
    for (const context of contexts) expect(Object.getPrototypeOf(context)).toBeNull();
  });
});
