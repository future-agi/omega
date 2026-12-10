// A managed revision candidate's project auth process (a Python policy runs in a process of its own) is released on
// every path where the candidate is torn down without serving, kept while it serves, and stopped once when it closes.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as studioModule from "@omega/studio";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";

const auth = vi.hoisted(() => {
  const handles: { close: ReturnType<typeof vi.fn> }[] = [];
  return { handles };
});
vi.mock("./auth/project-auth.js", () => ({
  loadProjectAuth: vi.fn(async () => {
    const handle = { authenticate: () => null, close: vi.fn(async () => undefined) };
    auth.handles.push(handle);
    return handle;
  })
}));

const { prepareAgentServerRevision } = await import("./agent-server-revision.js");
const { startAgentServer } = await import("./agent-server.js");
const { loadProjectAuth } = await import("./auth/project-auth.js");

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const DEPLOYMENT = "candidate-auth-fixture";
const cleanups: Array<() => void | Promise<unknown>> = [];
// These tests pin the default-on lifecycle: the variable is unset, whatever the ambient environment holds.
beforeEach(() => { vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", undefined as unknown as string); });
afterEach(async () => {
  vi.unstubAllEnvs();
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  vi.restoreAllMocks();
  vi.mocked(loadProjectAuth).mockClear();
  auth.handles.length = 0;
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function store() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "revision-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const db = await StudioDevStore.open({ location });
  cleanups.push(() => db.close());
  const old = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "old-process", incarnation: "old-boot" };
  db.revisionOwnership.register(old, 300_000);
  db.revisionOwnership.activate(old, 0, 1);
  return { location, db };
}

async function candidate(location: string, revision = 1) {
  const prepared = prepareAgentServerRevision({
    projectPath: FIXTURE, storePath: location, host: "127.0.0.1", port: 0, token: "fixture-only-auth-bearer", graceMs: 1_000,
    env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: String(revision) }
  });
  cleanups.push(() => prepared.close());
  const ready = await prepared.ready();
  const runtime = ready.runtime!;
  return { prepared, activate: (generation: number) => prepared.activate({ operationId: `cutover-${runtime.incarnation}`, runtime, expectedAdmissionGeneration: generation }) };
}

const closes = (index: number) => auth.handles[index]!.close.mock.calls.length;

describe("a managed revision candidate's project auth process", () => {
  it("is stopped once for a candidate removed before activation (default-on: it loads with the staged code at ready)", async () => {
    const { location } = await store();
    const c = await candidate(location);
    expect(auth.handles).toHaveLength(1); // staged: the project's code, auth included, loads and parks before admission
    await c.prepared.close();
    await c.prepared.close();
    expect(loadProjectAuth).toHaveBeenCalledTimes(1);
    expect(closes(0)).toBe(1);
  });

  it("is stopped once when the candidate is removed while its activation is starting", async () => {
    const { location } = await store();
    const c = await candidate(location);
    const entered = deferred(), release = deferred();
    const start = studioModule.startStudioServer; // default-on: the code loaded at ready, so Studio's own startup is the held point
    vi.spyOn(studioModule, "startStudioServer").mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return start(...args);
    });
    const activation = c.activate(1);
    void activation.catch(() => undefined);
    let closing: Promise<void> | undefined;
    try {
      await entered.promise;
      expect(auth.handles).toHaveLength(1);
      closing = c.prepared.close();
      release.resolve();
      await activation.catch(() => undefined);
      await closing;
    } finally { release.resolve(); await closing; }
    await c.prepared.close();
    expect(closes(0)).toBe(1);
  });

  it("is stopped once when startup fails after it started", async () => {
    const { location } = await store();
    const c = await candidate(location);
    vi.spyOn(studioModule, "startStudioServer").mockRejectedValue(new Error("Fixture startup failure"));
    await expect(c.activate(1)).rejects.toMatchObject({ message: "Admission committed but not serving" });
    expect(auth.handles).toHaveLength(1);
    expect(closes(0)).toBe(1);
    await c.prepared.close();
    expect(closes(0)).toBe(1);
  });

  it("is stopped once when the candidate loses admission before it is serving", async () => {
    const { location, db } = await store();
    const c = await candidate(location);
    const start = studioModule.startStudioServer;
    vi.spyOn(studioModule, "startStudioServer").mockImplementation(async (...args) => {
      // Another boot takes admission while this one is still starting: it must not serve.
      const rival = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "rival-process", incarnation: "rival-boot" };
      db.revisionOwnership.register(rival, 300_000);
      db.revisionOwnership.activate(rival, 2, 1);
      return start(...args);
    });
    await expect(c.activate(1)).rejects.toMatchObject({ message: "Admission committed but not serving" });
    expect(auth.handles).toHaveLength(1);
    expect(closes(0)).toBe(1);
    await c.prepared.close();
    expect(closes(0)).toBe(1);
  });

  it("is kept while the candidate serves, and the replaced revision's is stopped exactly once", async () => {
    const { location } = await store();
    const first = await candidate(location);
    await first.activate(1);
    expect(auth.handles).toHaveLength(1);
    const second = await candidate(location, 2);
    await second.activate(2);
    expect(auth.handles).toHaveLength(2);
    expect(closes(0)).toBe(0);
    expect(closes(1)).toBe(0);
    await Promise.all([first.prepared.close(), first.prepared.close()]);
    await first.prepared.close();
    expect(closes(0)).toBe(1);
    expect(closes(1)).toBe(0);
  });
});

// handle.close() drains, then shuts the run notices down, before it closes the rest: if either throws, the project auth
// process is still stopped (once), close() still rejects with that error, and a second close() stops nothing again.
describe("an agent server's project auth process on a close that throws", () => {
  async function serve() {
    const { location } = await store();
    const open = StudioDevStore.open;
    let devStore: StudioDevStore | undefined;
    vi.spyOn(StudioDevStore, "open").mockImplementation(async (...args) => (devStore = await open.apply(StudioDevStore, args)));
    const server = await startAgentServer({ projectPath: FIXTURE, storePath: location, host: "127.0.0.1", port: 0, token: "fixture-only-auth-bearer", graceMs: 1_000 });
    // A close that rejects may leave the worker running: stop it so the fixture exits.
    cleanups.push(() => server.worker.close().catch(() => undefined));
    expect(auth.handles).toHaveLength(1);
    return { server, devStore: devStore! };
  }

  it("is stopped once when drain() rejects", async () => {
    const { server } = await serve();
    const failure = new Error("Fixture drain failure");
    vi.spyOn(server.worker, "inFlight", "get").mockImplementation(() => { throw failure; });
    await expect(server.close()).rejects.toBe(failure);
    expect(closes(0)).toBe(1);
    await expect(server.close()).rejects.toBe(failure);
    expect(closes(0)).toBe(1);
  });

  it("is stopped once when the run notices shutdown throws", async () => {
    const { server, devStore } = await serve();
    const failure = new Error("Fixture notices shutdown failure");
    vi.spyOn(devStore.notices, "shutdown").mockImplementation(() => { throw failure; });
    await expect(server.close()).rejects.toBe(failure);
    expect(closes(0)).toBe(1);
    await expect(server.close()).rejects.toBe(failure);
    expect(closes(0)).toBe(1);
  });
});
