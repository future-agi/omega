// Row 41 / slice 4: behavioral specifications, not executed proof. Cloud venue only.
// The eager BASE preparation driver is deliberately not the legacy API's promised contract.
// Scripted deployment races live in stateful-revision-deploy.test.ts; no HTTP mocks here.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow } from "@omega/core";
import { StudioDevStore } from "@omega/studio";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerOptions } from "../serve/agent-server.js";
import { mintServeToken } from "../serve/token.js";
import { createLocalRevisionRouter } from "./local-revision-router.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function directory() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "stateful-revision-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function pair() {
  const dir = await directory();
  const location = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision } });
    cleanups.push(() => store.close());
    return store;
  };
  return { dir, location, first: await open(1), peer: await open(2) };
}
const workflow: AgentWorkflow = {
  id: "cutover-flow", name: "Cutover flow", nodes: [{ id: "input", kind: "input" }], edges: []
};
function start(id: string) {
  const at = new Date().toISOString();
  return {
    id, workflowId: workflow.id, executionId: id, traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    createdAt: at, startedAt: at, workflow, input: { input: "fixture" }, steps: [], checkpoints: []
  };
}
const runtime = (revision: number) => ({
  deploymentId: "cutover-fixture", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}`
});
function schema(store: StudioDevStore) {
  return store.sqlite.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
}
function snapshot(store: StudioDevStore, id: string) {
  return {
    row: store.index.get(id), events: store.events.list(id),
    policy: store.policies.get(id), notices: store.notices.forRun(id)
  };
}
function options(storePath: string): AgentServerOptions {
  // Explicit empty environment: no ambient provider, sender or deployed credential configuration.
  return { projectPath: FIXTURE, host: "127.0.0.1", port: 0, token: mintServeToken(), storePath, graceMs: 0, env: {} };
}
async function serve(config: AgentServerOptions) {
  const handle = await startAgentServer(config);
  cleanups.push(() => handle.close());
  return handle;
}
async function prepareUnderTest(config: AgentServerOptions) {
  const { prepareAgentServerRevision } = await import("../serve/agent-server-revision.js");
  const candidate = prepareAgentServerRevision(config);
  cleanups.push(() => candidate.close());
  await candidate.ready();
  return candidate;
}
async function listener(receive: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(receive);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  cleanups.push(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const port = (server.address() as { port: number }).port;
  return { port, url: `http://127.0.0.1:${port}` };
}
function open(url: string) {
  // node:http avoids fetch's extra headers: the anonymous fixture router has a strict allowlist.
  return new Promise<{ status: number | undefined; body: Promise<string> }>((resolve, reject) => {
    const req = request(url, { agent: false }, (response) => {
      const body = new Promise<string>((done, fail) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => { text += chunk; });
        response.once("end", () => done(text));
        response.once("error", fail);
      });
      void body.catch(() => undefined);
      resolve({ status: response.statusCode, body });
    });
    req.once("error", reject);
    req.end();
  });
}

describe("stateful revision cutover contract", () => {
  describe("separates candidate readiness from ownership activation", () => {
    it("candidate readiness preserves an orphan running attempt and an accepted queued run", async () => {
      const { location, first, peer } = await pair();
      const owner = { pid: process.pid, server: "not-registered", attempt: "orphan-attempt" };
      first.index.start(start("r"), owner);
      first.events.append("r", owner.attempt, { kind: "workflow.started" });
      const queued = start("q");
      first.index.queue(queued);
      first.policies.set({ runId: "q", createdAt: queued.createdAt, queuedBy: owner, afterSeconds: 3600 });
      const before = { r: snapshot(peer, "r"), q: snapshot(peer, "q") };
      expect(before.r.row?.status).toBe("running");
      expect(before.q.row?.status).toBe("queued");

      await prepareUnderTest(options(location));

      // Soft assertions expose both independent startup mutations in this one census case.
      expect.soft(snapshot(peer, "r")).toEqual(before.r);
      expect.soft(snapshot(peer, "q")).toEqual(before.q);
      expect.soft(peer.index.get("r")?.status).toBe("running");
      expect.soft(peer.index.get("q")?.status).toBe("queued");
    });

    it("candidate readiness refuses a missing ownership table without repairing the live store", async () => {
      const { location, first, peer } = await pair();
      first.sqlite.exec("DROP TABLE studio_admission");
      const before = schema(peer);
      let preparationError: unknown;
      try { await prepareUnderTest(options(location)); } catch (error) { preparationError = error; }

      expect.soft(preparationError).toBeInstanceOf(Error);
      expect.soft(peer.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'studio_admission'").get()).toBeUndefined();
      expect.soft(schema(peer)).toEqual(before);
    });

    it("activated server binds admitted attempts to the registered runtime incarnation", async () => {
      const { dir, location, first, peer } = await pair();
      const identity = runtime(1);
      expect(first.revisionOwnership.register(identity, 300_000)).toBe(1);
      expect(first.revisionOwnership.activate(identity, 0, 1)).toBe(1);
      const entered = deferred<void>();
      const release = deferred<void>();
      const barrier = await listener((req, res) => {
        if (req.url !== "/barrier") { res.writeHead(404).end(); return; }
        entered.resolve();
        void release.promise.then(() => res.end("released"));
      });
      // A provider-free entry blocks on ONE loopback response, not the wait fixture's polling/sleep.
      const projectPath = path.join(dir, "project");
      await mkdir(projectPath);
      await writeFile(path.join(projectPath, "omega.studio.json"), JSON.stringify({
        name: "cutover-fixture", entries: [{ id: "barrier", kind: "workflow", module: "./barrier.ts", export: "workflow" }]
      }));
      await writeFile(path.join(projectPath, "barrier.ts"), `
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
const wait = tool({ name: "barrier", description: "Wait for fixture release", inputSchema: {}, execute: async () => {
  const response = await fetch(${JSON.stringify(`${barrier.url}/barrier`)});
  if (!response.ok) throw new Error("Fixture barrier refused");
  return response.text();
} });
export const workflow = defineWorkflow({ id: "barrier", name: "Barrier", steps: [inputStep("input"), toolStep("wait", wait, { arguments: {} }), outputStep("final")] });
export const app = createOmega({ trace: new InMemoryTraceSink() });
`);
      const config = {
        ...options(location), projectPath,
        env: { OMEGA_DEPLOY_NAME: identity.deploymentId, OMEGA_DEPLOY_REVISION: String(identity.revision) }
      };
      try {
        const handle = await serve(config);
        const client = new StudioClient({ baseUrl: handle.url, token: config.token });
        const started = await client.run({ entry: "barrier", input: {} }, { background: true });
        await entered.promise;
        expect(peer.index.get(started.id)?.status).toBe("running");
        expect(peer.sqlite.prepare("SELECT generation FROM studio_admission WHERE deployment_id = ?").get(identity.deploymentId)?.generation).toBe(1);
        expect(peer.index.get(started.id)?.owner?.runtime).toEqual(identity);
      } finally { release.resolve(); }
    });

    it("existing read-only candidate view leaves live run and schema unchanged", async () => {
      const { location, first, peer } = await pair();
      first.index.start(start("live"), { pid: process.pid, server: "candidate-control", attempt: "a" });
      const before = { run: snapshot(peer, "live"), schema: schema(peer) };
      const candidate = await StudioDevStore.openCandidate({ location });
      try {
        expect(Object.keys(candidate).sort()).toEqual(["close", "getRun"]);
        expect(candidate.getRun("live")).toEqual(before.run.row);
      } finally { candidate.close(); }
      expect(snapshot(peer, "live")).toEqual(before.run);
      expect(schema(peer)).toEqual(before.schema);
    });

    it("legacy eager server still serves a normal run and persists it across close", async () => {
      const { location } = await pair();
      const config = options(location);
      const handle = await serve(config);
      const client = new StudioClient({ baseUrl: handle.url, token: config.token });
      const run = await client.run({ entry: "greet", input: "Control" });
      expect(run.status).toBe("succeeded");
      await handle.close();
      const reopened = await StudioDevStore.open({ location });
      try {
        const persisted = await reopened.runs.get(run.id);
        expect(persisted?.run.id).toBe(run.id);
        expect(persisted?.run.status).toBe("succeeded");
        expect(reopened.index.get(run.id)?.status).toBe("succeeded");
      } finally { reopened.close(); }
    });
  });

  describe("exposes durable generation cutover with reconciliation and owned-work drain", () => {
    // C2-R1/R2/R4 are deployment simulations in stateful-revision-deploy.test.ts.
    // Crash-after-CAS/before-router-ack reconciliation is deliberately not faked here:
    // it needs the proposed coordinator's durable target/ack seam (census follow-up).
    it("owned-work drain does not report complete while an accepted delayed run is still queued", async () => {
      const { location, peer } = await pair();
      const config = options(location);
      const handle = await serve(config);
      const client = new StudioClient({ baseUrl: handle.url, token: config.token });
      const queued = await client.run({ entry: "greet", input: "Queued", afterSeconds: 3600 }, { background: true });
      expect(queued.status).toBe("queued");
      expect(peer.index.get(queued.id)?.status).toBe("queued");
      expect(handle.worker.inFlight).toBe(0);
      const report = await handle.drain();
      expect(peer.index.get(queued.id)?.status).toBe("queued");
      // Proposed owned-work counter, NOT a claim that legacy DrainReport already promises queues.
      // If unfinished stays worker-only, bind this assertion to coordinator-ownedRemaining instead.
      expect(report.unfinished).toBe(1);
    });

    it("existing durable store CAS rejects stale activation while the draining owner settles its old attempt", async () => {
      const { first, peer } = await pair();
      const a = { pid: process.pid, server: "server-a", attempt: "attempt-a", runtime: runtime(1) };
      const b = runtime(2);
      first.revisionOwnership.register(a.runtime, 300_000);
      peer.revisionOwnership.register(b, 300_000);
      expect(first.revisionOwnership.activate(a.runtime, 0, 1)).toBe(1);
      first.revisionOwnership.withAdmission(a.runtime, 1, () => first.index.start(start("old"), a));
      expect(peer.revisionOwnership.activate(b, 1, 1)).toBe(2);
      expect(() => first.revisionOwnership.withAdmission(a.runtime, 1, () => first.index.start(start("late"), a)))
        .toThrow("Revision ownership lost");
      first.revisionOwnership.withAttempt("old", a, () => {
        first.events.append("old", a.attempt, { kind: "workflow.completed" });
        first.index.settle("old", a, "succeeded", { at: new Date().toISOString(), steps: [], checkpoints: [] });
      });
      expect(() => first.revisionOwnership.activate(a.runtime, 1, 1)).toThrow("Revision ownership lost");
      expect(peer.index.get("old")?.status).toBe("succeeded");
      expect(peer.notices.forRun("old")).toHaveLength(1);
      expect(JSON.parse(peer.notices.forRun("old")[0]!.body).run.revision).toBe(1);
      expect(peer.index.get("late")).toBeUndefined();
      expect(peer.sqlite.prepare("SELECT generation FROM studio_admission WHERE deployment_id = ?").get(b.deploymentId)?.generation).toBe(2);
    });

    it("existing stateless router keeps an already-open old stream while new requests select the next target", async () => {
      const name = "cutover-transport-control";
      const held = deferred<ServerResponse>();
      const backend = async (revision: number) => {
        const address = await listener((req, res) => {
          if (req.url === "/health") {
            res.end(JSON.stringify({ status: "ok", worker: "ready", deployment: { name, revision } }));
          } else if (req.url === "/fixture/stream-old") {
            res.setHeader("content-type", "text/event-stream");
            res.write(`data: ${revision}:stream-old:0\n\n`);
            held.resolve(res);
          } else if (req.url === "/fixture/new") res.end(`${revision}:new`);
          else res.writeHead(404).end();
        });
        return { name, revision, port: address.port };
      };
      const a = await backend(1);
      const b = await backend(2);
      const router = await createLocalRevisionRouter(name);
      cleanups.push(() => router.close());
      await router.switchTo(a, 0);
      const stream = await open(`${router.url}/fixture/stream-old`);
      const response = await held.promise;
      try {
        expect(stream.status).toBe(200);
        expect(router.activeRequests(a)).toBe(1);
        expect(await router.switchTo(b, 1)).toBe(2);
        expect(router.activeRequests(a)).toBe(1);
        const fresh = await open(`${router.url}/fixture/new`);
        expect(fresh.status).toBe(200);
        expect(await fresh.body).toBe("2:new");
      } finally {
        response.end("data: 1:stream-old:1\n\n");
        await stream.body;
      }
      expect(await stream.body).toBe("data: 1:stream-old:0\n\ndata: 1:stream-old:1\n\n");
      expect(router.activeRequests(a)).toBe(0);
    });
  });
});
