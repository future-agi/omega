// Cloud-only behavioral specifications: real CLI, SQLite and HTTP, no Docker or paid providers.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintServeToken, serveTokenDigest } from "@omega/agent-server";
import type { AgentWorkflow } from "@omega/core";
import { StudioDevStore, StudioWorkerHost } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SERVE_FLAGS, serveCommand, type ServeCommandIo } from "./serve-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../.omega", import.meta.url));
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
// Explicit BASE driver: omit unsupported managed flags, exercising the predecessor's eager path.
// Once the selector exists, the same assertions drive its real flags, never an unknown-option RED.
function command(args: string[], managed: string[], io: ServeCommandIo) {
  return serveCommand([...args, ...(SERVE_FLAGS.some(flag => flag.names.includes("--revision-mode")) ? managed : [])], io);
}
function snapshot(store: StudioDevStore) {
  return {
    rows: ["running", "queued"].map(id => ({ row: store.index.get(id), events: store.events.list(id),
      policy: store.policies.get(id), notices: store.notices.forRun(id) })),
    admission: store.sqlite.prepare("SELECT * FROM studio_admission").all(),
    leases: store.sqlite.prepare("SELECT * FROM studio_runtime_leases").all()
  };
}
async function fixture(seed = false) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "serve-revision-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location: storePath });
  cleanups.push(() => store.close());
  if (seed) {
    const workflow: AgentWorkflow = { id: "sentinel", name: "Sentinel", nodes: [{ id: "input", kind: "input" }], edges: [] };
    const at = new Date().toISOString();
    const start = (id: string) => ({ id, workflowId: workflow.id, executionId: id, traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      createdAt: at, startedAt: at, workflow, input: { input: {} }, steps: [], checkpoints: [] });
    const owner = { pid: process.pid, server: "not-registered-here", attempt: "old-attempt" };
    store.index.start(start("running"), owner);
    store.events.append("running", owner.attempt, { kind: "workflow.started" });
    store.index.queue(start("queued"));
    store.policies.set({ runId: "queued", createdAt: at, queuedBy: owner, afterSeconds: 3600 });
  }
  const token = mintServeToken(), digest = serveTokenDigest(token);
  vi.stubEnv("OMEGA_SERVE_TOKEN", digest);
  vi.stubEnv("OMEGA_DEPLOY_NAME", "serve-revision-fixture");
  vi.stubEnv("OMEGA_DEPLOY_REVISION", "2");
  // Managed control authenticates with its own per-revision credential, never the serve token.
  const controlCredential = `revision-control-${randomBytes(32).toString("base64url")}`;
  vi.stubEnv("OMEGA_REVISION_CONTROL_DIGEST", serveTokenDigest(controlCredential));
  const port = await freePort(), controlPort = await freePort();
  const args = ["--project", FIXTURE, "--port", String(port), "--store", storePath, "--grace-ms", "0"];
  const managed = ["--revision-mode", "candidate", "--revision-control-port", String(controlPort)];
  const lines: string[] = [], errors: string[] = [];
  const stop = new AbortController(), started = deferred();
  const io = { print: (line: string) => {
    lines.push(line);
    if (/prepared|Omega agent server:/.test(line)) started.resolve();
  }, printError: (line: string) => errors.push(line), stop: stop.signal };
  const launch = (mode = managed) => {
    const running = command(args, mode, io);
    void running.catch(() => undefined);
    cleanups.push(async () => { stop.abort(); await running; });
    return running;
  };
  const auth = { authorization: `Bearer ${token}` }, controlAuth = { authorization: `Bearer ${controlCredential}` };
  return { store, storePath, args, managed, io, launch, lines, errors, stop, started, port, controlPort, token, digest, auth, controlAuth,
    url: `http://127.0.0.1:${port}`, control: `http://127.0.0.1:${controlPort}` };
}

describe("omega serve managed revisions", () => {
  it.each([["0", "overlap off: the candidate loads no code before activation"], [undefined, "overlap on (default): the staged candidate may load code but writes nothing"]] as const)(
    "serve candidate mode waits for acknowledgement without recovering shared rows (OMEGA_DEPLOY_REVISION_OVERLAP=%s)", { timeout: 60_000 }, async (overlap, _label) => {
    if (overlap === undefined) vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", undefined as never); else vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", overlap);
    const f = await fixture(true), before = snapshot(f.store);
    const worker = vi.spyOn(StudioWorkerHost, "start");
    f.launch();
    await f.started.promise;
    // BASE fails here through actual eager recovery, not a missing flag/export or a readiness timeout.
    expect(snapshot(f.store)).toEqual(before);
    if (overlap === "0") expect(worker).not.toHaveBeenCalled();
    expect(f.lines.join("\n")).toMatch(/prepared.*waiting/i);
    expect(f.lines.join("\n")).not.toMatch(/Omega agent server:|URL\s/);
    expect(await fetch(`${f.url}/health`).catch(() => undefined)).toBeUndefined();
    const ready = await fetch(`${f.control}/revision/ready`, { headers: f.controlAuth });
    expect(ready.status).toBe(200);
    const state = await ready.json() as { phase: string; runtime: unknown };
    expect(state.phase).toBe("prepared");
    const request = { operationId: "activate-cli-fixture", runtime: state.runtime, expectedAdmissionGeneration: 0 };
    const activate = () => fetch(`${f.control}/revision/activate`, {
      method: "POST", headers: { ...f.controlAuth, "content-type": "application/json" }, body: JSON.stringify(request)
    });
    const active = await activate();
    expect(active.status).toBe(200);
    const receipt = await active.json();
    expect(receipt).toMatchObject({ phase: "active", committedAdmissionGeneration: 1 });
    expect(await (await activate()).json()).toEqual(receipt);
    expect(await (await fetch(`${f.control}/revision/state`, { headers: f.controlAuth })).json()).toEqual(receipt);
    expect(worker).toHaveBeenCalledTimes(1);
    expect(f.lines.filter(line => /revision active/.test(line))).toHaveLength(1);
    expect(f.lines.join("\n")).not.toContain(f.token);
    expect(f.lines.join("\n")).not.toContain(f.digest);
    expect(f.errors).toEqual([]);
  });

  it("SIGTERM while prepared closes without activation", { timeout: 60_000 }, async () => {
    const f = await fixture(true), before = snapshot(f.store);
    const worker = vi.spyOn(StudioWorkerHost, "start");
    const entered = deferred(), release = deferred();
    const openCandidate = StudioDevStore.openCandidate;
    vi.spyOn(StudioDevStore, "openCandidate").mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return openCandidate.apply(StudioDevStore, args);
    });
    const listeners = process.listenerCount("SIGTERM");
    const running = f.launch();
    try {
      // GREEN stops during read-only preparation; BASE reaches its eager startup barrier instead.
      await Promise.race([entered.promise, f.started.promise]);
      expect(process.listenerCount("SIGTERM")).toBeGreaterThan(listeners);
      process.emit("SIGTERM", "SIGTERM");
    } finally { release.resolve(); }
    expect(await running).toBe(0);
    expect(worker).not.toHaveBeenCalled();
    expect(snapshot(f.store)).toEqual(before);
    expect(process.listenerCount("SIGTERM")).toBe(listeners);
    expect(f.lines.join("\n")).not.toMatch(/revision active|draining|every run had finished/);
    expect(await fetch(`${f.control}/revision/state`, { headers: f.controlAuth }).catch(() => undefined)).toBeUndefined();
    expect(f.errors).toEqual([]);
  });

  // Compatibility control: deliberately GREEN on BASE as well; never count it as an expected RED.
  it("serve without revision mode retains eager serving and token redaction", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const worker = vi.spyOn(StudioWorkerHost, "start");
    const running = f.launch([]);
    await f.started.promise;
    expect(worker).toHaveBeenCalledTimes(1);
    const response = await fetch(`${f.url}/studio/v1/runs`, { method: "POST",
      headers: { ...f.auth, "content-type": "application/json" }, body: JSON.stringify({ entry: "greet", input: "Compatibility" }) });
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain("Hello, Compatibility");
    expect(f.lines.join("\n")).toContain(`URL     ${f.url}`);
    expect(f.lines.join("\n")).toContain("the token whose digest is in OMEGA_SERVE_TOKEN");
    expect(f.lines.join("\n")).not.toContain(f.token);
    expect(f.lines.join("\n")).not.toContain(f.digest);
    expect(f.lines.join("\n")).not.toContain("prepared");
    expect(process.env.OMEGA_SERVE_TOKEN).toBeUndefined();
    f.stop.abort();
    expect(await running).toBe(0);
    expect(f.errors).toEqual([]);
  });
});
