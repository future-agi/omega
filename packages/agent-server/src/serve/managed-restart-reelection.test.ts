// Cloud-only: real file-backed admission and control HTTP, with serving stubbed.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi, beforeEach } from "vitest";
import * as revisions from "./agent-server-revision.js";
import * as serving from "./agent-server.js";
import { prepareManagedRevisionServer } from "./managed-revision-server.js";
import { mintRevisionControlCredential, revisionControlDigest } from "./token.js";

const NAME = "managed-restart-fixture";
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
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
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(path.join(SCRATCH, "managed-restart-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const storePath = path.join(root, "studio.sqlite");
  let store = await StudioDevStore.open({ location: storePath });
  cleanups.push(() => store.close());
  const reopen = async () => { store = await StudioDevStore.open({ location: storePath }); };
  const start = vi.spyOn(serving, "startAgentServer").mockImplementation(async () =>
    ({ close: async () => undefined }) as unknown as serving.AgentServerHandle);
  const prepare = vi.spyOn(revisions, "prepareAgentServerRevision");
  const credential = mintRevisionControlCredential();
  const admission = () => store.sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(NAME);
  const leases = () => store.sqlite.prepare("SELECT identity, sequence, phase FROM studio_runtime_leases ORDER BY identity").all();
  const elect = (revision: number, generation: number) => {
    const runtime = { deploymentId: NAME, revision, runtimeId: `previous-${generation}`, incarnation: `boot-${generation}` };
    store.revisionOwnership.activate(runtime, generation, 1, 300_000);
    return runtime;
  };
  const managed = (revisionMode: "bootstrap" | "candidate", revision = 2, revisionAdmissionGeneration = 0) => {
    const onActive = vi.fn();
    const server = prepareManagedRevisionServer({ projectPath: FIXTURE, storePath, host: "127.0.0.1", port: 0,
      token: "managed-restart-serve-fixture-only", getuid: () => 1000, revisionMode, revisionControlPort: 0,
      revisionAdmissionGeneration, onActive,
      env: { OMEGA_DEPLOY_NAME: NAME, OMEGA_DEPLOY_REVISION: String(revision),
        OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(credential) } });
    cleanups.push(() => server.close());
    const prepared = prepare.mock.results.at(-1)!.value as revisions.PreparedAgentServerRevision;
    return { server, prepared, onActive };
  };
  const state = async (controlPort: number) => {
    const response = await fetch(`http://127.0.0.1:${controlPort}/revision/state`, {
      headers: { authorization: `Bearer ${credential}` }, signal: AbortSignal.timeout(5_000)
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  return { get store() { return store; }, reopen, start, admission, leases, elect, managed, state, credential };
}

it("a restarted bootstrap revision re-elects at the current generation instead of retrying the stale one", async () => {
  const f = await fixture();
  f.elect(2, 0);
  const previous = f.elect(2, 1);
  // Admission is durable even when the previous process no longer has a usable lease.
  f.store.revisionOwnership.revoke(previous, 1);
  f.store.close(); // Last connection closes: a clean restart must also restore live WAL.
  const m = f.managed("bootstrap");
  const activate = vi.spyOn(m.prepared, "activate");
  const ready = await m.server.ready();
  expect(ready.phase).toBe("active");
  await f.reopen();
  const runtime = (await m.prepared.ready()).runtime!;
  expect(runtime.runtimeId).not.toBe(previous.runtimeId);
  expect(runtime.incarnation).not.toBe(previous.incarnation);
  expect(activate).toHaveBeenCalledTimes(1);
  expect(activate.mock.calls[0]![0]).toMatchObject({ runtime, expectedAdmissionGeneration: 2 });
  expect(f.admission()).toEqual({ generation: 3, identity: JSON.stringify(runtime) });
  expect(f.start).toHaveBeenCalledTimes(1);
  expect(m.onActive).toHaveBeenCalledTimes(1);
  const receipt = m.onActive.mock.calls[0]![0];
  expect(receipt).toMatchObject({ phase: "active", runtime, committedAdmissionGeneration: 3 });
  expect(await f.state(ready.controlPort)).toEqual(receipt);
  expect(await m.server.ready()).toEqual(ready);
  expect(f.admission()?.generation).toBe(3);
});

it("a restarted promoted candidate re-elects without waiting for an acknowledgement", async () => {
  const f = await fixture();
  f.elect(1, 0);
  const previous = f.elect(2, 1);
  f.store.revisionOwnership.revoke(previous, 1);
  f.store.close(); // Last connection closes: a clean restart must also restore live WAL.
  const m = f.managed("candidate", 2, 1);
  const activate = vi.spyOn(m.prepared, "activate");
  const ready = await m.server.ready();
  expect(ready.phase).toBe("active");
  await f.reopen();
  const runtime = (await m.prepared.ready()).runtime!;
  expect(runtime.runtimeId).not.toBe(previous.runtimeId);
  expect(runtime.incarnation).not.toBe(previous.incarnation);
  expect(activate).toHaveBeenCalledTimes(1);
  expect(activate.mock.calls[0]![0]).toMatchObject({ runtime, expectedAdmissionGeneration: 2 });
  expect(f.admission()).toEqual({ generation: 3, identity: JSON.stringify(runtime) });
  expect(f.start).toHaveBeenCalledTimes(1);
  expect(m.onActive).toHaveBeenCalledTimes(1);
  const receipt = m.onActive.mock.calls[0]![0];
  expect(receipt).toMatchObject({ phase: "active", runtime, committedAdmissionGeneration: 3 });
  expect(await f.state(ready.controlPort)).toEqual(receipt);
});

it("a restart cannot re-elect after another revision took admission", async () => {
  const f = await fixture();
  let generation = 0;
  for (const mode of ["bootstrap", "candidate"] as const) {
    const startedBefore = f.start.mock.calls.length;
    f.elect(2, generation++);
    const observedGeneration = generation;
    const m = f.managed(mode);
    const original = m.prepared.activate;
    let successor: ReturnType<typeof f.elect> | undefined;
    const activate = vi.spyOn(m.prepared, "activate").mockImplementation(request => {
      // A competing revision wins AFTER the startup snapshot, BEFORE its activation CAS.
      successor = f.elect(3, generation++);
      return original(request);
    });
    const ready = await m.server.ready();
    expect(activate).toHaveBeenCalledTimes(1);
    expect(activate.mock.calls[0]![0].expectedAdmissionGeneration).toBe(observedGeneration);
    expect(ready.phase).toBe("prepared");
    const runtime = (await m.prepared.ready()).runtime!;
    expect(await f.state(ready.controlPort)).toEqual({ protocol: 1, phase: "prepared", runtime });
    expect(f.admission()).toEqual({ generation, identity: JSON.stringify(successor) });
    expect(f.leases().some(row => row.identity === JSON.stringify(runtime))).toBe(false);
    // Default-on lifecycle: the candidate's code loads at ready() and parks behind its stage; it is never admitted or activated here.
    expect(f.start).toHaveBeenCalledTimes(startedBefore + 1);
    expect(f.start.mock.calls.at(-1)![0]).toHaveProperty("stage");
    expect(m.onActive).not.toHaveBeenCalled();
    await m.server.close();
  }
});

it("a first-time candidate still waits for its acknowledgement", async () => {
  const f = await fixture();
  // A different deployment with the same revision must not count as this deployment's restart.
  f.store.revisionOwnership.activate({ deploymentId: `${NAME}-other`, revision: 2,
    runtimeId: "other-runtime", incarnation: "other-boot" }, 0, 1, 300_000);
  let generation = 0;
  for (const revision of [2, 3]) {
    // First no admission row, then an existing row belonging to a different revision.
    const before = { admission: f.admission(), leases: f.leases() };
    const m = f.managed("candidate", revision);
    const activate = vi.spyOn(m.prepared, "activate");
    const ready = await m.server.ready();
    expect(ready.phase).toBe("prepared");
    expect({ admission: f.admission(), leases: f.leases() }).toEqual(before);
    expect(activate).not.toHaveBeenCalled();
    expect(f.start).toHaveBeenCalledTimes(generation + 1); // default-on: the staged start (code loaded, parked) precedes the acknowledgement
    expect(m.onActive).not.toHaveBeenCalled();
    const runtime = (await m.prepared.ready()).runtime!;
    expect(await f.state(ready.controlPort)).toEqual({ protocol: 1, phase: "prepared", runtime });
    const response = await fetch(`http://127.0.0.1:${ready.controlPort}/revision/activate`, {
      method: "POST", headers: { authorization: `Bearer ${f.credential}`, "content-type": "application/json" },
      body: JSON.stringify({ operationId: `promote-${revision}`, runtime, expectedAdmissionGeneration: generation }),
      signal: AbortSignal.timeout(5_000)
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ phase: "active", runtime, committedAdmissionGeneration: ++generation });
    expect(f.admission()).toEqual({ generation, identity: JSON.stringify(runtime) });
    expect(f.start).toHaveBeenCalledTimes(generation);
    await m.server.close();
  }
});
