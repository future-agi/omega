// CASE 5: a run in flight on the old revision finishes during the old revision's drain, while a run
// started after the switch lands on (is owned and executed by) the candidate incarnation.
// Evidence class: real loopback HTTP, in-process. Two managed revisions (prepareManagedRevisionServer:
// bootstrap rev 1 + candidate rev 2) share ONE file-backed SQLite store; activation goes through the real
// authenticated control endpoint (revisionControl client). Project workers are the real Studio worker
// hosts; the slow step blocks on a loopback HTTP barrier. NOT Docker, NOT a provider, NOT live deploy proof.
// Budgets are wide on purpose: the shared rig runs at very high load and candidate activation starts a worker.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { RevisionControlError, revisionControl, type ActivationRequest, type ControlRuntime } from "../deploy/revision-control-client.js";
import { prepareManagedRevisionServer } from "./managed-revision-server.js";
import { mintRevisionControlCredential, mintServeToken, revisionControlDigest } from "./token.js";

const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const DEPLOYMENT = "a6-case5-inflight-drain";
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
}, 120_000);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function bounded<T>(promise: Promise<T>, what: string, ms = 90_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${what}`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
// prepareManagedRevisionServer does not expose its serving handle; reserve a loopback port and release it.
async function freePort(): Promise<number> {
  const socket = createNetServer();
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => resolve());
  });
  const address = socket.address();
  if (address === null || typeof address === "string") throw new Error("No fixture address");
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return address.port;
}
/** Barrier keyed by `/<OMEGA_DEPLOY_REVISION>/<call>`, so the request itself proves which revision's worker executed. */
async function barrierProject(root: string) {
  const holds = new Map<string, ReturnType<typeof deferred<ServerResponse>>>();
  const hold = (key: string) => {
    let held = holds.get(key);
    if (held === undefined) { held = deferred<ServerResponse>(); holds.set(key, held); }
    return held;
  };
  const server = createServer((req, res) => {
    if (req.url === undefined || !/^\/[12]\/\d+$/.test(req.url)) { res.writeHead(404).end(); return; }
    hold(req.url).resolve(res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No barrier address");
  const base = `http://127.0.0.1:${address.port}`;
  const projectPath = path.join(root, "project");
  await mkdir(projectPath);
  await writeFile(path.join(projectPath, "omega.studio.json"), JSON.stringify({
    name: DEPLOYMENT, entries: [{ id: "barrier", kind: "workflow", module: "./barrier.ts", export: "workflow" }]
  }));
  await writeFile(path.join(projectPath, "barrier.ts"), `
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
let calls = 0;
const wait = tool({ name: "barrier", description: "Wait for the test's loopback release", inputSchema: {}, execute: async () => {
  const response = await fetch(${JSON.stringify(base)} + "/" + process.env.OMEGA_DEPLOY_REVISION + "/" + (++calls));
  if (!response.ok) throw new Error("Fixture barrier refused");
  return response.text();
} });
export const workflow = defineWorkflow({ id: "barrier", name: "Barrier", steps: [inputStep("input"), toolStep("wait", wait, { arguments: {} }), outputStep("final")] });
export const app = createOmega({ trace: new InMemoryTraceSink() });
`);
  return {
    projectPath,
    held: (key: string) => bounded(hold(key).promise, `barrier ${key}`),
    hit: (key: string) => holds.has(key)
  };
}

describe("case 5: in-flight old run drains to success while new runs land on the candidate", () => {
  it("old run completes during drain; post-activation run is owned and executed by the candidate incarnation", async () => {
    await mkdir(SCRATCH, { recursive: true });
    const root = await mkdtemp(path.join(SCRATCH, "a6-case5-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const barrier = await barrierProject(root);
    const storePath = path.join(root, "studio.sqlite");
    const bearer = mintServeToken();
    const credential = mintRevisionControlCredential();
    const boot = async (revision: number, mode: "bootstrap" | "candidate", generation: number) => {
      const port = await freePort();
      const managed = prepareManagedRevisionServer({
        projectPath: barrier.projectPath, storePath, token: bearer, host: "127.0.0.1", port, graceMs: 120_000,
        getuid: () => 1000, revisionMode: mode, revisionControlPort: 0, revisionAdmissionGeneration: generation,
        env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: String(revision),
          OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(credential) }
      });
      cleanups.push(() => managed.close());
      const ready = await managed.ready();
      return { managed, ready, url: `http://127.0.0.1:${port}`, control: `http://127.0.0.1:${ready.controlPort}`,
        client: new StudioClient({ baseUrl: `http://127.0.0.1:${port}`, token: bearer }) };
    };

    const old = await boot(1, "bootstrap", 0);
    expect(old.ready.phase).toBe("active");
    const db = new DatabaseSync(storePath, { readOnly: true });
    cleanups.push(() => db.close());
    const admission = () => db.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(DEPLOYMENT);
    const row = (id: string) => db.prepare("SELECT status, owner_runtime, attempt FROM studio_runs WHERE id = ?").get(id);
    const lease = (identity: ControlRuntime) =>
      db.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?").get(JSON.stringify(identity))?.phase;
    const oldRuntime = JSON.parse(String(admission()!.identity)) as ControlRuntime;
    expect(admission()?.generation).toBe(1);
    expect(oldRuntime).toMatchObject({ deploymentId: DEPLOYMENT, revision: 1 });

    // 1. Slow run in flight on the old revision, blocked inside its tool step.
    const slow = await old.client.run({ entry: "barrier", input: { input: "slow" } }, { background: true });
    const oldHold = await barrier.held("/1/1");
    expect(row(slow.id)).toMatchObject({ status: "running", owner_runtime: JSON.stringify(oldRuntime), attempt: 1 });

    // 2. Prepare and activate the candidate over the real control endpoint.
    const next = await boot(2, "candidate", 1);
    expect(next.ready.phase).toBe("prepared");
    const prepared = await revisionControl(next.control, credential, { deploymentId: DEPLOYMENT, revision: 2 }, "ready");
    const candidateRuntime = (prepared as { runtime: ControlRuntime }).runtime;
    expect(candidateRuntime).toMatchObject({ deploymentId: DEPLOYMENT, revision: 2 });
    expect(candidateRuntime.incarnation).not.toBe(oldRuntime.incarnation);
    const request: ActivationRequest = { operationId: "a6-case5-cutover", runtime: candidateRuntime, expectedAdmissionGeneration: 1 };
    // The control server destroys sockets after 5 s (revision-control.ts:183) while activation (worker start)
    // continues; under rig load the reply can be lost as "unknown". Replaying the identical acknowledgement is
    // the designed reconciliation (agent-server-revision.ts: same key, `activation ??=`), not a second election.
    const activate = async () => {
      const until = Date.now() + 180_000;
      for (;;) {
        try { return await revisionControl(next.control, credential, { deploymentId: DEPLOYMENT, revision: 2 }, "activate", request, 30_000); }
        catch (error) { if (!(error instanceof RevisionControlError) || error.outcome !== "unknown" || Date.now() > until) throw error; }
      }
    };
    expect(await activate())
      .toMatchObject({ phase: "active", runtime: candidateRuntime, committedAdmissionGeneration: 2 });
    expect(admission()).toEqual({ generation: 2, identity: JSON.stringify(candidateRuntime) });
    expect(lease(oldRuntime)).toBe("draining");
    expect(lease(candidateRuntime)).toBe("active");
    // The switch did not cancel, fail, or re-own the in-flight old run.
    expect(row(slow.id)).toMatchObject({ status: "running", owner_runtime: JSON.stringify(oldRuntime), attempt: 1 });

    // 3. After the switch the old revision admits nothing new; a fresh run lands on the candidate.
    await expect(old.client.run({ entry: "barrier", input: { input: "late-on-old" } }, { background: true })).rejects.toThrow();
    const fresh = await next.client.run({ entry: "barrier", input: { input: "fresh" } }, { background: true });
    const nextHold = await barrier.held("/2/1"); // Executed by the revision-2 worker, not the old one.
    expect(barrier.hit("/1/2")).toBe(false);
    expect(row(fresh.id)).toMatchObject({ status: "running", owner_runtime: JSON.stringify(candidateRuntime), attempt: 1 });

    // 4. Begin the old revision's drain while its run is still blocked, then let it finish.
    let closed = false;
    const draining = old.managed.close().then(() => { closed = true; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(closed).toBe(false); // Drain waits for the in-flight run rather than cancelling it.
    expect(row(slow.id)).toMatchObject({ status: "running", owner_runtime: JSON.stringify(oldRuntime) });
    oldHold.end("old released");
    await bounded(draining, "old revision drain");
    expect(row(slow.id)).toMatchObject({ status: "succeeded", owner_runtime: JSON.stringify(oldRuntime), attempt: 1 });
    expect(lease(oldRuntime)).toBe("revoked");

    // 5. The candidate's run completes under the candidate and the candidate keeps admission.
    nextHold.end("candidate released");
    await expect.poll(() => row(fresh.id)?.status, { timeout: 90_000, interval: 50 }).toBe("succeeded");
    const completed = await next.client.getRun(fresh.id);
    expect(completed.status).toBe("succeeded");
    expect(row(fresh.id)).toMatchObject({ owner_runtime: JSON.stringify(candidateRuntime), attempt: 1 });
    expect(admission()).toEqual({ generation: 2, identity: JSON.stringify(candidateRuntime) });
    expect(lease(candidateRuntime)).toBe("active");
  }, 400_000);
});
