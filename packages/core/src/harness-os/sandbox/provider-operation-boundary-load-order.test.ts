import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import type { MachineRecord } from "../machine/types.js";
import type { SessionWorkspaceProvider } from "./session-workspace.js";
import type { SandboxWorkspace } from "./types.js";

// Replace only the OS process primitive. Provider inspection, ownership checks,
// task control and dispatch authority remain real, in one fresh module graph.
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: vi.fn(),
}));

type Venue = "local" | "machine";
type PublicPrototype = Pick<SessionWorkspaceProvider, "readWorkspaceFile" | "listWorkspaceDirectory">;
interface Installation {
  venue: Venue;
  prototype: PublicPrototype;
  originalRead: unknown;
  originalList: unknown;
  privateInspection: unknown;
  repeat(): void;
}

function barrier(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function deadline<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("F10 load-order fixture deadline exceeded.")), 5_000);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

const ownMethod = (prototype: object, name: string): unknown => Object.getOwnPropertyDescriptor(prototype, name)?.value;

async function freshGraph() {
  vi.resetModules();
  const installations: Installation[] = [];
  // The machine class is factory-only. Observe its prototype at the real
  // installer, without exporting it for tests or constructing an instance.
  // Delegating preserves both the production wrapper and its idempotence state.
  vi.doMock("./provider-operation-boundary.js", async importOriginal => {
    const actual = await importOriginal<typeof import("./provider-operation-boundary.js")>();
    return { ...actual, installProviderOperationBoundaries(prototype: object, names: readonly string[]): void {
      const venue = names === actual.LOCAL_PUBLIC_OPERATIONS ? "local"
        : names === actual.MACHINE_PUBLIC_OPERATIONS ? "machine" : undefined;
      if (!venue) throw new Error("F10 fixture encountered an unknown operation inventory.");
      const originalRead = ownMethod(prototype, "readWorkspaceFile");
      const originalList = ownMethod(prototype, "listWorkspaceDirectory");
      const privateInspection = ownMethod(prototype, "inspectTaskWorkspace");
      actual.installProviderOperationBoundaries(prototype, names);
      installations.push({ venue, prototype: prototype as unknown as PublicPrototype,
        originalRead, originalList, privateInspection,
        repeat: () => actual.installProviderOperationBoundaries(prototype, names) });
    } };
  });
  const local = await import("./local-provider.js");
  const machine = await import("../machine/machine-exec-provider.js");
  const authority = await import("./dispatch-authority.js");
  const session = await import("./session-workspace.js");
  const machineTypes = await import("../machine/types.js");
  const { MACHINE_SESSION_WORKSPACE_SCRIPT } = await import("../machine/session-workspace-script.js");
  const { SESSION_TASK_CONTROL } = await import("./session-task-script.js");
  return { local, machine, authority, session, machineTypes, installations, MACHINE_SESSION_WORKSPACE_SCRIPT, SESSION_TASK_CONTROL };
}

const instanceId = "a".repeat(64);
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    // process.kill is replaced before this invented PID can reach spawnCapped.
    pid: 424242, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  let closed = false;
  return { child, close(stdout = "", exitCode = 0): void {
    if (closed) return;
    closed = true; child.emit("spawn");
    if (stdout) child.stdout.emit("data", Buffer.from(stdout));
    child.emit("close", exitCode, null);
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
  } };
}

function processRig(graph: Awaited<ReturnType<typeof freshGraph>>, machine: MachineRecord) {
  const trace: string[] = []; const workspaceActions: string[] = []; const signals: string[] = [];
  const children: ReturnType<typeof fakeChild>[] = [];
  let hold: { entered: ReturnType<typeof barrier>; child?: ReturnType<typeof fakeChild>; output?: string } | undefined;
  vi.spyOn(process, "kill").mockImplementation((_pid, signal) => { signals.push(String(signal)); return true; });
  vi.mocked(spawn).mockReset();
  vi.mocked(spawn).mockImplementation((binary, args) => {
    const argv = Array.isArray(args) ? args : [];
    let kind = argv[0] === "inspect" ? "inspect"
      : binary === "/usr/sbin/ioreg" ? "ioreg"
      : binary === "/usr/sbin/sysctl" ? "sysctl"
      : argv.includes(graph.MACHINE_SESSION_WORKSPACE_SCRIPT) ? "workspace"
      : argv.includes(graph.SESSION_TASK_CONTROL) ? "control" : "setup";
    const index = trace.push(kind) - 1;
    const child = fakeChild(); children.push(child);
    let stdin = "";
    child.child.stdin.on("data", (chunk: Buffer) => { stdin += chunk.toString(); });
    // Respond only once spawnCapped has installed listeners and written stdin.
    vi.spyOn(child.child.stdin, "end").mockImplementation(() => {
      let output = "";
      if (kind === "inspect") output = JSON.stringify([instanceId, true, machine.machineId, machine.ownershipNonce]);
      if (kind === "ioreg") output = '"IOPlatformUUID" = "fixture-host"';
      if (kind === "sysctl") output = "fixture-boot";
      if (kind === "workspace") {
        const request = JSON.parse(stdin) as { action: string }; workspaceActions.push(request.action);
        const value = request.action === "read" ? { base64: Buffer.from("fixture-file").toString("base64"), revision: "fixture-revision" }
          : request.action === "list" ? { entries: [], truncated: false } : {};
        output = JSON.stringify({ ok: true, value });
      }
      if (kind === "control") {
        const request = JSON.parse(stdin) as { action: string };
        kind = `control:${request.action}`; trace[index] = kind;
        output = JSON.stringify({ ok: true, fenced: false, contained: true, processGroups: 1 });
      }
      if (kind === "inspect" && hold && hold.child === undefined) {
        hold.child = child; hold.output = output; hold.entered.resolve();
      } else queueMicrotask(() => child.close(output));
      return child.child.stdin;
    });
    return child.child as unknown as ReturnType<typeof spawn>;
  });
  return {
    trace, workspaceActions, signals,
    pauseInspection() {
      const paused: NonNullable<typeof hold> = { entered: barrier() }; hold = paused;
      return { entered: paused.entered.promise, release(): void {
        if (hold === paused) hold = undefined;
        paused.child?.close(paused.output);
      } };
    },
    finish(): void { hold = undefined; for (const child of children) child.close(); },
  };
}

const directories: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
let activeRig: ReturnType<typeof processRig> | undefined;
afterEach(async () => {
  activeRig?.finish();
  try { for (const cleanup of cleanups.splice(0)) await deadline(cleanup()); }
  finally {
    activeRig?.finish(); activeRig = undefined;
    vi.restoreAllMocks(); vi.doUnmock("./provider-operation-boundary.js"); vi.resetModules();
    for (const directory of directories.splice(0)) await deadline(rm(directory, { recursive: true, force: true }));
  }
});

for (const venue of ["local", "machine"] as const) {
  it.skipIf(venue === "local" && process.platform !== "linux" && process.platform !== "darwin")(
    venue === "local" ? "F10-LOAD-LOCAL-001" : "F10-LOAD-MACHINE-001", async () => {
      const graph = await freshGraph();
      // No provider has been constructed. The observations come from module
      // evaluation itself, not from a prior fixture or a cached module instance.
      expect(graph.installations.length === 2 && graph.installations.some(item => item.venue === "local")
        && graph.installations.some(item => item.venue === "machine"),
        "F10 both prototypes are installed immediately on import before any construction").toBe(true);
      const installation = graph.installations.find(item => item.venue === venue);
      if (!installation) throw new Error("F10 module installation observation is absent.");
      const prototype = installation.prototype;
      const read = prototype.readWorkspaceFile;
      const list = prototype.listWorkspaceDirectory;
      expect(typeof installation.originalRead === "function" && typeof installation.originalList === "function"
        && read !== installation.originalRead && list !== installation.originalList,
        "F10 pre-construction public references already identify the real installed wrappers").toBe(true);
      expect(graph.installations.every(item => typeof item.privateInspection === "function"
        && ownMethod(item.prototype, "inspectTaskWorkspace") === item.privateInspection),
        "F10 private guarded inspection helpers are not wrapped").toBe(true);
      const localInstallation = graph.installations.find(item => item.venue === "local");
      expect(localInstallation?.prototype === graph.local.LocalSandboxProvider.prototype,
        "F10 the observed local prototype is the exported class prototype").toBe(true);
      for (const item of graph.installations) Object.freeze(item.prototype);

      const record: MachineRecord = {
        protocol: graph.machineTypes.OMEGA_MACHINE_PROTOCOL, machineId: "fixture-machine", driverKind: "fixture", isolationClass: "container",
        templateId: "fixture", region: "fixture", state: "bound", desiredState: "ready", tenantId: "fixture",
        createdAtMs: 0, updatedAtMs: 0, ownershipNonce: "fixture-ownership", providerRef: "fixture-container",
      };
      const rig = processRig(graph, record); activeRig = rig;
      const source = graph.machine.createMachineExecSandboxProvider({ machine: record, dockerBinary: "fixture-docker" });
      const provider = venue === "machine" ? source : new graph.local.LocalSandboxProvider();
      const repeated = venue === "machine"
        ? graph.machine.createMachineExecSandboxProvider({ machine: record, dockerBinary: "fixture-docker" })
        : new graph.local.LocalSandboxProvider();
      if (!graph.session.supportsSessionWorkspace(source) || !graph.session.supportsSessionWorkspace(provider)) {
        throw new Error("F10 fixture requires concrete session capabilities.");
      }
      expect(Object.isFrozen(prototype) && Object.getPrototypeOf(provider) === prototype && Object.getPrototypeOf(repeated) === prototype,
        "F10 freezing the imported prototype before first construction preserves both constructions").toBe(true);
      expect(read === provider.readWorkspaceFile && list === provider.listWorkspaceDirectory && graph.installations.length === 2,
        "F10 repeated construction preserves saved method identities without reinstalling boundaries").toBe(true);
      installation.repeat();
      expect(read === prototype.readWorkspaceFile && list === prototype.listWorkspaceDirectory
        && ownMethod(prototype, "inspectTaskWorkspace") === installation.privateInspection,
        "F10 installer idempotence also preserves a frozen prototype and its private inspection helper").toBe(true);

      const sourceWorkspace = await deadline(source.createWorkspace({}));
      cleanups.push(() => source.destroyWorkspace(sourceWorkspace));
      let workspace: SandboxWorkspace = sourceWorkspace;
      if (venue === "local") {
        const temporary = await deadline(mkdtemp(path.join(os.tmpdir(), "omega-f10-"))); directories.push(temporary);
        const base = await deadline(realpath(temporary));
        workspace = await deadline(provider.createWorkspace({ baseDir: base }));
        const localWorkspace = workspace; cleanups.push(() => provider.destroyWorkspace(localWorkspace));
        // Retain the real filesystem/inode checks and force the session-proof
        // preflight, so a local read/list each traverses two complete helpers.
        const metadata = path.join(base, ".omega-session-ownership");
        await deadline(mkdir(metadata, { recursive: true }));
        await deadline(writeFile(path.join(metadata, `${workspace.id}.json`), "{}"));
        await deadline(provider.inspectSessionWorkspace(workspace));
      }
      const scope = await deadline(source.createWorkspaceTaskScope(sourceWorkspace, "load-order-fixture"));
      if (!scope.containWithAuthority) throw new Error("F10 fixture requires guarded containment.");
      const gate = barrier(); const permits: boolean[] = [];
      let scheduled: Promise<boolean> | undefined;
      let armed = true; let current = true; let settled = false; let sourceCalls = 0;
      // The retained caller record is a real source: inspectMachine reads state
      // inside guarded inspection. No injected dispatch store or private call is
      // needed. Arm only after construction and all ordinary setup are complete.
      Object.defineProperty(record, "state", { configurable: true, enumerable: true, get() {
        if (armed) {
          armed = false; sourceCalls++;
          scheduled = gate.promise.then(async () => {
            permits.push(graph.authority.dispatchAuthorityPermits());
            let readCompleted = false; let listCompleted = false;
            try {
              const result = await read.call(provider, workspace, "fixture.txt");
              readCompleted = Buffer.from(result.content).toString("utf8") === "fixture-file" && result.revision === "fixture-revision";
            } catch { /* Report only a fixed boolean, never the thrown value. */ }
            permits.push(graph.authority.dispatchAuthorityPermits());
            try {
              const result = await list.call(provider, workspace, ".");
              listCompleted = Array.isArray(result.entries) && result.entries.length === 0 && result.truncated === false;
            } catch { /* Exercise both saved operations even if the first failed. */ }
            permits.push(graph.authority.dispatchAuthorityPermits());
            return readCompleted && listCompleted;
          });
        }
        return "bound";
      } });
      rig.trace.length = 0; rig.workspaceActions.length = 0; rig.signals.length = 0;
      const held = rig.pauseInspection();
      const pending = scope.containWithAuthority(() => { if (!current) throw undefined; })
        .then(receipt => { settled = true; return receipt; });
      try {
        await deadline(held.entered);
        expect(sourceCalls === 1 && scheduled !== undefined && !settled && rig.trace.join(",") === "inspect",
          "F10 the real machine state accessor schedules work while guarded Docker inspection is held").toBe(true);
        current = false; gate.resolve();
        expect(scheduled !== undefined && await deadline(scheduled),
          "F10 public methods saved before first construction complete read and list under a live unrelated refusal").toBe(true);
        expect(!settled && permits.length === 3 && permits.every(value => value === false),
          "F10 the original decision remains live and refused before between and after both ordinary operations").toBe(true);
        const inspection = [...(process.platform === "darwin" ? ["ioreg", "sysctl"] : []), "workspace"];
        const operation = venue === "machine" ? ["inspect", "workspace"] : [...inspection, ...inspection];
        const expected = ["inspect", ...operation, ...operation];
        const actions = venue === "machine" ? ["read", "list"] : ["inspect", "read", "inspect", "list"];
        expect(rig.trace.join(",") === expected.join(",") && rig.workspaceActions.join(",") === actions.join(",") && rig.signals.length === 0,
          "F10 both saved operations complete their full ordered primitive and helper traces without filtering launches").toBe(true);
        held.release();
        const receipt = await deadline(pending);
        expect(receipt.contained === false && receipt.reason === "authority_revoked" && receipt.containment === "unknown",
          "F10 the held guarded operation still refuses without claiming containment").toBe(true);
        expect(rig.trace.join(",") === expected.join(",") && rig.workspaceActions.join(",") === actions.join(",") && rig.signals.length === 0,
          "F10 releasing refused inspection cannot dispatch its remaining helper or containment control").toBe(true);
      } finally {
        armed = false; current = false; held.release(); gate.resolve();
        await deadline(pending);
        if (scheduled) await deadline(scheduled);
      }
    }, 30_000);
}
