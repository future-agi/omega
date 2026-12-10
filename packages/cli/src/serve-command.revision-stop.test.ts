// `omega deploy stop|start --local-docker` on a managed deployment ends in the boot's revision control endpoint: POST /revision/stop
// and /revision/resume, authenticated with the per-revision control credential. These drive the REAL `omega serve --revision-mode`
// path (serveCommand -> serveManagedRevision -> prepareManagedRevisionServer, real candidate, real Studio, SQLite and HTTP; no Docker,
// no paid provider): an acknowledged stop is confirmed (the boot reports it, /health shows it, new runs are refused), resume clears it
// and the revision serves again. And the two routes refuse an unauthenticated or wrong-credential call exactly as the rest of the
// control surface does (401, nothing changes). Fixture scaffolding copied from serve-command.revision.test.ts.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintServeToken, serveTokenDigest } from "@omega/agent-server";
import type { AgentWorkflow } from "@omega/core";
import { StudioDevStore } from "@omega/studio";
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

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function activated(f: Fixture) {
  f.launch();
  await f.started.promise;
  const ready = await fetch(`${f.control}/revision/ready`, { headers: f.controlAuth });
  const state = await ready.json() as { runtime: unknown };
  const active = await fetch(`${f.control}/revision/activate`, { method: "POST", headers: { ...f.controlAuth, "content-type": "application/json" },
    body: JSON.stringify({ operationId: "activate-stop-fixture", runtime: state.runtime, expectedAdmissionGeneration: 0 }) });
  expect(active.status).toBe(200);
  return await active.json() as { runtime: unknown; committedAdmissionGeneration: number };
}
const health = async (f: Fixture) => {
  const response = await fetch(`${f.url}/health`);
  return { status: response.status, body: await response.json() as { stopped?: unknown } };
};
const controlCall = (f: Fixture, action: "stop" | "resume", headers: Record<string, string>, body: unknown) =>
  fetch(`${f.control}/revision/${action}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });

describe("omega serve managed revision: deployment stop and resume through the control endpoint", () => {
  it("an acknowledged stop is confirmed and shown by /health, new runs are refused, and resume serves the revision again", { timeout: 60_000 }, async () => {
    const f = await fixture(), receipt = await activated(f);
    const fence = { runtime: receipt.runtime, expectedAdmissionGeneration: receipt.committedAdmissionGeneration };
    expect(await health(f)).toMatchObject({ status: 200, body: { stopped: null } });
    // BASE: 404 not_found here (no deployment stop control is wired into the managed serve path), so omega deploy stop never confirms.
    const stop = await controlCall(f, "stop", f.controlAuth, { ...fence, by: "omega deploy", reason: "maintenance", opSeq: 1 });
    expect(stop.status).toBe(200);
    expect(await stop.json()).toEqual({ stopped: expect.objectContaining({ at: expect.any(String), by: "revision-control:omega deploy", reason: "maintenance", cancelInFlight: false }) });
    expect((await health(f)).body.stopped).toMatchObject({ at: expect.any(String), reason: "maintenance" });
    const refused = await fetch(`${f.url}/studio/v1/runs`, { method: "POST", headers: { ...f.auth, "content-type": "application/json" },
      body: JSON.stringify({ entry: "greet", input: "While stopped" }) });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    const resume = await controlCall(f, "resume", f.controlAuth, { ...fence, by: "omega deploy", opSeq: 2 });
    expect(resume.status).toBe(200);
    expect(await resume.json()).toEqual({ stopped: null });
    expect(await health(f)).toMatchObject({ status: 200, body: { stopped: null } });
    const served = await fetch(`${f.url}/studio/v1/runs`, { method: "POST", headers: { ...f.auth, "content-type": "application/json" },
      body: JSON.stringify({ entry: "greet", input: "Resumed" }) });
    expect(served.status).toBe(200);
    expect(JSON.stringify(await served.json())).toContain("Hello, Resumed");
    expect(f.lines.join("\n")).not.toContain(f.token);
  });

  it("refuses an unauthenticated, a wrong-credential and a serve-token call to /revision/stop and /revision/resume as /revision/state refuses it (401), changing nothing", { timeout: 60_000 }, async () => {
    const f = await fixture(), receipt = await activated(f);
    const fence = { runtime: receipt.runtime, expectedAdmissionGeneration: receipt.committedAdmissionGeneration };
    const wrong = { authorization: `Bearer revision-control-${randomBytes(32).toString("base64url")}` };
    for (const headers of [{}, wrong, f.auth] as Record<string, string>[]) {
      const reference = await fetch(`${f.control}/revision/state`, { headers });
      expect(reference.status).toBe(401);
      const referenceBody = await reference.text();
      for (const action of ["stop", "resume"] as const) {
        const response = await controlCall(f, action, headers, { ...fence, by: "intruder", reason: "x", opSeq: 9 });
        expect(response.status).toBe(reference.status);
        expect(response.headers.get("www-authenticate")).toBe(reference.headers.get("www-authenticate"));
        expect(await response.text()).toBe(referenceBody);
      }
      expect(await health(f)).toMatchObject({ status: 200, body: { stopped: null } });
    }
    // The control credential still works afterwards and the refusals consumed nothing: an authorized stop at opSeq 1 (below the
    // refused calls' 9) is still accepted, and resume at 2 clears it.
    expect((await fetch(`${f.control}/revision/state`, { headers: f.controlAuth })).status).toBe(200);
    const stop = await controlCall(f, "stop", f.controlAuth, { ...fence, by: "omega deploy", opSeq: 1 });
    expect(stop.status).toBe(200);
    expect(await stop.json()).toEqual({ stopped: expect.objectContaining({ by: "revision-control:omega deploy" }) });
    expect((await controlCall(f, "resume", f.controlAuth, { ...fence, by: "omega deploy", opSeq: 2 })).status).toBe(200);
    expect(await health(f)).toMatchObject({ status: 200, body: { stopped: null } });
  });
});
