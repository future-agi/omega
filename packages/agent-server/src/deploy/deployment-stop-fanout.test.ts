// Deterministic fake controls and Docker; execution belongs on the rig.
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { recordDirectory, withLocalLifecycle } from "./local-record.js";
import { ensureRuntime } from "./local-runtime.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StopState } from "../serve/revision-control.js";
import { resumeDeploymentReplicas, startStoppedEnv, stopDeploymentReplicas, type DeploymentReplica } from "./deployment-stop-fanout.js";
import { deployLocalDocker, resumeLocalDocker, runArgs, stopLocalDocker } from "./local-docker.js";
import { LABELS, readControlCredential, writeControlCredential, readLocalRecord, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";
import { RevisionControlError, readActiveStateForRefresh } from "./revision-control-client.js";
import type { DockerRunner } from "./docker-runner.js";

const controlMocks = vi.hoisted(() => ({ exec: vi.fn(), boundState: vi.fn() }));
const revisionControlExec: typeof import("./revision-control-client.js").revisionControlExec = controlMocks.exec;
vi.mock("./revision-control-client.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./revision-control-client.js")>();
  // Isolate prerequisite state reads from the existing delivery mocks and their one-shot queues.
  return { ...actual, revisionControlExec: (...args: unknown[]) => args[5] === "state" && args[6] !== undefined
    ? controlMocks.boundState() : controlMocks.exec(...args), readActiveStateForRefresh: vi.fn(),
    readBootstrapReceipt: vi.fn(async (...args: Parameters<typeof actual.readBootstrapReceipt>) => {
      const [docker, id, port, credential, expected, generation] = args;
      const reply = await revisionControlExec(docker, id, port, credential, expected, "state");
      return actual.copyActivationReceipt(reply, { operationId: `bootstrap-${reply.runtime.incarnation}`,
        runtime: reply.runtime, expectedAdmissionGeneration: generation });
    }) };
});
vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => undefined) }));
vi.mock("./local-runtime.js", () => ({ chooseRuntime: vi.fn(() => ({})), ensureRuntime: vi.fn(async () => ({ image: "runtime", id: "runtime-id", built: false })) }));
vi.mock("./local-docker-ops.js", async importOriginal => ({
  assertLocalNamespaceOwner: vi.fn(async () => "fixture-owner"), containerAliveFirstTime: vi.fn(async () => true),
  containerRunning: vi.fn(async () => false), existingRevisions: vi.fn(async () => []),
  // The real boot proof, run against the fake Docker below: stop and resume must prove the record's managed container first.
  managedBootProven: (await importOriginal<typeof import("./local-docker-ops.js")>()).managedBootProven,
  pruneUntaggedImages: vi.fn(async () => undefined), readTokenFile: vi.fn(() => "fixture-only-bearer")
}));
const state = { at: "2026-11-16T00:00:00.000Z", by: "operator", reason: "maintenance", cancelInFlight: false };
const request = { by: "operator", reason: "maintenance" };
const credential = `revision-control-${"c".repeat(43)}`;
const runtime = { deploymentId: "fanout-fixture", revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
const fence = { runtime, expectedAdmissionGeneration: 3 };
const replica = (id: string): DeploymentReplica => ({ id, fence });
const allocator = () => { let opSeq = 0; return async () => ++opSeq; };
const cleanups: string[] = [];
const BOOT_IDENTITY = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
const bootIdentityInspect = (id: string) => ["container", "inspect", "--format", BOOT_IDENTITY, id];
/**
 * A genuine managed boot's answer to the identity inspect of the record's managed containerId: that exact id and the labels deploy gave
 * it (managed local-docker, the record's prefix, the deployment name, sha256 of the project's real path, the live revision). Any other
 * call is undefined, so the wrapped fake answers it as before.
 */
function genuineBootIdentity(root: string, name: string, args: readonly string[]) {
  const live = readLocalRecord(root, name), id = live?.managed?.containerId;
  if (live === undefined || id === undefined || args.length !== 5 || args.some((arg, index) => arg !== bootIdentityInspect(id)[index])) return undefined;
  return { code: 0, stdout: JSON.stringify({ id, labels: { [LABELS.managed]: "local-docker", [LABELS.prefix]: live.prefix, [LABELS.name]: live.name,
    [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex"), [LABELS.revision]: String(live.current) } }), stderr: "" };
}
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks();
  for (const directory of cleanups.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("deployment stop fan-out", () => {
  it("starts every replica concurrently, keeps input order, and requires every acknowledgement", async () => {
    const releases = new Map<string, (value: StopState) => void>();
    const control = vi.fn((target: DeploymentReplica) => new Promise<StopState>(resolve => releases.set(target.id, resolve)));
    const pending = stopDeploymentReplicas({ replicas: [replica("a"), replica("b")], control, request, allocateOpSeq: allocator() });
    await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(2));
    expect(control.mock.calls.map(([target]) => target.id)).toEqual(["a", "b"]);
    releases.get("b")!(state); releases.get("a")!(state);
    expect(await pending).toEqual({ complete: true, replicas: ["a", "b"].map(id => ({ id, outcome: "stopped", state, attempts: 1 })) });
    expect(control).toHaveBeenCalledWith(replica("a"), "stop", { ...fence, ...request, opSeq: 1 });
  });

  it("retries a timed-out unknown once and acknowledges the second attempt", async () => {
    vi.useFakeTimers();
    const control = vi.fn<() => Promise<StopState>>().mockRejectedValueOnce(new RevisionControlError("unknown")).mockResolvedValue(state);
    const pending = stopDeploymentReplicas({ replicas: [replica("a")], control, request, allocateOpSeq: allocator(), deadlineMs: 500, retries: 1 });
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toEqual({ complete: true, replicas: [{ id: "a", outcome: "stopped", state, attempts: 2, ambiguous: true }] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["stopped", "resumed", "refused", "unknown"] as const)("keeps earlier ambiguity on a final %s result without tainting other replicas", async outcome => {
    vi.useFakeTimers();
    let attempts = 0;
    const acknowledged = outcome === "resumed" ? null : state;
    const control = vi.fn(async (target: DeploymentReplica): Promise<StopState> => {
      if (target.id === "clean") return acknowledged;
      if (++attempts === 1 || outcome === "unknown") throw new RevisionControlError("unknown");
      if (outcome === "refused") throw { outcome: "refused" };
      return acknowledged;
    });
    const pending = (outcome === "resumed" ? resumeDeploymentReplicas : stopDeploymentReplicas)({
      replicas: [replica("uncertain"), replica("clean")], control, request, allocateOpSeq: allocator()
    });
    await vi.advanceTimersByTimeAsync(30);
    const result = await pending;
    expect(result.complete).toBe(outcome === "stopped" || outcome === "resumed");
    expect(result.replicas[0]).toMatchObject({ id: "uncertain", outcome, attempts: 2, ambiguous: true });
    expect(result.replicas[1]).not.toHaveProperty("ambiguous");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds an unresponsive callback by the overall deadline and ignores late success", async () => {
    vi.useFakeTimers();
    let release!: (value: StopState) => void;
    const control = vi.fn(() => new Promise<StopState>(resolve => { release = resolve; }));
    const pending = stopDeploymentReplicas({ replicas: [replica("hung")], control, request, allocateOpSeq: allocator(), deadlineMs: 100, retries: 1 });
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.complete).toBe(false);
    expect(result.replicas[0]).toMatchObject({ id: "hung", outcome: "unknown" });
    expect(result.replicas[0]!.attempts).toBeGreaterThan(0);
    expect(result.replicas[0]!.attempts).toBeLessThanOrEqual(2);
    release(state); await Promise.resolve();
    expect(result.replicas[0]!.outcome).toBe("unknown");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retry an explicit refusal, while other replicas still acknowledge", async () => {
    const control = vi.fn(async (target: DeploymentReplica) => {
      if (target.id === "stale") throw { outcome: "refused" };
      return state;
    });
    const result = await stopDeploymentReplicas({ replicas: [replica("stale"), replica("live")], control, request, allocateOpSeq: allocator(), retries: 4 });
    expect(result).toEqual({ complete: false, replicas: [
      { id: "stale", outcome: "refused", attempts: 1 }, { id: "live", outcome: "stopped", state, attempts: 1 }
    ] });
    expect(control).toHaveBeenCalledTimes(2);
  });

  it("acknowledges resume only for null state and handles empty deployments", async () => {
    const control = vi.fn(async () => null);
    expect(await resumeDeploymentReplicas({ replicas: [replica("a")], control, request, allocateOpSeq: allocator() })).toEqual({ complete: true,
      replicas: [{ id: "a", outcome: "resumed", state: null, attempts: 1 }] });
    expect(control).toHaveBeenCalledWith(replica("a"), "resume", { ...fence, by: "operator", opSeq: 1 });
    for (const run of [stopDeploymentReplicas, resumeDeploymentReplicas]) {
      expect(await run({ replicas: [], control, request, allocateOpSeq: allocator() })).toEqual({ complete: true, replicas: [] });
    }
    expect((await stopDeploymentReplicas({ replicas: [replica("a")], control, request, allocateOpSeq: allocator(), retries: 0 })).complete).toBe(false);
    expect((await resumeDeploymentReplicas({ replicas: [replica("a")], control: async () => state, request, allocateOpSeq: allocator(), retries: 0 })).complete).toBe(false);
  });

  it("rejects invalid budgets and ignores inherited options, actors, fences and states", async () => {
    const control = vi.fn(async () => state);
    for (const deadlineMs of [0, -1, Infinity, NaN, 0.5]) {
      await expect(stopDeploymentReplicas({ replicas: [replica("a")], control, request, allocateOpSeq: allocator(), deadlineMs })).rejects.toThrow();
    }
    for (const retries of [-1, 0.5, Infinity, 11]) {
      await expect(stopDeploymentReplicas({ replicas: [replica("a")], control, request, allocateOpSeq: allocator(), retries })).rejects.toThrow();
    }
    await expect(stopDeploymentReplicas(Object.create({ replicas: [replica("a")], control, request, allocateOpSeq: allocator() }))).rejects.toThrow();
    await expect(stopDeploymentReplicas({ replicas: [replica("a")], control, request: Object.create(request), allocateOpSeq: allocator() })).rejects.toThrow();
    await expect(stopDeploymentReplicas({ replicas: [{ id: "a", fence: Object.create(fence) }], control, request, allocateOpSeq: allocator() })).rejects.toThrow();
    expect(control).not.toHaveBeenCalled();
    const inherited = Object.create(state) as NonNullable<StopState>;
    expect(await stopDeploymentReplicas({ replicas: [replica("a")], control: async () => inherited, request, allocateOpSeq: allocator(), retries: 0 })).toEqual({
      complete: false, replicas: [{ id: "a", outcome: "unknown", attempts: 1, ambiguous: true }]
    });
  });

  it("returns start-stopped environment entries and puts them after caller overrides", () => {
    expect(startStoppedEnv(null)).toEqual({});
    expect(startStoppedEnv(state)).toEqual({ OMEGA_DEPLOYMENT_STOPPED: "1" });
    const args = runArgs({ container: "test", image: "image", port: 18080, volume: "data", prefix: "unit", name: "test", revision: 1,
      env: { OMEGA_DEPLOYMENT_STOPPED: "0" }, secrets: ["OMEGA_DEPLOYMENT_STOPPED"], stopped: state });
    expect(args.slice(-3)).toEqual(["--env", "OMEGA_DEPLOYMENT_STOPPED=1", "image"]);
  });
});

async function localFixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-stop-fanout-"));
  cleanups.push(directory);
  const root = path.join(directory, "project");
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  const id = "a".repeat(64);
  const record: LocalDeploymentRecord = {
    schema: "omega-local-deployment/1", name: runtime.deploymentId, prefix: "stopunit", port: 18119, volume: "stopunit-data", studio: true, current: 1,
    revisions: [{ revision: 1, container: "stopunit-r1", image: "stopunit:r1", status: "live", createdAt: state.at, bundleSha256: "bundle", contentSha256: "content" }],
    managed: { containerId: id, controlUrl: "http://127.0.0.1:8791", receipt: { runtime, phase: "active", operationId: "boot", committedAdmissionGeneration: 3 } }
  };
  writeLocalRecord(root, record, 0);
  writeControlCredential(root, record.name, 1, credential);
  // These tests isolate delivery; refresh validation/re-election has separate real-client coverage.
  controlMocks.boundState.mockImplementation(async () => readLocalRecord(root, record.name)!.managed!.receipt);
  vi.mocked(readActiveStateForRefresh).mockImplementation(async () => readLocalRecord(root, record.name)!.managed!.receipt);
  const calls: readonly string[][] = [];
  const docker: DockerRunner = async args => {
    (calls as string[][]).push([...args]);
    const proven = genuineBootIdentity(root, record.name, args);
    if (proven !== undefined) return proven;
    let stdout = "";
    if (args[0] === "run" && args.includes("--detach")) stdout = "b".repeat(64);
    // The one fake container answers as the record's live revision of this deployment (managed, prefix, name, the mocked namespace
    // owner, the live revision), which is what the plain-deploy check of the record-named live container reads.
    if (args[0] === "container" && args[1] === "inspect") {
      const live = readLocalRecord(root, record.name);
      stdout = JSON.stringify({ id, labels: { [LABELS.managed]: "local-docker", [LABELS.prefix]: live?.prefix ?? record.prefix, [LABELS.name]: record.name,
        [LABELS.owner]: "fixture-owner", [LABELS.revision]: String(live?.current ?? record.current) } });
    }
    if (args[0] === "run" && args.includes("cat")) stdout = JSON.stringify({ format: "omega-sbom/1", node: "22.23.3", runtime: [], project: [] });
    return { code: 0, stdout, stderr: "" };
  };
  const options = { projectRoot: root, name: record.name, docker, request, retries: 0 };
  return { root, record, docker, calls, options };
}

describe("managed local deployment stop persistence", () => {
  it("refuses unmanaged stop and resume without changing the record or dispatching control when this deployment owns no container", async () => {
    const f = await localFixture();
    const unmanaged = { ...readLocalRecord(f.root, f.record.name)! };
    delete unmanaged.managed;
    writeLocalRecord(f.root, { ...unmanaged, stopped: state, pendingDelivery: { op: "resume", at: state.at } }, unmanaged.generation);
    const file = path.join(recordDirectory(f.root, f.record.name), "deployment.json");
    const before = readFileSync(file, "utf8");
    for (const control of [stopLocalDocker, resumeLocalDocker]) {
      // Flipped by M4a: an unmanaged deployment is no longer refused for lacking managed authority; it is refused here because
      // the fixture's Docker names no container of this deployment, so nothing is stopped and the record is untouched.
      await expect(control(f.options)).rejects.toThrow(/no container|does not own|not name/i);
      expect(readFileSync(file, "utf8")).toBe(before);
    }
    expect(revisionControlExec).not.toHaveBeenCalled();
    expect(f.calls.filter(args => ["stop", "start", "restart", "rm"].includes(args[0]!))).toEqual([]); // only the read-only inspect ran
    expect(existsSync(path.join(recordDirectory(f.root, f.record.name), "lifecycle-lock.json"))).toBe(false);
  });

  it("persists stop intent before exec and clears it only after acknowledged resume", async () => {
    const f = await localFixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.mocked(revisionControlExec).mockImplementation(async () => {
      expect(readLocalRecord(f.root, f.record.name)!.stopped).toMatchObject(request);
      return { stopped: state };
    });
    expect((await stopLocalDocker(f.options)).complete).toBe(true);
    expect(revisionControlExec).toHaveBeenCalledWith(f.docker, f.record.managed!.containerId, 8791, credential, runtime,
      "stop", { ...fence, ...request, opSeq: 1 });
    expect(readLocalRecord(f.root, f.record.name)!.stopped).toMatchObject(request);
    vi.mocked(revisionControlExec).mockRejectedValueOnce(new RevisionControlError("unknown"));
    expect((await resumeLocalDocker(f.options)).complete).toBe(false);
    expect(readLocalRecord(f.root, f.record.name)!.stopped).not.toBeNull();
    expect(readLocalRecord(f.root, f.record.name)).toMatchObject({ pendingDelivery: { op: "resume", at: expect.any(String) } });
    const pendingDelivery = readLocalRecord(f.root, f.record.name)!.pendingDelivery;
    await expect(resumeLocalDocker(f.options)).rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
    vi.mocked(revisionControlExec).mockResolvedValueOnce({ stopped: state });
    expect((await stopLocalDocker(f.options)).complete).toBe(true);
    expect(readLocalRecord(f.root, f.record.name)!.pendingDelivery).toEqual(pendingDelivery);
    await expect(resumeLocalDocker(f.options)).rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
    vi.setSystemTime(Date.now() + 60_001);
    vi.mocked(revisionControlExec).mockResolvedValueOnce({ stopped: state });
    expect((await stopLocalDocker(f.options)).complete).toBe(true);
    expect(readLocalRecord(f.root, f.record.name)).not.toHaveProperty("pendingDelivery");
    vi.mocked(revisionControlExec).mockResolvedValueOnce({ stopped: null });
    expect((await resumeLocalDocker(f.options)).complete).toBe(true);
    expect(readLocalRecord(f.root, f.record.name)!.stopped).toBeNull();
  });

  it("refuses replacement until an uncertain stop is reconciled, then retains stopped replacement authority", async () => {
    const f = await localFixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.mocked(revisionControlExec).mockRejectedValue(new RevisionControlError("unknown"));
    expect((await stopLocalDocker(f.options)).complete).toBe(false);
    const held = readLocalRecord(f.root, f.record.name)!.stopped;
    const pendingDelivery = readLocalRecord(f.root, f.record.name)!.pendingDelivery;
    expect(readLocalRecord(f.root, f.record.name)).toMatchObject({ pendingDelivery: { op: "stop", at: expect.any(String) } });
    await expect(deployLocalDocker({ projectPath: f.root, name: f.record.name, prefix: f.record.prefix, port: f.record.port, docker: f.docker, managedRevision: { expectedAdmissionGeneration: 3 } }))
      .rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
    expect(f.calls).toEqual([bootIdentityInspect(f.record.managed!.containerId)]); // only the boot proof's read-only identity inspect ran
    vi.mocked(revisionControlExec).mockResolvedValueOnce({ stopped: state });
    expect((await stopLocalDocker(f.options)).complete).toBe(true);
    expect(readLocalRecord(f.root, f.record.name)!.pendingDelivery).toEqual(pendingDelivery);
    await expect(deployLocalDocker({ projectPath: f.root, name: f.record.name, prefix: f.record.prefix, port: f.record.port, docker: f.docker, managedRevision: { expectedAdmissionGeneration: 3 } }))
      .rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
    vi.setSystemTime(Date.now() + 60_001);
    vi.mocked(revisionControlExec).mockResolvedValueOnce({ stopped: state });
    expect((await stopLocalDocker(f.options)).complete).toBe(true);
    expect(readLocalRecord(f.root, f.record.name)).not.toHaveProperty("pendingDelivery");
    const replacement = managedReplacement();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] })));
    await deployLocalDocker({ projectPath: f.root, name: f.record.name, prefix: f.record.prefix, port: f.record.port, docker: f.docker, managedRevision: { expectedAdmissionGeneration: 3 } });
    expect(f.calls.find(args => args[0] === "run" && args.includes("--detach"))).toContain("OMEGA_DEPLOYMENT_STOPPED=1");
    const updated = readLocalRecord(f.root, f.record.name)!;
    expect(updated.stopped).toEqual(held);
    expect(updated.managed).toMatchObject({ containerId: replacement.id,
      receipt: { runtime: replacement.runtime, phase: "active", committedAdmissionGeneration: 4 } });
    expect((await resumeLocalDocker(f.options)).complete).toBe(true);
    expect(revisionControlExec).toHaveBeenLastCalledWith(f.docker, replacement.id, 8791, readControlCredential(f.root, f.record.name, 2), replacement.runtime,
      "resume", { runtime: replacement.runtime, expectedAdmissionGeneration: 4, by: request.by, opSeq: 4 });
    expect(readLocalRecord(f.root, f.record.name)!.stopped).toBeNull();
    expect(replacement.stopped).toBeNull();
  });

  it("does not docker-start an old stopped container when replacement fails", async () => {
    const f = await localFixture();
    vi.mocked(revisionControlExec).mockResolvedValueOnce({ stopped: state });
    await stopLocalDocker(f.options);
    // A post-start health failure retains bootstrap authority for reconciliation; exercise definite pre-creation failure here.
    const docker: DockerRunner = async (args, options) => {
      const result = await f.docker(args, options);
      return args[0] === "run" && args.includes("--detach")
        ? { code: 1, stdout: "", stderr: "fixture run failed before creation" } : result;
    };
    await expect(deployLocalDocker({ projectPath: f.root, name: f.record.name, prefix: f.record.prefix, port: f.record.port, docker, managedRevision: { expectedAdmissionGeneration: 3 } })).rejects.toThrow();
    expect(f.calls.some(args => args[0] === "start")).toBe(false);
    expect(readLocalRecord(f.root, f.record.name)!.stopped).not.toBeNull();
    expect(readLocalRecord(f.root, f.record.name)!.current).toBeNull();
  });

  it("does not clear a later writer's stop intent after resume", async () => {
    const f = await localFixture();
    vi.mocked(revisionControlExec).mockResolvedValueOnce({ stopped: state });
    await stopLocalDocker(f.options);
    vi.mocked(revisionControlExec).mockImplementationOnce(async () => {
      const current = readLocalRecord(f.root, f.record.name)!;
      writeLocalRecord(f.root, { ...current, stopped: { ...state, by: "later-operator" } }, current.generation);
      return { stopped: null };
    });
    await expect(resumeLocalDocker(f.options)).rejects.toThrow(/generation/);
    expect(readLocalRecord(f.root, f.record.name)!.stopped!.by).toBe("later-operator");
  });
});

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

function managedReplacement() {
  const replacement = { id: "b".repeat(64), runtime: { ...runtime, revision: 2, runtimeId: "runtime-two", incarnation: "boot-two" }, stopped: state as StopState };
  vi.mocked(revisionControlExec).mockImplementation((async (_docker, id, _port, _bearer, expected, action, body) => {
    expect(id).toBe(replacement.id);
    expect(expected).toMatchObject({ deploymentId: runtime.deploymentId, revision: 2 });
    if (action === "ready") return { phase: "prepared", protocol: 1, runtime: replacement.runtime };
    if (action === "activate" || action === "state") return { phase: "active", runtime: replacement.runtime,
      operationId: action === "state" ? `bootstrap-${replacement.runtime.incarnation}` : (body as { operationId: string }).operationId,
      committedAdmissionGeneration: 4 };
    expect(body).toMatchObject({ runtime: replacement.runtime, expectedAdmissionGeneration: 4 });
    replacement.stopped = action === "stop" ? state : null;
    return { stopped: replacement.stopped };
  }) as typeof revisionControlExec);
  return replacement;
}

const lockPath = (f: Awaited<ReturnType<typeof localFixture>>) => path.join(recordDirectory(f.root, f.record.name), "lifecycle-lock.json");

describe("default-retry real-client delivery ambiguity", () => {
  it.each(["stop", "resume"] as const)("keeps the fence when a %s retry acknowledges before the first delivery finishes", async action => {
    const f = await localFixture(), entered = barrier(), release = barrier(), delivered = barrier();
    const actual = await vi.importActual<typeof import("./revision-control-client.js")>("./revision-control-client.js");
    vi.mocked(revisionControlExec).mockImplementation(actual.revisionControlExec);
    if (action === "resume") writeLocalRecord(f.root, { ...readLocalRecord(f.root, f.record.name)!, stopped: state }, 1);
    let live: StopState = action === "stop" ? null : state, lateDelivered = false;
    const calls: string[] = [];
    // The identity inspect the boot proof makes is answered as the genuine boot answers it; every exec goes to the scripted fake below.
    const docker: DockerRunner = async (args, options) => genuineBootIdentity(f.root, f.record.name, args) ?? exec(args, options);
    const exec: DockerRunner = async (args, options) => {
      expect(args[0]).toBe("exec");
      expect(options?.timeoutMs).toBe(3000);
      const verb = args.at(-2)!;
      calls.push(verb);
      if (calls.length === 1) {
        entered.release(); await release.promise;
        lateDelivered = true; delivered.release();
      }
      live = verb === "stop" ? state : null;
      return { code: 0, stdout: JSON.stringify({ status: 200, body: { stopped: live } }), stderr: "" };
    };
    // Deliberately omit retries and deadlineMs: exercise the real client's default retry path.
    const options = { projectRoot: f.root, name: f.record.name, docker, request };
    vi.useFakeTimers();
    const pending = (action === "stop" ? stopLocalDocker : resumeLocalDocker)(options);
    await entered.promise;
    const held = readLocalRecord(f.root, f.record.name)!.pendingDelivery;
    try {
      await vi.advanceTimersByTimeAsync(3026);
      const result = await pending;
      expect(result.complete).toBe(true);
      expect(calls).toEqual([action, action]);
      expect(lateDelivered).toBe(false);
      expect(readLocalRecord(f.root, f.record.name)!.pendingDelivery).toEqual(held);
      expect(result.replicas[0]).toMatchObject({ outcome: action === "stop" ? "stopped" : "resumed", attempts: 2, ambiguous: true });
      expect(existsSync(lockPath(f))).toBe(false);
      await expect(resumeLocalDocker(options)).rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
      await expect(deployLocalDocker({ projectPath: f.root, name: f.record.name, docker }))
        .rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
      expect((await stopLocalDocker(options)).complete).toBe(true);
      expect(readLocalRecord(f.root, f.record.name)!.pendingDelivery).toEqual(held);
      release.release(); await delivered.promise;
      await Promise.resolve();
      expect(readLocalRecord(f.root, f.record.name)!.pendingDelivery).toEqual(held);
      await vi.advanceTimersByTimeAsync(Date.parse(held!.at) + 59_999 - Date.now());
      expect((await stopLocalDocker(options)).complete).toBe(true);
      expect(readLocalRecord(f.root, f.record.name)!.pendingDelivery).toEqual(held);
      await vi.advanceTimersByTimeAsync(2);
      await expect(resumeLocalDocker(options)).rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
      expect((await stopLocalDocker(options)).complete).toBe(true);
      expect(readLocalRecord(f.root, f.record.name)).not.toHaveProperty("pendingDelivery");
      expect((await resumeLocalDocker(options)).complete).toBe(true);
      expect(readLocalRecord(f.root, f.record.name)!.stopped).toBeNull();
      expect(live).toBeNull();
    } finally { release.release(); await delivered.promise; await pending; }
  });
});

describe("deployment lifecycle serialization", () => {
  it("queues a stop between redeploy record read and replacement start, then delivers to the replacement", async () => {
    const f = await localFixture(), entered = barrier(), release = barrier();
    const replacement = managedReplacement();
    replacement.stopped = null;
    vi.mocked(ensureRuntime).mockImplementationOnce(async () => {
      entered.release(); await release.promise;
      return { image: "runtime", id: "runtime-id", nodeVersion: "22.23.3", built: false };
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] })));
    const deploying = deployLocalDocker({ projectPath: f.root, name: f.record.name, prefix: f.record.prefix, port: f.record.port, docker: f.docker, managedRevision: { expectedAdmissionGeneration: 3 } });
    await entered.promise;
    const stopping = stopLocalDocker(f.options);
    const stopped = stopping.then(value => ({ value }), error => ({ error }));
    try {
      await Promise.resolve(); await Promise.resolve();
      expect(revisionControlExec).not.toHaveBeenCalled();
      expect(readLocalRecord(f.root, f.record.name)!.stopped).toBeUndefined();
    } finally { release.release(); }
    await deploying;
    expect(await stopped).toMatchObject({ value: { complete: true } });
    expect(revisionControlExec).toHaveBeenLastCalledWith(f.docker, replacement.id, 8791, readControlCredential(f.root, f.record.name, 2), replacement.runtime,
      "stop", { runtime: replacement.runtime, expectedAdmissionGeneration: 4, ...request, opSeq: 1 });
    expect(replacement.stopped).toEqual(state);
    expect(readLocalRecord(f.root, f.record.name)!.stopped).toMatchObject(request);
    expect(existsSync(lockPath(f))).toBe(false);
  });

  it.each([false, true])("serializes delayed stop delivery and resume (fanout deadline elapsed: %s)", async expired => {
    const f = await localFixture(), entered = barrier(), release = barrier();
    let live: StopState = null;
    vi.useFakeTimers();
    vi.mocked(revisionControlExec).mockImplementation(async (_docker, _id, _port, _bearer, _expected, action) => {
      if (action === "stop") { entered.release(); await release.promise; live = state; }
      else live = null;
      return { stopped: live };
    });
    const stopping = stopLocalDocker({ ...f.options, deadlineMs: 100 });
    await entered.promise;
    if (expired) await vi.advanceTimersByTimeAsync(101);
    const resuming = resumeLocalDocker(f.options);
    const resumed = resuming.then(value => ({ value }), error => ({ error }));
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(revisionControlExec).toHaveBeenCalledTimes(1);
      expect(readLocalRecord(f.root, f.record.name)!.stopped).toMatchObject(request);
    } finally { release.release(); }
    expect((await stopping).complete).toBe(!expired);
    await vi.advanceTimersByTimeAsync(50);
    if (expired) {
      expect(await resumed).toMatchObject({ error: { message: expect.stringMatching(/previous stop\/resume delivery unresolved; run stop again/i) } });
      expect(revisionControlExec).toHaveBeenCalledTimes(1);
      expect(live).toEqual(state);
      expect(readLocalRecord(f.root, f.record.name)).toMatchObject({ stopped: request, pendingDelivery: { op: "stop" } });
    } else {
      expect(await resumed).toMatchObject({ value: { complete: true } });
      expect(revisionControlExec).toHaveBeenCalledTimes(2);
      expect(live).toBeNull();
      expect(readLocalRecord(f.root, f.record.name)!.stopped).toBeNull();
    }
    expect(existsSync(lockPath(f))).toBe(false);
  });

  it("does not publish a replacement whose activation receipt mismatches the request", async () => {
    const f = await localFixture();
    writeLocalRecord(f.root, { ...readLocalRecord(f.root, f.record.name)!, stopped: state }, 1);
    const replacement = managedReplacement();
    vi.mocked(revisionControlExec).mockImplementation((async (_docker, _id, _port, _bearer, _expected, action = "ready") => action === "ready"
      ? { phase: "prepared", protocol: 1, runtime: replacement.runtime }
      : { phase: "active", runtime: replacement.runtime, operationId: "not-the-request", committedAdmissionGeneration: 4 }) as typeof revisionControlExec);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] })));
    await expect(deployLocalDocker({ projectPath: f.root, name: f.record.name, prefix: f.record.prefix, port: f.record.port + 1, docker: f.docker,
      managedRevision: { expectedAdmissionGeneration: 3 } })).rejects.toThrow(/reconciliation/);
    const current = readLocalRecord(f.root, f.record.name)!;
    expect(current.current).toBe(1);
    expect(current.pendingCutover).toMatchObject({ candidateContainerId: replacement.id });
    expect(current.managed).toEqual(f.record.managed);
    expect(current.stopped).toEqual(state);
    expect(existsSync(lockPath(f))).toBe(false);
  });

  it.each(["dead-pid", "ownerless", "partial"])("reclaims a %s lifecycle lock", async kind => {
    const f = await localFixture();
    const originalKill = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === 2147483647) throw Object.assign(new Error("fixture process is gone"), { code: "ESRCH" });
      return originalKill(pid, signal);
    });
    writeFileSync(lockPath(f), kind === "partial" ? "{" : JSON.stringify({ ...(kind === "dead-pid" ? { pid: 2147483647 } : {}),
      startedAt: Date.now(), op: "deploy" }));
    try {
      vi.mocked(revisionControlExec).mockResolvedValue({ stopped: state });
      expect((await stopLocalDocker(f.options)).complete).toBe(true);
      expect(readLocalRecord(f.root, f.record.name)!.stopped).toMatchObject(request);
      expect(existsSync(lockPath(f))).toBe(false);
    } finally { kill.mockRestore(); }
  });

  it.each([0, 600001])("bounds waiting for a live lock aged %s ms without changing the record, Docker or delivery", async age => {
    const f = await localFixture();
    const held = JSON.stringify({ pid: process.pid, startedAt: Date.now() - age, op: "deploy" });
    const before = readLocalRecord(f.root, f.record.name);
    writeFileSync(lockPath(f), held);
    const { utimesSync } = await import("node:fs");
    const modified = new Date(Date.now() - age); utimesSync(lockPath(f), modified, modified);
    vi.useFakeTimers();
    const operations = [stopLocalDocker(f.options), resumeLocalDocker(f.options),
      deployLocalDocker({ projectPath: f.root, name: f.record.name, prefix: f.record.prefix, port: f.record.port, docker: f.docker, managedRevision: { expectedAdmissionGeneration: 3 } })];
    const errors = operations.map(pending => expect(pending).rejects.toThrow(/deployment lifecycle busy/i));
    await vi.advanceTimersByTimeAsync(5001);
    await Promise.all(errors);
    expect(readLocalRecord(f.root, f.record.name)).toEqual(before);
    expect(readFileSync(lockPath(f), "utf8")).toBe(held);
    expect(revisionControlExec).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  });

  it.each([false, true])("directory and manifest inputs share one lifecycle lock (explicit name: %s)", async explicit => {
    const f = await localFixture(), entered = barrier(), release = barrier();
    const manifest = path.join(f.root, "omega.studio.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), name: f.record.name }));
    managedReplacement();
    vi.mocked(ensureRuntime).mockImplementationOnce(async () => {
      entered.release(); await release.promise;
      return { image: "runtime", id: "runtime-id", nodeVersion: "22.23.3", built: false };
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] })));
    const options = { prefix: f.record.prefix, port: f.record.port, docker: f.docker, managedRevision: { expectedAdmissionGeneration: 3 }, ...(explicit ? { name: f.record.name } : {}) };
    const deploying = deployLocalDocker({ ...options, projectPath: f.root });
    try {
      await entered.promise;
      const held = readFileSync(lockPath(f), "utf8"), before = readLocalRecord(f.root, f.record.name);
      vi.useFakeTimers();
      const refused = expect(deployLocalDocker({ ...options, projectPath: manifest })).rejects.toThrow(/deployment lifecycle busy/i);
      await vi.advanceTimersByTimeAsync(5001);
      await refused;
      expect(ensureRuntime).toHaveBeenCalledTimes(1);
      expect(readFileSync(lockPath(f), "utf8")).toBe(held);
      expect(readLocalRecord(f.root, f.record.name)).toEqual(before);
    } finally { vi.useRealTimers(); release.release(); await deploying; }
    expect(readLocalRecord(f.root, f.record.name)!.current).toBe(2);
    expect(existsSync(lockPath(f))).toBe(false);
  });

  it("records the holder, isolates deployments, and releases on failure without removing a successor", async () => {
    const f = await localFixture();
    await expect(withLocalLifecycle(f.root, f.record.name, "deploy", async () => {
      expect(JSON.parse(readFileSync(lockPath(f), "utf8"))).toMatchObject({ pid: process.pid, startedAt: expect.any(Number), op: "deploy" });
      expect(await withLocalLifecycle(f.root, "another-deployment", "stop", async () => "independent")).toBe("independent");
      throw new Error("fixture failure");
    })).rejects.toThrow("fixture failure");
    expect(existsSync(lockPath(f))).toBe(false);
    const successor = JSON.stringify({ pid: process.pid, startedAt: Date.now(), op: "resume", owner: "successor" });
    await withLocalLifecycle(f.root, f.record.name, "stop", async () => { writeFileSync(lockPath(f), successor); });
    expect(readFileSync(lockPath(f), "utf8")).toBe(successor);
  });
});

describe("local stop/resume validation before persistence", () => {
  for (const action of ["stop", "resume"] as const) {
    for (const recovery of ["resume", "deploy"] as const) {
      it.each([{ deadlineMs: 0 }, { retries: -1 }])(`rejects ${action} budget %j without changing record bytes or blocking ${recovery}`, async budget => {
        vi.mocked(revisionControlExec).mockReset();
        const f = await localFixture();
        if (action === "resume") writeLocalRecord(f.root, { ...readLocalRecord(f.root, f.record.name)!, stopped: state }, 1);
        const file = path.join(recordDirectory(f.root, f.record.name), "deployment.json");
        const before = readFileSync(file, "utf8");
        await expect((action === "stop" ? stopLocalDocker : resumeLocalDocker)({ ...f.options, ...budget }))
          .rejects.toThrow("Invalid deployment fan-out options.");
        expect(readFileSync(file, "utf8")).toBe(before);
        expect(readLocalRecord(f.root, f.record.name)).not.toHaveProperty("pendingDelivery");
        expect(revisionControlExec).not.toHaveBeenCalled();
        expect(f.calls).toEqual([bootIdentityInspect(f.record.managed!.containerId)]); // only the boot proof's read-only identity inspect ran
        expect(existsSync(lockPath(f))).toBe(false);
        if (recovery === "resume") {
          vi.mocked(revisionControlExec).mockResolvedValue({ stopped: null });
          await expect(resumeLocalDocker(f.options)).resolves.toMatchObject({ complete: true });
          expect(readLocalRecord(f.root, f.record.name)!.stopped).toBeNull();
        } else {
          const replacement = managedReplacement();
          replacement.stopped = action === "resume" ? state : null;
          vi.stubGlobal("fetch", vi.fn(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] })));
          await expect(deployLocalDocker({ projectPath: f.root, name: f.record.name, prefix: f.record.prefix,
            port: f.record.port, docker: f.docker, managedRevision: { expectedAdmissionGeneration: 3 } }))
            .resolves.toMatchObject({ revision: 2 });
          expect(readLocalRecord(f.root, f.record.name)).toMatchObject({ current: 2, managed: { containerId: replacement.id } });
        }
        expect(readLocalRecord(f.root, f.record.name)).not.toHaveProperty("pendingDelivery");
        expect(existsSync(lockPath(f))).toBe(false);
      });
    }

    it(`rejects an inherited ${action} actor before even persisting the refreshed receipt`, async () => {
      vi.mocked(revisionControlExec).mockReset();
      const f = await localFixture();
      if (action === "resume") writeLocalRecord(f.root, { ...readLocalRecord(f.root, f.record.name)!, stopped: state }, 1);
      const file = path.join(recordDirectory(f.root, f.record.name), "deployment.json");
      const before = readFileSync(file, "utf8");
      await expect((action === "stop" ? stopLocalDocker : resumeLocalDocker)({ ...f.options, request: Object.create(request) }))
        .rejects.toThrow();
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(readLocalRecord(f.root, f.record.name)).not.toHaveProperty("pendingDelivery");
      expect(revisionControlExec).not.toHaveBeenCalled();
      expect(f.calls).toEqual([bootIdentityInspect(f.record.managed!.containerId)]); // only the boot proof's read-only identity inspect ran
      expect(existsSync(lockPath(f))).toBe(false);
      vi.mocked(revisionControlExec).mockResolvedValue({ stopped: null });
      await expect(resumeLocalDocker(f.options)).resolves.toMatchObject({ complete: true });
    });
  }
});
