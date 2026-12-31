// Both existing startup paths, with worker/store/server/command fakes only. No deployment, sockets or keys.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioDevArgs } from "./dev-command.js";

const m = vi.hoisted(() => ({ start: vi.fn(), open: vi.fn(), listen: vi.fn(), key: vi.fn(), prepare: vi.fn(), command: vi.fn() }));
vi.mock("@omega/studio", async (original) => ({
  ...await original<typeof import("@omega/studio")>(),
  StudioWorkerHost: { start: m.start }, StudioDevStore: { open: m.open }, LegacyStudioRuns: { find: () => undefined },
  startStudioServer: m.listen, discoverStudioProject: () => ({ root: process.cwd(), declarations: [] })
}));
vi.mock("./dev-key.js", () => ({ projectStudioKey: m.key, ensureOmegaIgnored: () => "kept-covers-all" }));
vi.mock("./dev-open.js", () => ({ removeStaleStudioOpenPage: vi.fn() }));
vi.mock("./dev-port.js", () => ({ DEFAULT_STUDIO_PORT: 4191,
  startOnFreePort: (_choice: unknown, start: (port: number) => unknown) => start(4191), exactPortProblem: () => undefined }));
vi.mock("./dev-observation.js", () => {
  class ObservationError extends Error { constructor(readonly code: string) { super(code); } }
  return { ObservationError, observationError: (_error: unknown, code = "OBS_TRANSPORT_REFUSED") => new ObservationError(code), prepareDevObservation: m.prepare };
});
vi.mock("../deploy-command.js", async (original) => ({ ...await original<typeof import("../deploy-command.js")>(), deployCommand: m.command }));
import { startStudioDev } from "./dev-start.js";

type Event = { phase: string } | { url: string };
type Adapter = (emit: (event: Event) => void) => Promise<number>;
const tuple = { socketPath: "/unit-fixture/control.sock", operatorPid: 321, attemptId: "a".repeat(64), observerSha256: "b".repeat(64) };
const args = (observed: boolean): StudioDevArgs => ({
  projectPath: process.cwd(), host: "127.0.0.1", open: false, newKey: false, reload: "off", contentLane: "off",
  storePath: "/not-opened/store.sqlite", legacyStorePath: "/not-opened/legacy.json", disabledRouteGroups: [], allowOrigins: [],
  ...(observed ? { operatorObservation: tuple } : {})
});
const observedRoot = "/unit-fixture/observed-project";
const handles: Array<Awaited<ReturnType<typeof startStudioDev>>> = [];
const oldExit = process.exitCode;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OMEGA_STUDIO_DEPLOY_CONTROL_PLANE", undefined);
  vi.stubEnv("OMEGA_CONTROL_PLANE_TOKEN", undefined);
  const close = async () => undefined;
  m.start.mockResolvedValue({ project: { source: "manifest", entries: [{ body: { fixture: {} } }] },
    moduleStore: () => undefined, close, tracing: () => "off", subscribe: () => () => undefined });
  m.open.mockResolvedValue({ close });
  m.listen.mockResolvedValue({ close, port: 4191 });
  m.key.mockReturnValue({ key: "unused-unit-key", origin: "existing" });
  m.prepare.mockResolvedValue({ projectRoot: observedRoot, options: {}, failure: undefined,
    assertHealthy: () => undefined, setShutdown: () => undefined, cancelPending: () => undefined, close,
    fail: (_error: unknown, code: string) => Object.assign(new Error(code), { code }) });
  m.command.mockImplementation(async (_args, io) => {
    io.print("synthetic-private-token /unit-private/key");
    io.printError("synthetic-private-diagnostic");
    io.onDeploy?.({ phase: "building" });
    io.onDeploy?.({ url: "http://127.0.0.1:4231" });
    return 0;
  });
});
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  process.exitCode = oldExit;
  vi.unstubAllEnvs();
});

describe("dev startup binds project Deploy to trusted roots", () => {
  it.each([false, true])("supplies a fixed-root local-only adapter in existing startup (observed=%s)", async (observed) => {
    const handle = await startStudioDev(args(observed)); handles.push(handle);
    const options = m.listen.mock.calls[0]![0] as { deploy?: Adapter };
    expect(typeof options.deploy).toBe("function");
    expect(m.command).not.toHaveBeenCalled();
    const events: Event[] = [];
    expect(await options.deploy!((event) => events.push(event))).toBe(0);
    expect(m.command.mock.calls[0]![0]).toEqual(["--local-docker", "--project", observed ? observedRoot : process.cwd()]);
    expect(events).toEqual([{ phase: "building" }, { url: "http://127.0.0.1:4231" }]);
    expect(JSON.stringify(events)).not.toMatch(/synthetic-private|unit-private/);
    expect(m.command.mock.calls[0]![1].env).toBe(process.env);
  });

  it("writes the deploy's error lines to the terminal running omega dev, and none to the browser's events", async () => {
    const written: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; });
    try {
      const handle = await startStudioDev(args(false)); handles.push(handle);
      const options = m.listen.mock.calls[0]![0] as { deploy?: Adapter };
      const events: Event[] = [];
      await options.deploy!((event) => events.push(event));
      expect(written.filter((line) => line.startsWith("Studio Deploy: "))).toEqual(["Studio Deploy: synthetic-private-diagnostic\n"]);
      expect(written.join("")).not.toContain("synthetic-private-token");
      expect(JSON.stringify(events)).not.toMatch(/synthetic-private|unit-private/);
    } finally { write.mockRestore(); }
  });

  it("keeps an observed session's deploy error lines out of its stderr", async () => {
    const written: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; });
    try {
      const handle = await startStudioDev(args(true)); handles.push(handle);
      const options = m.listen.mock.calls[0]![0] as { deploy?: Adapter };
      await options.deploy!(() => undefined);
      expect(written.join("")).not.toContain("synthetic-private");
    } finally { write.mockRestore(); }
  });

  it.each([false, true])("passes no terminal to the deploy: isTty is false, so a Studio deploy never prompts (observed=%s)", async (observed) => {
    const handle = await startStudioDev(args(observed)); handles.push(handle);
    const options = m.listen.mock.calls[0]![0] as { deploy?: Adapter };
    await options.deploy!(() => undefined);
    expect(m.command).toHaveBeenCalledTimes(1);
    const io = m.command.mock.calls[0]![1] as Record<string, unknown>;
    expect(io.isTty).toBe(false);
    expect(Object.hasOwn(io, "isTty")).toBe(true);
    expect(io.confirm).toBeUndefined();
    expect(io.ask).toBeUndefined();
  });

  it.each([false, true])("looks for Docker before a deploy, and when the panel asks (observed=%s)", async (observed) => {
    vi.stubEnv("OMEGA_DOCKER_BIN", "/unit-fixture/no-docker-here");
    const handle = await startStudioDev(args(observed)); handles.push(handle);
    const options = m.listen.mock.calls[0]![0] as { deploy?: Adapter; deployRefusal?: () => unknown };
    expect(options.deployRefusal!()).toBe("docker_missing");
    await options.deploy!(() => undefined);
    const io = m.command.mock.calls[0]![1] as { dockerMissing: () => boolean };
    expect(io.dockerMissing()).toBe(true);
    // Installed since: both see it without a restart.
    vi.stubEnv("OMEGA_DOCKER_BIN", process.execPath);
    expect(options.deployRefusal!()).toBeUndefined();
    expect(io.dockerMissing()).toBe(false);
  });

  it.each([false, true])("workflow-only startup never deploys an unrelated cwd manifest (observed=%s)", async (observed) => {
    const handle = await startStudioDev({ ...args(observed), workflowPath: "/unit-fixture/entry.js" }); handles.push(handle);
    expect(m.listen.mock.calls[0]![0].deploy).toBeUndefined();
    expect(m.command).not.toHaveBeenCalled();
  });
});

// Row51: configuration is parent-owned, never the project's worker environment.
describe("fixed remote Studio deployment", () => {
  it.each([false, true])("captures remote authority before startup awaits and isolates worker env (observed=%s)", async (observed) => {
    vi.stubEnv("OMEGA_STUDIO_DEPLOY_CONTROL_PLANE", "https://cp.example/omega/api");
    vi.stubEnv("OMEGA_CONTROL_PLANE_TOKEN", "row51-synthetic-management");
    const pending = startStudioDev(args(observed));
    process.env.OMEGA_STUDIO_DEPLOY_CONTROL_PLANE = "https://changed.example";
    process.env.OMEGA_CONTROL_PLANE_TOKEN = "row51-synthetic-changed";
    const handle = await pending; handles.push(handle);
    const workerEnv = m.start.mock.calls[0]![0].env;
    expect(workerEnv).toBeDefined();
    expect(workerEnv.OMEGA_CONTROL_PLANE_TOKEN).toBeUndefined();
    expect(workerEnv.OMEGA_STUDIO_DEPLOY_CONTROL_PLANE).toBeUndefined();
    expect(Object.isFrozen(workerEnv)).toBe(true);
    const options = m.listen.mock.calls[0]![0];
    expect(options.deployTarget).toBe("self-hosted");
    expect(options.deployRefusal).toBeUndefined();
    await options.deploy(() => undefined);
    expect(m.command.mock.calls[0]![0]).toEqual(["--control-plane", "https://cp.example/omega/api", "--project", observed ? observedRoot : process.cwd()]);
    expect(m.command.mock.calls[0]![1].env.OMEGA_CONTROL_PLANE_TOKEN).toBe("row51-synthetic-management");
    expect(process.env.OMEGA_CONTROL_PLANE_TOKEN).toBe("row51-synthetic-changed");
  });
  it("the remote deploy passes isTty false too", async () => {
    vi.stubEnv("OMEGA_STUDIO_DEPLOY_CONTROL_PLANE", "https://cp.example/omega/api");
    vi.stubEnv("OMEGA_CONTROL_PLANE_TOKEN", "row51-synthetic-management");
    const handle = await startStudioDev(args(false)); handles.push(handle);
    await (m.listen.mock.calls[0]![0] as { deploy: Adapter }).deploy(() => undefined);
    expect((m.command.mock.calls[0]![1] as { isTty?: boolean }).isTty).toBe(false);
  });
  it.each(["http://remote.example", "https://futureagi.com", "https://row51-private@cp.example", ""])
  ("refuses invalid remote configuration without starting locally: %s", async (target) => {
    vi.stubEnv("OMEGA_STUDIO_DEPLOY_CONTROL_PLANE", target);
    vi.stubEnv("OMEGA_CONTROL_PLANE_TOKEN", "row51-synthetic-management");
    await expect(startStudioDev(args(false))).rejects.toThrow("Studio deployment configuration is invalid.");
    expect(m.start).not.toHaveBeenCalled();
    expect(m.command).not.toHaveBeenCalled();
  });
  it("refuses missing management auth without leaking configuration", async () => {
    vi.stubEnv("OMEGA_STUDIO_DEPLOY_CONTROL_PLANE", "https://cp.example");
    await expect(startStudioDev(args(false))).rejects.toThrow("Studio deployment configuration is invalid.");
    expect(m.start).not.toHaveBeenCalled();
  });
  it("keeps observed option refusal ahead of remote configuration validation", async () => {
    vi.stubEnv("OMEGA_STUDIO_DEPLOY_CONTROL_PLANE", "bad");
    await expect(startStudioDev({ ...args(true), operatorObservation: undefined } as unknown as StudioDevArgs)).rejects.toThrow("OBS_OPTIONS_REFUSED");
  });
});
