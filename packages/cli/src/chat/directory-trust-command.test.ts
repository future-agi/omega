/**
 * `omega permissions trust-directory` changes a directory-trust decision already recorded.
 *
 * Every refusal in a REDUCED directory names this command as the way out, so it has to work on exactly the state that
 * produced the refusal: a directory the operator already ran reduced. Re-deciding it with `--trust-directory trusted`
 * also needs an operator terminal; an unattended flag must refuse without a write. These cases drive the real trust log
 * in a throwaway Omega home and read
 * the result back through the same gate every surface builds (`directoryTrustAutoApprovalGate`), created BEFORE the
 * command runs, so a running session's next call sees the change.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolApprovalRequest } from "@omega/core";
import { applyDirectoryTrustArgv } from "./directory-trust-argv.js";
import {
  directoryTrustAllowsRelaxations,
  directoryTrustAutoApprovalGate,
  directoryTrustStorePath,
  recordDirectoryTrustDecision,
  resolveDirectoryKey,
  resolveDirectoryTrust
} from "./directory-trust.js";
import { TRUST_DIRECTORY_HELP, trustDirectoryCommand, type TrustDirectoryCommandIo } from "./directory-trust-command.js";
import { OMEGA_TOOL_CALL_ENV, ancestorLabel, classifyAncestor, omegaToolCallContext, omegaToolCallEnv, processAncestry, type ProcessEntry } from "./tool-call-ancestry.js";
import { TRUST_DIRECTORY_COMMAND, unattendedReducedTrustDecision } from "./unattended-trust-gate.js";
import { permissionsCommand } from "../permissions-command.js";
import { HELP_LINE_LIMIT } from "../help-public.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A throwaway Omega home and a workspace in it, with no tool-call marker (this suite may itself run under one). */
function fixture(): { readonly env: NodeJS.ProcessEnv; readonly workspace: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, OMEGA_HOME: scratch("omega-trust-cmd-home-") };
  delete env[OMEGA_TOOL_CALL_ENV];
  return { env, workspace: scratch("omega-trust-cmd-ws-") };
}

/** A person's terminal: a login shell under the terminal app, nothing of Omega's above it. */
const USER_TERMINAL: readonly ProcessEntry[] = [
  { pid: 4100, ppid: 4000, command: "-zsh" },
  { pid: 4000, ppid: 1, command: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal" }
];

function io(input: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly isTty: boolean; readonly answer?: string; readonly ancestry?: readonly ProcessEntry[] | undefined }) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const value: TrustDirectoryCommandIo = {
    cwd: input.cwd,
    env: input.env,
    isTty: input.isTty,
    stdout: { write: (text: string) => out.push(text) },
    stderr: { write: (text: string) => err.push(text) },
    ask: async (question: string) => {
      asked.push(question);
      return input.answer ?? "";
    },
    ancestry: () => ("ancestry" in input ? input.ancestry : USER_TERMINAL)
  };
  return { io: value, out, err, asked };
}

const exec: ToolApprovalRequest = {
  id: "a-exec",
  toolName: "terminal.exec" as ToolApprovalRequest["toolName"],
  callId: "c-exec",
  arguments: { cmd: "ls" },
  reason: "test",
  annotations: { readOnly: false, destructive: true, openWorld: true, approval: { mode: "never" } }
};

describe("omega permissions trust-directory: the way out a REDUCED refusal names", () => {
  it("the refusals name this exact command", () => {
    expect(TRUST_DIRECTORY_COMMAND).toBe("omega permissions trust-directory trusted");
  });

  it("trusts a directory already recorded reduced, at a terminal, and a gate built before it sees the change", async () => {
    const { env, workspace } = fixture();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env });
    const gate = directoryTrustAutoApprovalGate({ workspaceRoot: workspace, env });
    expect(gate()).toBe(false);
    expect(unattendedReducedTrustDecision({ request: exec, trustAllowsAutoApprovals: gate() })?.approved).toBe(false);

    // The newer flag contract explicitly refuses an unattended re-decision; it cannot widen trust.
    const logBeforeFlag = readFileSync(directoryTrustStorePath(env), "utf8");
    expect(applyDirectoryTrustArgv({ args: ["--trust-directory", "trusted"], workspaceRoot: workspace, env })).toEqual({
      error: `--trust-directory trusted: not recorded. ${resolveDirectoryKey(workspace)} is recorded reduced, and changing that to trusted needs you at a terminal (stdin and stdout); run omega chat there and type /trust`
    });
    expect(readFileSync(directoryTrustStorePath(env), "utf8")).toBe(logBeforeFlag);
    expect(gate()).toBe(false);

    const run = io({ cwd: workspace, env, isTty: true, answer: "y" });
    expect(await trustDirectoryCommand(["trusted"], run.io)).toBe(0);
    expect(run.asked).toEqual(["Trust this directory? [y/N] "]);
    expect(run.out.join("")).toContain(`Recorded: ${resolveDirectoryKey(workspace)} is trusted (it was reduced).`);
    expect(resolveDirectoryTrust({ workspaceRoot: workspace, env })).toMatchObject({ decision: "trusted", chainOk: true });
    expect(gate()).toBe(true);
    expect(unattendedReducedTrustDecision({ request: exec, trustAllowsAutoApprovals: gate() })).toBeUndefined();
  });

  it("refuses to trust without a terminal, and the directory stays reduced", async () => {
    const { env, workspace } = fixture();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env });
    const run = io({ cwd: workspace, env, isTty: false, answer: "y" });
    expect(await trustDirectoryCommand(["trusted"], run.io)).toBe(1);
    expect(run.asked).toEqual([]);
    expect(run.err.join("")).toContain("Trusting a directory needs you at a terminal");
    expect(resolveDirectoryTrust({ workspaceRoot: workspace, env }).decision).toBe("reduced");
  });

  it("anything but yes at the prompt records nothing", async () => {
    const { env, workspace } = fixture();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env });
    const run = io({ cwd: workspace, env, isTty: true, answer: "" });
    expect(await trustDirectoryCommand(["trusted"], run.io)).toBe(1);
    expect(run.err.join("")).toContain("stays reduced");
    expect(resolveDirectoryTrust({ workspaceRoot: workspace, env }).decision).toBe("reduced");
  });

  it("records reduced over trusted with no terminal, since that only takes relaxations away", async () => {
    const { env, workspace } = fixture();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "ceremony", env });
    const gate = directoryTrustAutoApprovalGate({ workspaceRoot: workspace, env });
    expect(gate()).toBe(true);
    const run = io({ cwd: workspace, env, isTty: false });
    expect(await trustDirectoryCommand(["reduced", "--json"], run.io)).toBe(0);
    expect(JSON.parse(run.out.join(""))).toEqual({ directory: resolveDirectoryKey(workspace), decision: "reduced", previous: "trusted", outcome: "recorded" });
    expect(gate()).toBe(false);
  });

  /** This workspace and another recorded reduced, then one byte of the log's first hash flipped: the log no longer verifies. */
  function tamperedLogWithTwoReduced() {
    const { env, workspace } = fixture();
    const other = scratch("omega-trust-cmd-other-");
    for (const dir of [workspace, other]) recordDirectoryTrustDecision({ workspaceRoot: dir, decision: "reduced", sessionId: "ceremony", env });
    const store = directoryTrustStorePath(env);
    const log = JSON.parse(readFileSync(store, "utf8")) as { entries: { hash: string }[] };
    const hash = log.entries[0]!.hash;
    log.entries[0]!.hash = (hash[0] === "0" ? "1" : "0") + hash.slice(1);
    writeFileSync(store, JSON.stringify(log));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: other, env })).toBe(false);
    const movedAside = () => readdirSync(path.dirname(store)).filter((file) => file.startsWith("decisions.json.corrupt-"));
    return { env, workspace, other, store, movedAside };
  }

  it("a log that fails verification: nothing is recorded without a terminal and a yes, and the other directory stays reduced", async () => {
    const { env, workspace, other, movedAside } = tamperedLogWithTwoReduced();
    for (const value of ["trusted", "reduced"]) {
      const run = io({ cwd: workspace, env, isTty: false, answer: "y" });
      expect(await trustDirectoryCommand([value], run.io), value).toBe(1);
      expect(run.asked, value).toEqual([]);
      expect(run.err.join(""), value).toContain("The directory-trust log failed verification, and recording starts a new log");
    }
    const no = io({ cwd: workspace, env, isTty: true, answer: "n" });
    expect(await trustDirectoryCommand(["reduced"], no.io)).toBe(1);
    expect(no.err.join("")).toContain("stays reduced");
    expect(movedAside()).toEqual([]);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: other, env })).toBe(false);
  });

  it("a log that fails verification: at a terminal it says every decision is dropped, asks, and names where the log went", async () => {
    const { env, workspace, other, store, movedAside } = tamperedLogWithTwoReduced();
    const run = io({ cwd: workspace, env, isTty: true, answer: "y" });
    expect(await trustDirectoryCommand(["trusted"], run.io)).toBe(0);
    expect(run.asked).toEqual(["Move the log aside and record this directory trusted? [y/N] "]);
    const out = run.out.join("");
    expect(out).toContain("The directory-trust log failed verification, so every directory runs reduced.");
    expect(out).toContain("drops the decision of every directory: each other directory is undecided again, which runs reduced");
    expect(movedAside()).toHaveLength(1);
    expect(out).toContain(`The log that failed verification was moved aside to ${path.join(path.dirname(store), movedAside()[0]!)}.`);
    // What it said happened: the other directory has no decision now.
    expect(resolveDirectoryTrust({ workspaceRoot: other, env })).toMatchObject({ chainOk: true });
    expect(resolveDirectoryTrust({ workspaceRoot: other, env }).decision).toBeUndefined();
    expect(resolveDirectoryTrust({ workspaceRoot: workspace, env }).decision).toBe("trusted");
  });

  it("refuses a malformed call with the usage line", async () => {
    const { env, workspace } = fixture();
    for (const args of [[], ["maybe"], ["trusted", "reduced"], ["trusted", "--force"]]) {
      const run = io({ cwd: workspace, env, isTty: true, answer: "y" });
      expect(await trustDirectoryCommand(args, run.io), args.join(" ")).toBe(2);
      expect(run.err.join(""), args.join(" ")).toContain("usage: omega permissions trust-directory <trusted|reduced>");
    }
    expect(resolveDirectoryTrust({ workspaceRoot: workspace, env }).decision).toBeUndefined();
  });

  // Run only where this process has no terminal (the case under test); at a terminal the command would prompt.
  it.skipIf(Boolean(process.stdin.isTTY && process.stdout.isTTY))("is what `omega permissions trust-directory` runs: with no terminal here, trusting is refused", async () => {
    const prior = process.env.OMEGA_HOME;
    process.env.OMEGA_HOME = scratch("omega-trust-cmd-dispatch-");
    cleanup.push(() => {
      if (prior === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = prior;
    });
    expect(await permissionsCommand(["trust-directory", "trusted"])).toBe(1);
    expect(resolveDirectoryTrust({ workspaceRoot: process.cwd(), env: process.env }).decision).toBeUndefined();
  });
});

/**
 * Lead ruling on open question 2: the command refuses to run under an Omega tool call, so a model cannot trust the
 * directory it was told to distrust, not even through a pseudo-terminal (`script`) that satisfies the terminal check.
 * Two signals, either refuses: the `OMEGA_TOOL_CALL` marker Omega's tool sandboxes set on every command, and a process
 * above this one that is Omega or a process sandbox. The real-process cases are in trust-directory-tool-call.test.ts.
 */
describe("omega permissions trust-directory under an Omega tool call: refused, whatever it would record", () => {
  it("OMEGA_TOOL_CALL set: refused at a terminal with a typed y, for either decision; nothing asked, nothing recorded", async () => {
    const { env, workspace } = fixture();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env });
    const marked = { ...env, ...omegaToolCallEnv("omega chat") };
    for (const value of ["trusted", "reduced", "trusted --json"]) {
      const run = io({ cwd: workspace, env: marked, isTty: true, answer: "y" });
      expect(await trustDirectoryCommand(value.split(" "), run.io), value).toBe(1);
      expect(run.asked, value).toEqual([]);
      expect(run.err.join(""), value).toContain("not recorded. It is running under an Omega tool call (OMEGA_TOOL_CALL=omega chat is set");
      expect(run.err.join(""), value).toContain("it is not a security boundary");
    }
    expect(resolveDirectoryTrust({ workspaceRoot: workspace, env }).decision).toBe("reduced");
  });

  it("a process above it is Omega or a process sandbox: refused; the process is named", async () => {
    const { env, workspace } = fixture();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env });
    const chain = (command: string): ProcessEntry[] => [
      { pid: 7002, ppid: 7001, command: "script -q /dev/null bash -c omega permissions" },
      { pid: 7001, ppid: 7000, command },
      ...USER_TERMINAL
    ];
    for (const [command, named] of [
      ["node /home/me/omega/packages/cli/dist/index.js chat --no-tui", "an Omega process started it (pid 7001: node index.js)"],
      ["/usr/local/bin/omega web --port 4100", "an Omega process started it (pid 7001: omega)"],
      ["node --import tsx /home/me/omega/packages/cli/src/index.ts code-worker chat", "an Omega process started it (pid 7001: node index.ts)"],
      ["bwrap --ro-bind / / bash", "a process sandbox started it (pid 7001: bwrap)"]
    ] as const) {
      const run = io({ cwd: workspace, env, isTty: true, answer: "y", ancestry: chain(command) });
      expect(await trustDirectoryCommand(["trusted"], run.io), command).toBe(1);
      expect(run.asked, command).toEqual([]);
      expect(run.err.join(""), command).toContain(named);
    }
    // The processes above it cannot be read: it cannot rule out a tool call, so it refuses.
    const unreadable = io({ cwd: workspace, env, isTty: true, answer: "y", ancestry: undefined });
    expect(await trustDirectoryCommand(["trusted"], unreadable.io)).toBe(1);
    expect(unreadable.err.join("")).toContain("cannot rule out an Omega tool call");
    expect(resolveDirectoryTrust({ workspaceRoot: workspace, env }).decision).toBe("reduced");
  });

  it("names the process by its program and script only: an argument on its command line, a key included, never reaches the refusal", async () => {
    const { env, workspace } = fixture();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env });
    // Fixture values, built from parts: `omega code-worker chat --api-key <key>` is a supported invocation, and a
    // sandbox's command line can carry `--setenv NAME VALUE`. The refusal is printed where a model reads it.
    const apiKey = ["fixture", "api", "key", "0123456789"].join("-");
    const envValue = ["fixture", "setenv", "value", "9876543210"].join("-");
    for (const [command, named] of [
      [`node /tmp/w/omega.mjs code-worker chat --api-key ${apiKey}`, "an Omega process started it (pid 7001: node omega.mjs)"],
      [`/usr/local/bin/omega code-worker chat --api-key ${apiKey}`, "an Omega process started it (pid 7001: omega)"],
      [`bwrap --setenv SERVICE_TOKEN ${envValue} --ro-bind / / bash`, "a process sandbox started it (pid 7001: bwrap)"],
      [`firejail --env=SERVICE_TOKEN=${envValue} bash`, "a process sandbox started it (pid 7001: firejail)"]
    ] as const) {
      for (const args of [["trusted"], ["trusted", "--json"], ["reduced", "--json"]]) {
        const run = io({ cwd: workspace, env, isTty: true, answer: "y", ancestry: [{ pid: 7001, ppid: 7000, command }, ...USER_TERMINAL] });
        expect(await trustDirectoryCommand(args, run.io), command).toBe(1);
        const printed = `${run.out.join("")}${run.err.join("")}`;
        expect(printed, command).not.toContain(apiKey);
        expect(printed, command).not.toContain(envValue);
        expect(printed, command).not.toContain("SERVICE_TOKEN");
        expect(run.err.join(""), command).toContain(named);
      }
    }
    expect(resolveDirectoryTrust({ workspaceRoot: workspace, env }).decision).toBe("reduced");
  });

  it("control: from a person's terminal, with nothing of Omega's above it, the same command trusts the directory", async () => {
    const { env, workspace } = fixture();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env });
    const run = io({ cwd: workspace, env, isTty: true, answer: "y", ancestry: USER_TERMINAL });
    expect(await trustDirectoryCommand(["trusted"], run.io)).toBe(0);
    expect(resolveDirectoryTrust({ workspaceRoot: workspace, env }).decision).toBe("trusted");
  });

  it("names Omega and sandbox processes by program, not by any word on the line", () => {
    expect(classifyAncestor("node /opt/omega/packages/cli/dist/index.js chat")).toBe("omega");
    expect(classifyAncestor("/Users/me/.local/share/omega/bin/omega chat")).toBe("omega");
    expect(classifyAncestor("node /Users/me/.local/bin/omega web")).toBe("omega");
    expect(classifyAncestor("firejail --private bash")).toBe("sandbox");
    expect(classifyAncestor("vim omega")).toBeUndefined();
    expect(classifyAncestor("-zsh")).toBeUndefined();
    expect(classifyAncestor("node /usr/local/bin/pnpm --filter @omega/cli test")).toBeUndefined();
    // A wrapper that started this command (`npx omega ...`): its script is npm, not Omega.
    expect(classifyAncestor("node /usr/local/bin/npm exec omega permissions trust-directory trusted")).toBeUndefined();
    // An Omega process whose prompt names this command is still Omega.
    expect(classifyAncestor("node /opt/omega/packages/cli/dist/index.js chat run omega permissions trust-directory trusted")).toBe("omega");
    expect(classifyAncestor("node --import tsx /opt/omega/packages/cli/src/index.ts chat")).toBe("omega");
    // The published launcher started by its real path, as pnpm, yarn and volta shims start it.
    expect(classifyAncestor("node /home/me/.local/share/pnpm/global/5/node_modules/@omega/cli/omega-launch.cjs chat")).toBe("omega");
    // An option whose value is a separate word.
    expect(classifyAncestor("node --max-old-space-size 4096 /opt/omega/packages/cli/dist/index.js chat")).toBe("omega");
    expect(ancestorLabel("node --max-old-space-size 4096 /opt/omega/packages/cli/dist/index.js chat --api-key k")).toBe("node index.js");
    expect(ancestorLabel("/usr/local/bin/omega chat --api-key k")).toBe("omega");
  });

  it("walks the parent chain to pid 1 and reads pid 1 too, and reads this process's own chain", () => {
    const table = new Map<number, ProcessEntry>([
      [30, { pid: 30, ppid: 20, command: "omega permissions trust-directory trusted" }],
      [20, { pid: 20, ppid: 10, command: "bash" }],
      [10, { pid: 10, ppid: 1, command: "omega chat" }]
    ]);
    expect(processAncestry(30, (pid) => table.get(pid), "darwin")?.map((entry) => entry.pid)).toEqual([20, 10]);
    // In a container Omega can be pid 1: the walk reads it too, and the command refuses.
    const container = new Map<number, ProcessEntry>([
      [30, { pid: 30, ppid: 20, command: "omega permissions trust-directory trusted" }],
      [20, { pid: 20, ppid: 1, command: "sh -c omega permissions trust-directory trusted" }],
      [1, { pid: 1, ppid: 0, command: "omega chat" }]
    ]);
    const chain = processAncestry(30, (pid) => container.get(pid), "linux");
    expect(chain?.map((entry) => entry.pid)).toEqual([20, 1]);
    expect(omegaToolCallContext({}, chain)).toBe("an Omega process started it (pid 1: omega)");
    expect(processAncestry(30, () => undefined, "linux")).toBeUndefined();
    expect(processAncestry(30, (pid) => table.get(pid), "win32")).toEqual([]);
    const own = processAncestry();
    expect(own?.[0]?.pid).toBe(process.ppid);
  });

  it("--help says what the refusal stops and what it is not", async () => {
    const run = io({ cwd: scratch("omega-trust-cmd-help-"), env: fixture().env, isTty: false });
    expect(await trustDirectoryCommand(["--help"], run.io)).toBe(0);
    const help = run.out.join("");
    expect(help).toBe(TRUST_DIRECTORY_HELP);
    for (const phrase of [
      "It refuses to run under an Omega tool call",
      "or when the processes above it cannot be read",
      "stops a model-initiated or accidental change",
      "It is not a security boundary",
      "already has your shell rights, so it can double-fork away from Omega, unset the variable or edit the trust",
      "the log is tamper-evident, not tamper-proof"
    ]) expect(help.replace(/\s+/g, " "), phrase).toContain(phrase);
  });

  it("--help names each argument, the trust store, the exit codes and examples, and writes nothing", async () => {
    const env = fixture().env;
    const run = io({ cwd: scratch("omega-trust-cmd-help-"), env, isTty: false });
    expect(await trustDirectoryCommand(["--help"], run.io)).toBe(0);
    const help = run.out.join("");
    for (const line of [
      "Arguments:",
      "  trusted     Trust the current directory. It names the two risks and asks you to confirm at a terminal.",
      "  reduced     Take the trust back: saved approvals and its instruction files are withheld, and commands and",
      "  --json      Write the result as a JSON line on stdout with directory, decision and outcome (`recorded`, `unchanged`,",
      "              `declined` or `refused`), plus previous (reason instead, on a refusal under a tool call) and movedTo",
      "              when the log was moved aside. A refusal or a decline also prints its message on stderr.",
      "  -h, --help  Print this help.",
      "Trust store (outside every workspace, so a cloned repository cannot trust itself):",
      "  <omega home>/directory-trust/decisions.json   the hash-chained, keyed log of decisions",
      "  <omega home>/directory-trust.key              the key the log is checked with (mode 0600)",
      "The Omega home is ~/.omega, or OMEGA_HOME when it is set; OMEGA_PROFILE selects <omega home>/profiles/<name>.",
      "Exit codes:",
      "  0  recorded, or already recorded so",
      "  1  refused (under an Omega tool call, without a terminal, or the write failed), or declined at the question",
      "  2  usage error",
      "Examples:",
      "  omega permissions trust-directory trusted          trust this directory; it asks you to confirm",
      "  omega permissions trust-directory reduced          take the trust back",
      "  omega permissions trust-directory reduced --json   the same, with the outcome as one JSON line"
    ]) expect(help.split("\n"), line).toContain(line);
    for (const line of help.split("\n")) expect(line.length, line).toBeLessThanOrEqual(HELP_LINE_LIMIT);
    expect(help.endsWith("\n")).toBe(true);
    expect(run.err.join("")).toBe("");
    expect(readdirSync(env["OMEGA_HOME"]!)).toEqual([]);
  });
});
