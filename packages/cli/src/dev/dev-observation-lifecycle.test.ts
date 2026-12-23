import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import type { ObservationIO, ObservationMetadata } from "./dev-observation.js";
import type { StudioDevArgs } from "./dev-command.js";
import type { StudioWorkerHostOptions } from "@omega/studio";

const m = vi.hoisted(() => ({
  start: vi.fn(), open: vi.fn(), listen: vi.fn(), watch: vi.fn(), key: vi.fn(), prepare: vi.fn(),
  workerClose: vi.fn(), storeClose: vi.fn(), serverClose: vi.fn(), watcherClose: vi.fn(),
  imports: 0, events: [] as string[], subscriber: undefined as undefined | ((r: { event: { kind: string } }) => void),
  change: undefined as undefined | ((files: readonly string[]) => Promise<void>), reload: vi.fn()
}));
vi.mock("@omega/studio", async (original) => ({
  ...await original<typeof import("@omega/studio")>(),
  StudioWorkerHost: { start: m.start }, StudioDevStore: { open: m.open }, LegacyStudioRuns: { find: () => undefined },
  startStudioServer: m.listen, watchStudioProject: m.watch
}));
vi.mock("./dev-key.js", () => ({ projectStudioKey: m.key, ensureOmegaIgnored: () => "kept-covers-all" }));
vi.mock("./dev-port.js", () => ({ DEFAULT_STUDIO_PORT: 4191, startOnFreePort: (_choice: unknown, start: (p: number) => unknown) => start(4191), exactPortProblem: () => undefined }));
vi.mock("./dev-observation.js", () => {
  m.imports++;
  class ObservationError extends Error { constructor(readonly code: string) { super(code); } }
  return { ObservationError, observationError: (error: unknown, code = "OBS_TRANSPORT_REFUSED") => error instanceof ObservationError ? error : new ObservationError(code), prepareDevObservation: m.prepare };
});
import { startStudioDev } from "./dev-start.js";

const tuple = { socketPath: "/operator-private/control.sock", operatorPid: 321, attemptId: "a".repeat(64), observerSha256: "b".repeat(64) };
const args = (observed = true): StudioDevArgs => ({ projectPath: process.cwd(), host: "127.0.0.1", open: false, newKey: false,
  storePath: "/not-opened/store.sqlite", legacyStorePath: "/not-opened/legacy.json", disabledRouteGroups: [], allowOrigins: [], reload: "restart", contentLane: "off", ...(observed ? { operatorObservation: tuple } : {}) });
function fakeObservation() {
  let failure: Error & { code: string } | undefined; let shutdown: (() => void) | undefined;
  const fail = (_error: unknown, code = "OBS_TRANSPORT_REFUSED") => {
    failure ??= Object.assign(new Error(code), { code }); process.exitCode = 1; queueMicrotask(() => shutdown?.()); return failure;
  };
  return {
    projectRoot: process.cwd(),
    options: { attemptId: tuple.attemptId, observerSha256: tuple.observerSha256, executableSha256: "d".repeat(64), operatorIdentity: {}, connect: vi.fn(), onObservation: vi.fn(), onFailure: (error: Error) => { fail(error); } },
    fail, get failure() { return failure; }, assertHealthy: () => { if (failure !== undefined) throw failure; },
    setShutdown: (fn: () => void) => { shutdown = fn; if (failure !== undefined) queueMicrotask(fn); },
    cancelPending: vi.fn(), close: vi.fn(async () => { m.events.push("clients"); if (failure !== undefined) throw failure; })
  };
}
// Real observation ownership with read-only OS fakes: no worker, socket, key or file is opened.
async function retainedObservation() {
  const actual = await vi.importActual<typeof import("./dev-observation.js")>("./dev-observation.js");
  const meta = (p: string): ObservationMetadata => {
    const socket = p === tuple.socketPath, file = p.endsWith("/exe");
    return { dev: 1, ino: socket ? 2 : file ? 3 : 1, uid: p === "/" || p === "/proc" ? 0 : 1000,
      mode: socket ? 0o140600 : file ? 0o100500 : 0o40700, nlink: 1, size: 1, mtimeMs: 1, ctimeMs: 1,
      isDirectory: () => !socket && !file, isFile: () => file, isSocket: () => socket, isSymbolicLink: () => false };
  };
  const io: ObservationIO = {
    platform: "linux", pid: 10, ppid: 2, uid: 1000, cwd: "/workspace", now: () => performance.now(),
    setExitCode: (code) => { process.exitCode = code; }, procType: async () => 0x9fa0, lstat: async (p) => meta(p),
    open: async (p) => {
      const pid = p.split("/")[2];
      const text = p.endsWith("/stat") ? `${pid} (fixture) S 2 ${"0 ".repeat(17)}123 0\n`
        : p.endsWith("/status") ? `Pid:\t${pid}\nPPid:\t2\nUid:\t1000\t1000\t1000\t1000\n`
        : p.endsWith("/boot_id") ? "12345678-1234-1234-1234-123456789abc\n" : "x";
      const bytes = Buffer.from(text);
      return { fd: 41, stat: async () => meta(p), close: async () => undefined,
        read: async (buffer, offset, length, position) => { const n = Math.min(length, Math.max(0, bytes.length - position)); bytes.copy(buffer, offset, position, position + n); return { bytesRead: n }; } };
    },
    socket: () => { throw new Error("invalid request must refuse before socket creation"); }
  };
  return actual.prepareDevObservation(tuple, "/project", io);
}
let observation: ReturnType<typeof fakeObservation>;
const worker = () => ({ project: { entries: [] }, moduleStore: () => undefined, close: m.workerClose, reload: m.reload,
  tracing: () => "off", subscribe: (fn: typeof m.subscriber) => { m.subscriber = fn; return () => { m.events.push("unsubscribe"); }; } });
beforeEach(() => {
  vi.clearAllMocks(); m.events.length = 0; m.subscriber = undefined; m.change = undefined; process.exitCode = 0;
  observation = fakeObservation(); m.prepare.mockResolvedValue(observation); m.start.mockResolvedValue(worker());
  m.workerClose.mockImplementation(async () => { m.events.push("worker"); });
  m.storeClose.mockImplementation(async () => { m.events.push("store"); });
  m.serverClose.mockImplementation(async () => { m.events.push("server"); });
  m.watcherClose.mockImplementation(() => { m.events.push("watcher"); });
  m.reload.mockResolvedValue(undefined); m.open.mockResolvedValue({ close: m.storeClose });
  m.listen.mockResolvedValue({ close: m.serverClose, port: 4191 }); m.key.mockReturnValue({ key: "unused-test-label", origin: "existing" });
  m.watch.mockImplementation((o: { onChange: typeof m.change }) => { m.change = o.onChange; return { close: m.watcherClose }; });
});
afterEach(() => { process.exitCode = 0; vi.restoreAllMocks(); });

describe("observed dev lifecycle", () => {
  it("leaves a second stop signal to the system while a start has not finished", async () => {
    const before = process.listeners("SIGINT");
    let finish!: (host: ReturnType<typeof worker>) => void;
    m.start.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const starting = startStudioDev(args()).catch((error: unknown) => error);
    await vi.waitFor(() => expect(m.start).toHaveBeenCalled());
    const [stop] = process.listeners("SIGINT").filter((listener) => !before.includes(listener)); expect(stop).toBeTypeOf("function");
    process.emit("SIGINT");
    await vi.waitFor(() => expect(process.listeners("SIGINT")).toEqual(before));
    expect(m.workerClose).not.toHaveBeenCalled(); finish(worker()); await starting; expect(m.workerClose).toHaveBeenCalled();
  });

  it("observation-absent-preserves-start-options", async () => {
    const imports = m.imports;
    for (const inspect of [undefined, 0, 9229]) {
      const a = { ...args(false), ...(inspect === undefined ? {} : { inspectPort: inspect }) };
      const handle = await startStudioDev(a);
      const actual = m.start.mock.calls.at(-1)![0] as StudioWorkerHostOptions;
      const expected = { target: { kind: "project", path: a.projectPath }, root: a.projectPath, reload: a.reload,
        ...(inspect === undefined ? {} : { inspectPort: inspect }), contentLane: false, modelRefusal: expect.any(Function) };
      expect(Reflect.ownKeys(actual)).toEqual(Reflect.ownKeys(expected)); expect(actual).toStrictEqual(expected);
      expect(Object.hasOwn(actual, "observation")).toBe(false); await handle.close();
    }
    expect(m.prepare).not.toHaveBeenCalled(); expect(m.imports).toBe(imports);
    expect(observation.cancelPending).not.toHaveBeenCalled(); expect(observation.close).not.toHaveBeenCalled();
  });

  it("observation-operator-unreachable-no-fallback", async () => {
    const { ObservationError } = await import("./dev-observation.js");
    m.prepare.mockRejectedValueOnce(new ObservationError("OBS_OPERATOR_UNREACHABLE"));
    await expect(startStudioDev(args())).rejects.toThrow(/^OBS_OPERATOR_UNREACHABLE$/); expect(process.exitCode).toBe(1);
    expect(m.start).not.toHaveBeenCalled(); expect(m.open).not.toHaveBeenCalled(); expect(m.listen).not.toHaveBeenCalled();
    process.exitCode = 0;
    const handle = await startStudioDev(args()); expect(m.start).toHaveBeenCalledTimes(1);
    expect(m.start.mock.calls[0]![0].observation).toBe(observation.options);
    m.reload.mockRejectedValueOnce(new Error("private-connect-error")); await m.change!(["changed.ts"]).catch(() => undefined);
    await expect(handle.wait).rejects.toThrow(/^OBS_/); await expect(handle.close()).rejects.toThrow(/^OBS_/);
    expect(process.exitCode).toBe(1); expect(m.start).toHaveBeenCalledTimes(1);
  });

  it("observation-sticky-failure-closes-dev", async () => {
    // Before host handle materialization: no post-worker store/listen work.
    m.start.mockImplementationOnce(async () => { observation.options.onFailure(new Error("private pre-start")); return worker(); });
    await expect(startStudioDev(args())).rejects.toThrow(/^OBS_/);
    expect(m.workerClose).toHaveBeenCalled(); expect(m.open).not.toHaveBeenCalled(); expect(m.listen).not.toHaveBeenCalled();
    // Opaque initial PREENTRY failure has no carrier callback or host handle: map, never inspect its message.
    observation = fakeObservation(); m.prepare.mockResolvedValue(observation);
    m.start.mockRejectedValueOnce(new Error("private preentry stderr"));
    await expect(startStudioDev(args())).rejects.toThrow(/^OBS_TRANSPORT_REFUSED$/); expect(m.open).not.toHaveBeenCalled();
    // Failure while a store open is suspended must close its late handle and never listen.
    observation = fakeObservation(); m.prepare.mockResolvedValue(observation); m.events.length = 0;
    m.open.mockImplementationOnce(async () => { observation.options.onFailure(new Error("private during-store")); return { close: m.storeClose }; });
    await expect(startStudioDev(args())).rejects.toThrow(/^OBS_/); expect(m.events).toContain("store"); expect(m.listen).not.toHaveBeenCalled();
    // PREENTRY reload can fail before a carrier callback; independent subscription is mandatory even without print.
    observation = fakeObservation(); m.prepare.mockResolvedValue(observation); m.events.length = 0;
    const handle = await startStudioDev(args()); m.subscriber!({ event: { kind: "studio.worker.failed" } });
    await expect(handle.wait).rejects.toThrow(/^OBS_/); await expect(handle.close()).rejects.toThrow(/^OBS_/);
    expect(process.exitCode).toBe(1); expect(m.events).toEqual(expect.arrayContaining(["watcher", "server", "worker", "store", "clients"]));
    // Every cleanup attempted despite each prior failure; close is a stable promise.
    observation = fakeObservation(); m.prepare.mockResolvedValue(observation); m.events.length = 0; process.exitCode = 0;
    const failing = await startStudioDev(args());
    m.watcherClose.mockImplementationOnce(() => { m.events.push("watcher"); throw new Error("private watch-close"); });
    m.serverClose.mockImplementationOnce(async () => { m.events.push("server"); throw new Error("private server-close"); });
    m.workerClose.mockImplementationOnce(async () => { m.events.push("worker"); throw new Error("private worker-close"); });
    m.storeClose.mockImplementationOnce(async () => { m.events.push("store"); throw new Error("private store-close"); });
    const close = failing.close(); expect(failing.close()).toBe(close); await expect(close).rejects.toThrow(/^OBS_/); await expect(failing.wait).rejects.toThrow(/^OBS_/);
    expect(m.events).toEqual(expect.arrayContaining(["watcher", "server", "worker", "store", "clients"])); expect(process.exitCode).toBe(1);
    // Positive clean joins resolve both paths and retain exit zero.
    observation = fakeObservation(); m.prepare.mockResolvedValue(observation); process.exitCode = 0;
    const good = await startStudioDev(args()); await good.close(); await good.wait; expect(process.exitCode).toBe(0);
    // Programmatic orphan/undefined/extra tuple must not downgrade into default mode.
    for (const bad of [undefined, {}, { ...tuple, extra: true }]) {
      const before = m.start.mock.calls.length;
      await expect(startStudioDev({ ...args(false), operatorObservation: bad } as StudioDevArgs)).rejects.toThrow("OBS_OPTIONS_REFUSED");
      expect(m.start.mock.calls.length).toBe(before);
    }
  });

  it("observation-prelisten-failure-during-controls-open", async () => {
    let release!: () => void, entered!: () => void;
    const controlsOpened = new Promise<void>((resolve) => { entered = resolve; });
    const controlsGate = new Promise<void>((resolve) => { release = resolve; });
    const actualListen = vi.fn();
    m.listen.mockImplementationOnce(async (options: { beforeListen?: () => void }) => {
      entered(); await controlsGate;
      options.beforeListen?.(); actualListen(); return { close: m.serverClose, port: 4191 };
    });
    const startup = startStudioDev(args()); const result = startup.catch((error: unknown) => error);
    await controlsOpened; observation.options.onFailure(new Error("synthetic control suspension failure")); release();
    expect(await result).toMatchObject({ code: "OBS_TRANSPORT_REFUSED" });
    expect(actualListen).not.toHaveBeenCalled(); expect(m.workerClose).toHaveBeenCalled(); expect(m.storeClose).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    // The real server's controls suspension and cleanup are covered in server-before-listen.test.ts.
  });

  it("observation-startup-and-post-start-refusal-await-retained-child", async () => {
    for (const phase of ["initial", "post-start", "post-start-close-error"] as const) {
      process.exitCode = 0;
      const real = await retainedObservation(); m.prepare.mockResolvedValue(real);
      const child = Object.assign(new EventEmitter(), { pid: 30, exitCode: null, signalCode: null, killed: false,
        kill: vi.fn(() => { child.killed = true; return true; }) });
      const retained = child as unknown as ChildProcess;
      // Exercise actual connect-entry retention before a rejected bootstrap, not a fake join implementation.
      const refuseBinding = () => real.options.connect(retained, {} as Parameters<typeof real.options.connect>[1]);
      let handle: Awaited<ReturnType<typeof startStudioDev>> | undefined;
      let completion: Promise<unknown>;
      if (phase === "initial") {
        m.start.mockImplementationOnce(async () => { await refuseBinding(); return worker(); });
        completion = startStudioDev(args()).catch((error: unknown) => error);
      } else {
        handle = await startStudioDev(args());
        if (phase === "post-start-close-error") m.workerClose.mockRejectedValueOnce(new Error("synthetic worker cleanup error"));
        await refuseBinding().catch(() => undefined);
        completion = handle.wait.catch((error: unknown) => error);
      }
      let settled = false; const result = completion.finally(() => { settled = true; });
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(child.kill).toHaveBeenCalledWith("SIGKILL"); expect(settled).toBe(false);
        child.emit("exit", null, "SIGKILL");
        await new Promise<void>((resolve) => setImmediate(resolve)); expect(settled).toBe(false);
      } finally { child.emit("close", null, "SIGKILL"); }
      expect(await result).toMatchObject({ code: expect.stringMatching(/^OBS_/) }); expect(process.exitCode).toBe(1);
      if (handle !== undefined) await expect(handle.close()).rejects.toThrow(/^OBS_/);
      expect(child.listenerCount("close")).toBe(0);
    }
  });

  it("observation-preentry-remains-unchanged", async () => {
    // Regression exercises the existing guard directly; no fork/import of project code, helpers, keys or sockets.
    // The carrier lives in @omega/studio source and is not a public export. A computed absolute path keeps this
    // cross-package regression out of the CLI tsc program (TS6059 rootDir) while vitest still transforms the .ts module.
    type PreentryPlan = { verifyStartup(startup: { readonly execArgv: readonly string[]; readonly nodeOptions: string | null }): void };
    const carrierPath = fileURLToPath(new URL("../../../studio/src/worker/observation-carrier.ts", import.meta.url));
    const { prepareObservation } = (await import(carrierPath)) as { prepareObservation: (options: Record<string, unknown>) => PreentryPlan };
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      const plan = prepareObservation({ generation: 1, attemptId: tuple.attemptId, observerSha256: tuple.observerSha256, executableSha256: "d".repeat(64),
        operatorIdentity: { role: "operator", pid: 321, ppid: 2, osBirth: "test-birth", generation: 0, executableSha256: "e".repeat(64) },
        connect: async () => { throw new Error("not reached"); }, onObservation: () => undefined, onFailure: () => undefined });
      expect(() => plan.verifyStartup({ execArgv: ["--no-warnings", "--inspect=127.0.0.1:0", "--conditions=test"], nodeOptions: "" })).not.toThrow();
      for (const execArgv of [["--import", "private-module"], ["--require=private-module"], ["--loader=private-loader"], ["--inspect=0.0.0.0:9229"]])
        expect(() => plan.verifyStartup({ execArgv, nodeOptions: "" })).toThrow();
      for (const nodeOptions of [null, " ", "--no-warnings", "--require=private-module"]) expect(() => plan.verifyStartup({ execArgv: [], nodeOptions })).toThrow();
    } finally { Object.defineProperty(process, "platform", descriptor); }
  });
});
