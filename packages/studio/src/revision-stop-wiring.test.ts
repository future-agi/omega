// A stop is published to the shared control row and read back by every real admission path of
// a peer. Two servers on one SQLite file stand in for two processes of one deployment (A holds generation 1, B is
// elected generation 2 after A's stop). Everything is with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off); with OMEGA_DEPLOY_REVISION_OVERLAP=0 it is as before.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { readDeploymentControl, writeDeploymentControl } from "./store/revision-control.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const DEPLOYMENT = "stop-deployment";
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const workflow: AgentWorkflow = {
  id: "stop-flow", name: "Stop flow", entryNodeIds: ["input"], outputNodeId: "output",
  nodes: [{ id: "input", kind: "input" }, { id: "output", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-output", source: "input", target: "output" }]
};
const fixture = {
  workflow,
  app: {
    async runWorkflow(): Promise<never> { throw new Error("Stop fixture must not execute"); },
    async resumeWorkflow(): Promise<never> { throw new Error("Stop fixture must not resume"); }
  }
};
/** Both servers are up before anything is stopped; B holds no admission until it is elected. */
async function servers(flag = true) {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", flag ? "1" : "0"); // unset is on now: the off arm names =0
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-wiring-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision } });
    cleanups.push(() => store.close());
    return store;
  };
  const storeA = await open(1), storeB = await open(2);
  storeA.revisionOwnership.register(one, 300_000);
  expect(storeA.revisionOwnership.activate(one, 0, 1)).toBe(1);
  const serve = async (store: StudioDevStore, runtime: RuntimeIdentity) => {
    const handle = await startStudioServer({ fixture, devStore: store, runtime, revisionDigest: "sha256:code" });
    cleanups.push(() => handle.close());
    return new StudioClient({ baseUrl: handle.url, token: handle.token });
  };
  const a = await serve(storeA, one), b = await serve(storeB, two);
  /** B becomes the admitted runtime (generation 2), as it does after the old revision hands over. */
  const electB = () => { storeB.revisionOwnership.register(two, 300_000); expect(storeB.revisionOwnership.activate(two, 1, 1)).toBe(2); };
  return { storeA, storeB, a, b, electB };
}
const post = (client: StudioClient, route: string, body: Record<string, unknown> = {}) => client.send("POST", `/studio/v1/deployment/${route}`, body);
const delayed = (input: string) => ({ input, afterSeconds: 3600 });

describe("a stop is published and read back by a peer", () => {
  it("a stop written by one runtime is observed before peer admission through the real admission paths", async () => {
    const { storeB, a, b, electB } = await servers();
    electB(); // A cutover is refused while stopped, so B is elected first and A (now draining) stops.
    await post(a, "stop", { reason: "maintenance" });
    expect(readDeploymentControl(storeB.sqlite, DEPLOYMENT)).toMatchObject({ version: 1, mode: "stopped", reason: "maintenance" });
    // Immediate start, thread start and queued start on the peer all refuse; none acknowledged anything.
    await expect(b.run({ input: "now" }, { background: true })).rejects.toMatchObject({ code: "deployment_stopped", status: 503 });
    const thread = await b.createThread({});
    await expect(b.runOnThread(thread.id, { input: "on thread" }, { background: true })).rejects.toMatchObject({ code: "deployment_stopped", status: 503 });
    await expect(b.run(delayed("later"), { background: true })).rejects.toMatchObject({ code: "deployment_stopped", status: 503 });
    expect(storeB.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_revision_work").get()?.n).toBe(0);
  });

  it("stale resume cannot reopen a newer stop", async () => {
    const { storeA, storeB, a, electB } = await servers();
    electB(); // A cutover is refused while stopped.
    await post(a, "stop", { reason: "first" });
    // The peer resumes and stops again: version 3 is a newer stop that A has not seen.
    expect(writeDeploymentControl(storeB.sqlite, { deploymentId: DEPLOYMENT, runtime: two, expectedVersion: 1, mode: "running", actor: "peer" })).toMatchObject({ written: true });
    expect(writeDeploymentControl(storeB.sqlite, { deploymentId: DEPLOYMENT, runtime: two, expectedVersion: 2, mode: "stopped", actor: "peer", reason: "newer" })).toEqual({ written: true, version: 3 });
    await expect(post(a, "resume")).rejects.toMatchObject({ status: 409 });
    expect(readDeploymentControl(storeA.sqlite, DEPLOYMENT)).toMatchObject({ version: 3, mode: "stopped", actor: "peer", reason: "newer" });
    expect((await a.send("GET", "/studio/v1/deployment/stop") as { stopped: unknown }).stopped).not.toBeNull();
  });

  it("(control) resuming the version this runtime last saw reopens admission for the peer", async () => {
    const { storeB, a, b, electB } = await servers();
    await post(a, "stop");
    await post(a, "resume");
    expect(readDeploymentControl(storeB.sqlite, DEPLOYMENT)).toMatchObject({ version: 2, mode: "running" });
    electB();
    expect((await b.run(delayed("later"), { background: true })).status).toBe("queued");
  });

  it("(control) with the flag off a stop publishes nothing and a peer's admission is as before", async () => {
    const { storeB, a } = await servers(false);
    await post(a, "stop");
    expect(readDeploymentControl(storeB.sqlite, DEPLOYMENT)).toBeUndefined();
  });
});
