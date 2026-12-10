import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_TASK_CONTROL, SESSION_TASK_GUARDIAN } from "../sandbox/session-task-script.js";
import { supportsSessionWorkspace, type WorkspaceTaskContainment } from "../sandbox/session-workspace.js";
import { MACHINE_SESSION_WORKSPACE_SCRIPT } from "./session-workspace-script.js";
import { createMachineExecSandboxProvider } from "./machine-exec-provider.js";
import { OMEGA_MACHINE_PROTOCOL, type MachineRecord } from "./types.js";

// Only the OS process primitive is replaced. Provider exec, plumb, task controls,
// spawnCapped listeners and the machine pidfile fallback all run their real code.
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: vi.fn(),
}));
const wallSetTimeout = setTimeout;
const wallClearTimeout = clearTimeout;
async function deadline<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = wallSetTimeout(() => reject(new Error("Machine cancellation fixture deadline exceeded.")), 5_000);
    })]);
  } finally { if (timer !== undefined) wallClearTimeout(timer); }
}
async function turn(): Promise<void> { await deadline(new Promise<void>(resolve => setImmediate(resolve))); }

const instanceId = "a".repeat(64);
const machine: MachineRecord = {
  protocol: OMEGA_MACHINE_PROTOCOL, machineId: "fixture-machine", driverKind: "fixture", isolationClass: "container",
  templateId: "fixture", region: "fixture", state: "bound", desiredState: "ready", tenantId: "fixture",
  createdAtMs: 0, updatedAtMs: 0, ownershipNonce: "fixture-ownership", providerRef: "fixture-container",
};
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 424242, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  let closed = false;
  return { child, close(stdout = "", code = 0) {
    if (closed) return;
    closed = true; child.emit("spawn");
    if (stdout) child.stdout.emit("data", Buffer.from(stdout));
    child.emit("close", code, null);
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
  } };
}
beforeEach(() => { vi.mocked(spawn).mockReset(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function fixture() {
  const entered = Promise.withResolvers<void>();
  const actions: string[] = []; const signals: string[] = []; const trace: string[] = [];
  const execution = fakeChild(); const children = [execution];
  vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
    signals.push(String(signal));
    // Model OS transport exit in response to escalation, never close it in a test.
    if (signal === "SIGKILL") queueMicrotask(() => execution.close());
    return true;
  });
  vi.mocked(spawn).mockImplementation((_binary, args) => {
    const argv = Array.isArray(args) ? args : [];
    const kind = argv[0] === "inspect" ? "inspect"
      : argv.includes(SESSION_TASK_GUARDIAN) ? "exec"
      : argv.includes(SESSION_TASK_CONTROL) ? "control"
      : argv.includes(MACHINE_SESSION_WORKSPACE_SCRIPT) ? "workspace"
      : argv.some(arg => arg.includes('kill -9 "-$pid"')) ? "pidfile" : "setup";
    const index = trace.push(kind) - 1;
    const item = kind === "exec" ? execution : fakeChild();
    if (kind !== "exec") children.push(item);
    let stdin = ""; item.child.stdin.on("data", (chunk: Buffer) => { stdin += chunk.toString(); });
    vi.spyOn(item.child.stdin, "end").mockImplementation(() => {
      let output = "";
      if (kind === "exec") { entered.resolve(); return item.child.stdin; }
      if (kind === "inspect") output = JSON.stringify([instanceId, true, machine.machineId, machine.ownershipNonce]);
      if (kind === "workspace") output = JSON.stringify({ ok: true, value: {} });
      if (kind === "control") {
        const action = (JSON.parse(stdin) as { action: string }).action;
        actions.push(action); trace[index] = `control:${action}`;
        output = JSON.stringify({ ok: true, fenced: false, contained: true, processGroups: 1 });
        // SESSION_TASK_CONTROL kills the guardian. Its parent sees result-pipe
        // EOF and exits 125; no AbortSignal or host kill is involved in this path.
        if (action === "contain") queueMicrotask(() => execution.close("", 125));
      }
      queueMicrotask(() => item.close(output));
      return item.child.stdin;
    });
    return item.child as unknown as ReturnType<typeof spawn>;
  });
  const provider = createMachineExecSandboxProvider({ machine, dockerBinary: "fixture-docker" });
  if (!supportsSessionWorkspace(provider)) throw new Error("Machine fixture lacks session capability.");
  const workspace = await deadline(provider.createWorkspace());
  const scope = await deadline(provider.createWorkspaceTaskScope(workspace, "machine-cancellation"));
  actions.length = 0; trace.length = 0;
  return { scope, entered, actions, signals, trace, finish() { for (const child of children) child.close(); } };
}
function refusal(value: WorkspaceTaskContainment): void {
  expect(!value.contained && value.reason === "authority_revoked" && value.containment === "unknown",
    "M3 guarded refusal remains unproved").toBe(true);
}

describe("real machine exec independent cancellation", () => {
  it.each([
    { id: "M3a", guarded: true, independent: "none" },
    { id: "M3b", guarded: false, independent: "user" },
    { id: "M3c", guarded: false, independent: "timeout" },
    { id: "M3d", guarded: true, independent: "user" },
    { id: "M3e", guarded: true, independent: "plain" },
    { id: "M3f", guarded: true, independent: "timeout" },
  ])("$id", async row => {
    const f = await fixture(); const user = new AbortController(); let checks = 0; let settled = false;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const running = f.scope.exec({ command: "fixture-command", signal: user.signal, timeoutMs: 30_000 })
      .then(value => { settled = true; return value; });
    try {
      await deadline(f.entered.promise);
      if (row.guarded) {
        const contain = f.scope.containWithAuthority;
        if (!contain) throw new Error("Machine fixture lacks guarded containment.");
        refusal(await deadline(contain(() => { if (++checks > 1) throw undefined; })));
        await deadline(vi.advanceTimersByTimeAsync(1_600));
        expect(!settled && f.trace.join(",") === "exec" && f.signals.length === 0,
          "M3 refusal leaves execution running and every provider abort listener unconsumed").toBe(true);
      }
      if (row.independent === "none") {
        // The test's later explicit plain cutoff, not the refusal, owns this exit.
        expect((await deadline(f.scope.contain())).contained, "M3 later plain cutoff remains available").toBe(true);
      } else if (row.independent === "plain") await deadline(f.scope.contain());
      else if (row.independent === "user") user.abort();
      else await deadline(vi.advanceTimersByTimeAsync(30_000));
      await turn(); await deadline(vi.advanceTimersByTimeAsync(1_500));
      const terminal = await deadline(running);
      const plain = row.independent === "none" || row.independent === "plain";
      expect(terminal.timedOut === (row.independent === "timeout")
        && (terminal.cancelled === true) === (row.independent !== "timeout"),
        "M3 independent initiators retain honest timeout and cancellation flags").toBe(true);
      expect((terminal.evidence.metadata?.taskScopeContained === true) === plain,
        "M3 only an actual plain contain dispatch supplies the scope marker").toBe(true);
      expect(f.signals.join(",") === (plain ? "SIGTERM" : "SIGTERM,SIGKILL") && f.trace.includes("pidfile")
        && f.actions.includes("kill-exec"), "M3 ordinary host and machine cleanup remains available").toBe(true);
      expect(!row.guarded || checks === 2, "M3 independent cleanup never consults refused authority").toBe(true);
    } finally { f.finish(); await deadline(running); }
  });

  it("M3g", async () => {
    const f = await fixture(); const running = f.scope.exec({ command: "fixture-command", timeoutMs: 30_000 });
    try {
      await deadline(f.entered.promise);
      const contain = f.scope.containWithAuthority;
      if (!contain) throw new Error("Machine fixture lacks guarded containment.");
      expect((await deadline(contain(() => {}))).contained, "M3 guarded control establishes containment").toBe(true);
      const terminal = await deadline(running);
      expect(terminal.exitCode === 125 && !terminal.cancelled && !terminal.timedOut
        && terminal.evidence.metadata?.taskScopeContained === true && f.signals.length === 0,
        "M3 guardian EOF carries typed containment without provider cancellation").toBe(true);
      expect(f.trace.join(",") === "exec,inspect,workspace,inspect,workspace,control:contain",
        "M3 a single gated contain has no per-exec kill or pidfile fallback").toBe(true);
    } finally { f.finish(); await deadline(running); }
  });
});
