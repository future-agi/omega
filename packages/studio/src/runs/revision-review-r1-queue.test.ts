// What accepting a queued run does when the accepted-work record cannot be written. Two
// StudioDevStore connections on one SQLite file, with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off); OMEGA_DEPLOY_REVISION_OVERLAP=0 keeps the previous behaviour.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { writeDeploymentControl } from "../store/revision-control.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const old: RuntimeIdentity = { deploymentId: "review-deployment", revision: 1, runtimeId: "old", incarnation: "boot-1" };
const workflow: AgentWorkflow = {
  id: "review-flow", name: "Review flow", entryNodeIds: ["input"], outputNodeId: "output",
  nodes: [{ id: "input", kind: "input" }, { id: "output", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-output", source: "input", target: "output" }]
};
const fixture = {
  workflow,
  app: {
    async runWorkflow(): Promise<never> { throw new Error("Queued fixture must not execute"); },
    async resumeWorkflow(): Promise<never> { throw new Error("Queued fixture must not resume"); }
  }
};
async function served(flag: boolean, revisionDigest: string | undefined) {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", flag ? undefined as unknown as string : "0"); // on = unset (the default), whatever the ambient environment holds; off = =0
  const dir = await mkdtemp(path.join(tmpdir(), "omega-review-r1-queue-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => store.close());
  store.revisionOwnership.register(old, 300_000);
  expect(store.revisionOwnership.activate(old, 0, 1)).toBe(1);
  const handle = await startStudioServer({ fixture, devStore: store, runtime: old, ...(revisionDigest === undefined ? {} : { revisionDigest }) });
  cleanups.push(() => handle.close());
  return { store, client: new StudioClient({ baseUrl: handle.url, token: handle.token }) };
}
const delayed = (input: string) => ({ input, afterSeconds: 3600 });
const counts = (store: StudioDevStore) => ({
  runs: store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_runs").get()?.n, work: store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_revision_work").get()?.n });

describe("acceptance without a revision digest", () => {
  it("a single runtime with no revision digest accepts delayed runs with the default on", async () => {
    const { store, client } = await served(true, undefined);
    const run = await client.run(delayed("later"), { background: true });
    expect(run.status).toBe("queued");
    // No digest means no peer to hand over to: the queue row is written without the digest fence, as before revision overlap.
    expect(counts(store)).toEqual({ runs: 1, work: 0 });
  });

  it("a delayed run under a digest is still recorded as accepted work", async () => {
    const { store, client } = await served(true, "sha256:code");
    const run = await client.run(delayed("later"), { background: true });
    expect(run.status).toBe("queued");
    expect(counts(store)).toEqual({ runs: 1, work: 1 });
  });

  it("(control) =0 with no digest accepts the queued run as today", async () => {
    const { store, client } = await served(false, undefined);
    const run = await client.run(delayed("later"), { background: true });
    expect(run.status).toBe("queued");
    expect(counts(store)).toEqual({ runs: 1, work: 0 });
  });
});

describe("a stop written by another runtime", () => {
  it("a stopped deployment refuses a queued run with the deployment_stopped refusal, not a generic ownership error", async () => {
    const { store, client } = await served(true, "sha256:code");
    expect(writeDeploymentControl(store.sqlite, { deploymentId: old.deploymentId, runtime: old, expectedVersion: 0, mode: "stopped", actor: "op" })).toMatchObject({ written: true });
    await expect(client.run(delayed("later"), { background: true })).rejects.toMatchObject({ code: "deployment_stopped", status: 503 });
    expect(counts(store)).toEqual({ runs: 0, work: 0 });
  });

  it("(control) a deployment set back to running accepts the queued run", async () => {
    const { store, client } = await served(true, "sha256:code");
    writeDeploymentControl(store.sqlite, { deploymentId: old.deploymentId, runtime: old, expectedVersion: 0, mode: "stopped", actor: "op" });
    writeDeploymentControl(store.sqlite, { deploymentId: old.deploymentId, runtime: old, expectedVersion: 1, mode: "running", actor: "op" });
    expect((await client.run(delayed("later"), { background: true })).status).toBe("queued");
  });
});
