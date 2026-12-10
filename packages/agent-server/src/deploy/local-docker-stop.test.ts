// Deterministic fake Docker transport, REAL revisionControlExec deadlines and validation; rig only.
import { createHash } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StopState } from "../serve/revision-control.js";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { deployLocalDocker, resumeLocalDocker, stopLocalDocker } from "./local-docker.js";
import { readLocalRecord, recordDirectory, withLocalLifecycle, writeControlCredential, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";
import { LABELS, localRecordGeneration, readControlCredential, retireManagedBoots } from "./local-record.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));

// Synthetic per-revision credential; neither revision-control transport nor its timers are mocked.
const credential = `revision-control-${"c".repeat(43)}`;
const cleanups: string[] = [];
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllGlobals();
  for (const directory of cleanups.splice(0)) await rm(directory, { recursive: true, force: true });
});
const state = { at: "2026-11-16T00:00:00.000Z", by: "operator", reason: "maintenance", cancelInFlight: false };
const request = { by: "operator", reason: "maintenance" };
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
async function fixture(stopped: StopState) {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-stop-client-"));
  cleanups.push(directory);
  const root = path.join(directory, "project");
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  const runtime = { deploymentId: "stop-client-fixture", revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
  const record: LocalDeploymentRecord = {
    schema: "omega-local-deployment/1", name: runtime.deploymentId, prefix: "stopunit", port: 18119,
    volume: "stopunit-data", studio: true, current: 1, stopped,
    revisions: [{ revision: 1, container: "stopunit-r1", image: "stopunit:r1", status: "live", createdAt: state.at,
      bundleSha256: "bundle", contentSha256: "content" }],
    managed: { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:8791",
      receipt: { runtime, phase: "active", operationId: `bootstrap-${runtime.incarnation}`, committedAdmissionGeneration: 3 } }
  };
  writeLocalRecord(root, record, 0);
  writeControlCredential(root, record.name, 1, credential);
  return { root, record };
}
const envelope = (stopped: StopState): DockerResult => ({ code: 0, stdout: JSON.stringify({ status: 200, body: { stopped } }), stderr: "" });
// Keep mutation timing/counters unchanged while the real client validates the prerequisite state read.
const withState = (f: Awaited<ReturnType<typeof fixture>>, docker: DockerRunner): DockerRunner => async (args, options) =>
  args[0] === "exec" && args.at(-2) === "state"
    ? { code: 0, stdout: JSON.stringify({ status: 200, body: f.record.managed!.receipt }), stderr: "" }
    : docker(args, options);
// The identity inspect stop/resume makes before anything is exec'd into record.managed.containerId (managedBootProven).
const BOOT_IDENTITY = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
const isBootIdentity = (args: readonly string[]) =>
  args[0] === "container" && args[1] === "inspect" && args[2] === "--format" && args[3] === BOOT_IDENTITY && args.length === 5;
// Answer that inspect for the record's managed containerId exactly as a genuine boot of its live revision would (its exact id, and
// the labels a real deploy stamps: managed, this prefix and name, this project's owner, the live revision), before the inner fake
// sees anything, so the inner fake's call counters and expectations stay untouched.
const withIdentity = (f: Awaited<ReturnType<typeof fixture>>, docker: DockerRunner): DockerRunner => async (args, options) =>
  isBootIdentity(args) && args[4] === f.record.managed!.containerId
    ? { code: 0, stdout: JSON.stringify({ id: args[4], labels: {
      [LABELS.managed]: "local-docker", [LABELS.prefix]: f.record.prefix, [LABELS.name]: f.record.name,
      [LABELS.owner]: createHash("sha256").update(realpathSync(f.root)).digest("hex"),
      [LABELS.revision]: String(f.record.managed!.receipt.runtime.revision) } }), stderr: "" }
    : docker(args, options);

describe("local stop unresolved real-client delivery", () => {
  it.each(["stop", "resume"] as const)("a late %s callback stays fenced through early stop acknowledgements until bounded quiescence and a further stop", async action => {
    const f = await fixture(action === "stop" ? null : state), entered = barrier(), release = barrier(), delivered = barrier();
    let live: StopState = action === "stop" ? null : state;
    const calls: string[] = [];
    const docker: DockerRunner = async (args, options) => {
      expect(args[0]).toBe("exec");
      expect(args.slice(0, 5)).toEqual(["exec", "-i", "-u", "0", f.record.managed!.containerId]);
      expect(JSON.parse(options!.input as string)).toMatchObject({ credential, request: { runtime: f.record.managed!.receipt.runtime } });
      expect(options?.env).toBeUndefined();
      expect(options?.timeoutMs).toBe(3000);
      const verb = args.at(-2)!;
      calls.push(verb);
      if (calls.length === 1) {
        expect(verb).toBe(action);
        entered.release(); await release.promise;
        live = verb === "stop" ? state : null;
        delivered.release();
      } else live = verb === "stop" ? state : null;
      return envelope(live);
    };
    const options = { projectRoot: f.root, name: f.record.name, docker: withState(f, withIdentity(f, docker)), request, retries: 0, deadlineMs: 4500 };
    vi.useFakeTimers();
    const pending = (action === "stop" ? stopLocalDocker : resumeLocalDocker)(options);
    await entered.promise;
    const overlapping = resumeLocalDocker(options).then(value => ({ value }), error => ({ error }));
    try {
      // The real client's 3000ms deadline expires while the Docker callback remains outstanding.
      await vi.advanceTimersByTimeAsync(3001);
      expect(await pending).toMatchObject({ complete: false, replicas: [{ outcome: "unknown" }] });
      await vi.advanceTimersByTimeAsync(50);
      expect(await overlapping).toMatchObject({ error: { message: expect.stringMatching(/previous stop\/resume delivery unresolved; run stop again/i) } });
      expect(calls).toEqual([action]);
      const held = readLocalRecord(f.root, f.record.name)!;
      expect(held).toMatchObject({ stopped: request, pendingDelivery: { op: action, at: expect.any(String) } });
      expect(existsSync(path.join(recordDirectory(f.root, f.record.name), "lifecycle-lock.json"))).toBe(false);
      for (const projectPath of [f.root, path.join(f.root, "omega.studio.json")]) {
        await expect(deployLocalDocker({ projectPath, name: f.record.name, docker }))
          .rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
      }
      await expect(deployLocalDocker({ projectPath: f.root, name: f.record.name, docker, imageUri: "fixture/image:latest" }))
        .rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
      expect(calls).toEqual([action]);
      expect(readLocalRecord(f.root, f.record.name)).toEqual(held);
      // A retry acknowledges BEFORE the old remote operation is released, so it proves no ordering.
      expect((await stopLocalDocker(options)).complete).toBe(true);
      const guarded = readLocalRecord(f.root, f.record.name)!;
      expect(guarded.pendingDelivery).toEqual(held.pendingDelivery);
      expect(live).toEqual(state);
      await expect(resumeLocalDocker(options)).rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
      for (const projectPath of [f.root, path.join(f.root, "omega.studio.json")]) {
        await expect(deployLocalDocker({ projectPath, name: f.record.name, docker }))
          .rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
      }
      await expect(deployLocalDocker({ projectPath: f.root, name: f.record.name, docker, imageUri: "fixture/image:latest" }))
        .rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
      expect(calls).toEqual([action, "stop"]);
      release.release(); await delivered.promise;
      await Promise.resolve(); await Promise.resolve();
      expect(live).toEqual(action === "stop" ? state : null);
      expect(readLocalRecord(f.root, f.record.name)).toEqual(guarded); // Late delivery cannot silently resolve the durable guard.
      await vi.advanceTimersByTimeAsync(Date.parse(held.pendingDelivery!.at) + 59_999 - Date.now());
      expect((await stopLocalDocker(options)).complete).toBe(true);
      expect(readLocalRecord(f.root, f.record.name)!.pendingDelivery).toEqual(held.pendingDelivery);
      await vi.advanceTimersByTimeAsync(1);
      // Time alone cannot clear uncertainty: require a fresh acknowledged stop after the bound.
      await expect(resumeLocalDocker(options)).rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
      await expect(deployLocalDocker({ projectPath: f.root, name: f.record.name, docker }))
        .rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
      expect((await stopLocalDocker(options)).complete).toBe(true);
      expect(readLocalRecord(f.root, f.record.name)).not.toHaveProperty("pendingDelivery");
      expect(readLocalRecord(f.root, f.record.name)!.stopped).toMatchObject(request);
      expect(live).toEqual(state);
      expect((await resumeLocalDocker(options)).complete).toBe(true);
      expect(readLocalRecord(f.root, f.record.name)!.stopped).toBeNull();
      expect(live).toBeNull();
      expect(calls).toEqual([action, "stop", "stop", "stop", "resume"]);
    } finally { release.release(); await delivered.promise; await pending; await vi.advanceTimersByTimeAsync(50); await overlapping; }
  });

  it("keeps transport-unknown stop intent until bounded quiescence and restarts the bound for a new unknown delivery", async () => {
    const f = await fixture(null);
    vi.useFakeTimers();
    let fail = true;
    const docker: DockerRunner = vi.fn(async () => fail
      ? { code: 1, stdout: "", stderr: "fixture transport failure" } : envelope(state));
    const options = { projectRoot: f.root, name: f.record.name, docker: withState(f, withIdentity(f, docker)), request, retries: 0 };
    expect((await stopLocalDocker(options)).complete).toBe(false);
    expect(readLocalRecord(f.root, f.record.name)).toMatchObject({ stopped: request, pendingDelivery: { op: "stop" } });
    await expect(resumeLocalDocker(options)).rejects.toThrow(/previous stop\/resume delivery unresolved; run stop again/i);
    expect(docker).toHaveBeenCalledTimes(1);
    const held = readLocalRecord(f.root, f.record.name)!.pendingDelivery;
    fail = false;
    expect((await stopLocalDocker(options)).complete).toBe(true);
    expect(readLocalRecord(f.root, f.record.name)!.pendingDelivery).toEqual(held);
    await vi.advanceTimersByTimeAsync(60_000);
    fail = true;
    expect((await stopLocalDocker(options)).complete).toBe(false);
    const renewed = readLocalRecord(f.root, f.record.name)!.pendingDelivery;
    expect(renewed).toEqual({ op: "stop", at: new Date().toISOString() });
    expect(renewed).not.toEqual(held);
    fail = false;
    expect((await stopLocalDocker(options)).complete).toBe(true);
    expect(readLocalRecord(f.root, f.record.name)!.pendingDelivery).toEqual(renewed);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await stopLocalDocker(options)).complete).toBe(true);
    expect(readLocalRecord(f.root, f.record.name)).not.toHaveProperty("pendingDelivery");
  });
});

describe("lifecycle release under record-lock contention", () => {
  it.each([
    { fail: false, successor: false }, { fail: true, successor: false },
    { fail: false, successor: true }, { fail: true, successor: true }
  ])("retries beyond five seconds, preserves the result and checks the owner: %j", async ({ fail, successor }) => {
    const f = await fixture(null), entered = barrier(), finish = barrier();
    const directory = recordDirectory(f.root, f.record.name);
    const lifecycle = path.join(directory, "lifecycle-lock.json"), recordLock = path.join(directory, "record-lock");
    const failure = new Error("fixture operation failure");
    let settled = false;
    vi.useFakeTimers();
    const running = withLocalLifecycle(f.root, f.record.name, "stop", async () => {
      entered.release(); await finish.promise;
      if (fail) throw failure;
      return "operation result";
    }).then(value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
    await entered.promise;
    const owner = readFileSync(lifecycle, "utf8");
    // A populated, live-PID record lock is never reclaimed by elapsed time alone.
    mkdirSync(recordLock);
    writeFileSync(path.join(recordLock, `${process.pid}-${Date.now()}-00000000-0000-0000-0000-000000000001`), "");
    try {
      finish.release();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(settled).toBe(false);
      expect(readFileSync(lifecycle, "utf8")).toBe(owner);
      const replacement = JSON.stringify({ pid: process.pid, startedAt: Date.now(), op: "resume", owner: "successor" });
      if (successor) writeFileSync(lifecycle, replacement);
      rmSync(recordLock, { recursive: true, force: true });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await running).toEqual(fail ? { error: failure } : { value: "operation result" });
      if (successor) expect(readFileSync(lifecycle, "utf8")).toBe(replacement);
      else expect(existsSync(lifecycle)).toBe(false);
    } finally {
      finish.release(); rmSync(recordLock, { recursive: true, force: true });
      await vi.advanceTimersByTimeAsync(1_000); await running;
    }
  });
});

// Real deploy/teardown and control client with simulated Docker/health/images, not a live runtime proof.
async function managedFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-stop-retirement-"));
  cleanups.push(root);
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] })));
  const name = "stop-retirement", control = controlExecFake(), calls: string[][] = [];
  type Labels = Record<string, string>;
  const containers = new Map<string, { labels: Labels; id: string; running: boolean }>();
  const volumes = new Map<string, { labels: Labels; createdAt: string }>();
  const sim = { failRemove: false, unknownStop: false, stopped: null as StopState };
  let serial = 0;
  const labelsFrom = (args: readonly string[]): Labels => Object.fromEntries(args.flatMap((arg, index) =>
    arg === "--label" ? [args[index + 1]!.split(/=(.*)/s).slice(0, 2)] : []));
  const matches = (itemName: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return itemName.includes(filter.slice(5));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6), key = filter.slice(6, at);
    return Object.hasOwn(labels, key) && labels[key] === filter.slice(at + 1);
  });
  const ok: DockerResult = { code: 0, stdout: "", stderr: "" };
  const wrapped = control.wrap(async args => {
    const result = (stdout: string): DockerResult => ({ ...ok, stdout });
    if (args[0] === "network" && args[1] === "ls") return ok;
    if (args[0] === "image" && args[1] === "inspect") return result(JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"]
    } }]));
    if (args[0] === "image" && ["ls", "rm", "prune"].includes(args[1]!)) return ok;
    if (args[0] === "container" && args[1] === "ls") return result([...containers]
      .filter(([itemName, item]) => matches(itemName, item.labels, args)).map(([itemName]) => itemName).join("\n"));
    if (args[0] === "volume" && args[1] === "ls") return result([...volumes]
      .filter(([itemName, item]) => matches(itemName, item.labels, args)).map(([itemName]) => itemName).join("\n"));
    if (args[0] === "volume" && args[1] === "create") {
      const volume = args.at(-1)!;
      if (!volumes.has(volume)) volumes.set(volume, { labels: labelsFrom(args), createdAt: `created-${++serial}` });
      return result(volume);
    }
    if (args[0] === "volume" && args[1] === "inspect") {
      const volume = volumes.get(args.at(-1)!);
      if (!volume) return { code: 1, stdout: "", stderr: "No such volume" };
      return result(JSON.stringify(args[args.indexOf("--format") + 1]!.includes(".CreatedAt") ? volume : volume.labels));
    }
    if (args[0] === "run" && args.includes("--detach")) {
      const id = (++serial).toString(16).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, { labels: labelsFrom(args), id, running: true });
      sim.stopped = args.includes("OMEGA_DEPLOYMENT_STOPPED=1") ? state : null;
      return result(id);
    }
    const found = [...containers].find(([itemName, item]) => itemName === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: "No such container" };
      const format = args[args.indexOf("--format") + 1]!;
      if (format.includes(".Id")) return result(JSON.stringify({ id: found[1].id, labels: found[1].labels }));
      if (format.includes("Labels")) return result(JSON.stringify(found[1].labels));
      if (format.includes(".State.Status")) return result(found[1].running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${found[1].running} 0` : String(found[1].running));
    }
    if (args[0] === "stop" || args[0] === "start") { if (found) found[1].running = args[0] === "start"; return ok; }
    if (args[0] === "rm") {
      if (sim.failRemove) return { code: 1, stdout: "", stderr: "Simulated removal failure" };
      for (const ref of args.slice(1)) for (const [itemName, item] of containers) {
        if (itemName === ref || item.id === ref) { containers.delete(itemName); control.boots.delete(item.id); }
      }
      return ok;
    }
    if (args[0] === "logs") return ok;
    throw new Error(`Unexpected scripted Docker operation: ${args[0]} ${args[1]}`);
  });
  const read = () => readLocalRecord(root, name)!;
  const docker: DockerRunner = loopbackGateFake(async (args, options) => {
    calls.push([...args]);
    const verb = args.at(-2);
    if (args[0] === "exec" && (verb === "stop" || verb === "resume")) {
      const boot = control.boots.get(args[4]!)!, input = JSON.parse(options!.input as string);
      expect(input.credential).toBe(readControlCredential(root, name, boot.runtime.revision));
      if (boot.reply.phase !== "active" || JSON.stringify(input.request.runtime) !== JSON.stringify(boot.reply.runtime) ||
          input.request.expectedAdmissionGeneration !== boot.reply.committedAdmissionGeneration) {
        return { ...ok, stdout: JSON.stringify({ status: 409, body: {} }) };
      }
      // A refresh must already be durably published when the mutation is dispatched.
      expect(read().managed!.receipt).toEqual(boot.reply);
      sim.stopped = verb === "stop" ? state : null;
      if (verb === "stop" && sim.unknownStop) return { code: 1, stdout: "", stderr: "Lost stop response" };
      return envelope(sim.stopped);
    }
    return wrapped(args, options);
  });
  const launch = (generation = 0, port = 18451) => deployLocalDocker({ projectPath: root, name, port, docker, healthTimeoutMs: 1,
    managedRevision: { expectedAdmissionGeneration: generation } });
  const options = { projectRoot: root, name, docker, request, retries: 0 };
  const teardown = () => teardownLocalDocker({ projectRoot: root, name, docker, keepData: true });
  return { root, name, read, launch, options, teardown, calls, control, sim, containers, volumes };
}
// A replacement runner still gets the boot identity inspect answered by the stateful fixture, which holds the labels the real deploy stamped.
const withFixtureIdentity = (f: Awaited<ReturnType<typeof managedFixture>>, docker: DockerRunner): DockerRunner => async (args, options) =>
  isBootIdentity(args) ? f.options.docker(args, options) : docker(args, options);

describe("managed stop authority refresh and boot retirement", () => {
  it.each(["stop", "resume"] as const)("acknowledges %s after a different-port managed parallel cutover using its persisted UUID receipt", async action => {
    const f = await managedFixture(), first = await f.launch();
    if (action === "resume") expect((await stopLocalDocker(f.options)).complete).toBe(true);
    const before = f.read();
    f.calls.length = 0;
    const next = await f.launch(before.managed!.receipt.committedAdmissionGeneration, first.port + 1);
    const cutover = f.read(), managed = cutover.managed!;
    expect(next.port).not.toBe(first.port);
    expect(next.previousRevision).toBe(first.revision);
    expect(next.revision).toBe(first.revision + 1);
    expect(managed.containerId).not.toBe(before.managed!.containerId);
    expect(managed.receipt.operationId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(managed.receipt.committedAdmissionGeneration).toBe(before.managed!.receipt.committedAdmissionGeneration + 1);
    expect(f.calls.find(args => args[0] === "run" && args.includes("--detach"))).toContain("candidate");
    expect(f.calls.some(args => args[0] === "exec" && args.at(-2) === "activate")).toBe(true);
    if (action === "resume") {
      expect(cutover.stopped).toEqual(before.stopped);
      expect(f.calls.find(args => args[0] === "run" && args.includes("--detach"))).toContain("OMEGA_DEPLOYMENT_STOPPED=1");
      expect(f.sim.stopped).not.toBeNull();
    }
    f.calls.length = 0;
    const inputs: unknown[] = [];
    const docker: DockerRunner = async (args, options) => {
      if (args[0] === "exec") inputs.push(JSON.parse(options!.input as string).request);
      return f.options.docker(args, options);
    };
    expect((await (action === "stop" ? stopLocalDocker : resumeLocalDocker)({ ...f.options, docker })).complete).toBe(true);
    expect(f.calls.map(args => args.at(-2))).toEqual([BOOT_IDENTITY, "state", action]);
    expect(f.calls.every(args => args[4] === managed.containerId)).toBe(true);
    expect(inputs[0]).toEqual({ operationId: managed.receipt.operationId, runtime: managed.receipt.runtime,
      expectedAdmissionGeneration: managed.receipt.committedAdmissionGeneration - 1 });
    expect(inputs[1]).toMatchObject({ runtime: managed.receipt.runtime, expectedAdmissionGeneration: managed.receipt.committedAdmissionGeneration });
    expect(f.read().managed).toEqual(managed);
    expect(f.read()).not.toHaveProperty("pendingDelivery");
    if (action === "resume") { expect(f.read().stopped).toBeNull(); expect(f.sim.stopped).toBeNull(); }
    else { expect(f.read().stopped).toMatchObject(request); expect(f.sim.stopped).toEqual(state); }
  });

  it.each(["operation-only", "prepared", "wrong-deployment", "malformed", "transport"] as const)(
    "does not refresh or mutate after a %s state rejection without moved authority", async kind => {
      const f = await managedFixture();
      await f.launch();
      const before = f.read(), receipt = before.managed!.receipt;
      const file = path.join(recordDirectory(f.root, f.name), "deployment.json"), bytes = readFileSync(file, "utf8");
      const bodies = {
        "operation-only": { ...receipt, operationId: `restart-${receipt.runtime.incarnation}` },
        prepared: { phase: "prepared", protocol: 1, runtime: receipt.runtime },
        "wrong-deployment": { ...receipt, runtime: { ...receipt.runtime, deploymentId: "another-deployment" } },
        malformed: { ...receipt, committedAdmissionGeneration: "1" }, transport: null
      };
      const docker = vi.fn<DockerRunner>(async () => kind === "transport"
        ? { code: 1, stdout: "", stderr: "Simulated transport failure" }
        : { code: 0, stdout: JSON.stringify({ status: 200, body: bodies[kind] }), stderr: "" });
      await expect(stopLocalDocker({ ...f.options, docker: withFixtureIdentity(f, docker) })).rejects.toMatchObject({ outcome: "rejected" });
      expect(docker).toHaveBeenCalledTimes(1);
      expect(docker.mock.calls[0]![0].at(-2)).toBe("state");
      expect(readFileSync(file, "utf8")).toBe(bytes);
      expect(f.sim.stopped).toBeNull();
    });

  it("refreshes a moved generation with the same runtime identity before dispatch", async () => {
    const f = await managedFixture();
    await f.launch();
    const managed = f.read().managed!, boot = f.control.boots.get(managed.containerId)!;
    const refreshed = { ...managed.receipt, operationId: `restart-${managed.receipt.runtime.incarnation}`,
      committedAdmissionGeneration: managed.receipt.committedAdmissionGeneration + 1 };
    boot.reply = refreshed;
    f.calls.length = 0;
    expect((await stopLocalDocker(f.options)).complete).toBe(true);
    expect(f.calls.map(args => args.at(-2))).toEqual([BOOT_IDENTITY, "state", "state", "stop"]);
    expect(f.read().managed!.receipt).toEqual(refreshed);
  });

  it("refuses redeploy without a valid own managedRevision after acknowledged stop and leaves the original resumable", async () => {
    const f = await managedFixture(), deployed = await f.launch();
    expect((await stopLocalDocker(f.options)).complete).toBe(true);
    const before = f.read(), managed = before.managed!;
    const file = path.join(recordDirectory(f.root, f.name), "deployment.json");
    const bytes = readFileSync(file, "utf8"), savedCredential = readControlCredential(f.root, f.name, before.current!);
    const containers = JSON.stringify([...f.containers]), volumes = JSON.stringify([...f.volumes]);
    const boot = f.control.boots.get(managed.containerId);
    expect(before.stopped).toMatchObject(request);
    expect(before).not.toHaveProperty("pendingDelivery");
    f.calls.length = 0;
    for (const projectPath of [f.root, path.join(f.root, "omega.studio.json")]) {
      const options = { projectPath, name: f.name, port: deployed.port, docker: f.options.docker, healthTimeoutMs: 1 };
      for (const candidate of [options,
        Object.assign(Object.create({ managedRevision: { expectedAdmissionGeneration: managed.receipt.committedAdmissionGeneration } }), options),
        { ...options, managedRevision: { expectedAdmissionGeneration: -1 } }]) {
        await expect(deployLocalDocker(candidate)).rejects.toThrow(/managedRevision/i);
        expect(f.calls).toEqual([]);
        expect(readFileSync(file, "utf8")).toBe(bytes);
        expect(readControlCredential(f.root, f.name, before.current!)).toBe(savedCredential);
        expect(JSON.stringify([...f.containers])).toBe(containers);
        expect(JSON.stringify([...f.volumes])).toBe(volumes);
        expect(f.control.boots.get(managed.containerId)).toBe(boot);
        expect(f.sim.stopped).not.toBeNull();
        expect(existsSync(path.join(recordDirectory(f.root, f.name), "lifecycle-lock.json"))).toBe(false);
      }
    }
    expect((await resumeLocalDocker(f.options)).complete).toBe(true);
    expect(f.calls.map(args => args.at(-2))).toEqual([BOOT_IDENTITY, "state", "resume"]);
    expect(f.calls.every(args => args[4] === managed.containerId)).toBe(true);
    expect(f.read()).toMatchObject({ current: before.current, managed, stopped: null });
    expect(readControlCredential(f.root, f.name, before.current!)).toBe(savedCredential);
    expect(f.sim.stopped).toBeNull();
  });

  it("acknowledges stop and resume after managed deployment restart/re-election", async () => {
    const f = await managedFixture();
    await f.launch();
    const before = f.read(), managed = before.managed!, boot = f.control.boots.get(managed.containerId)!;
    boot.runtime = { ...boot.runtime, runtimeId: "reelected-runtime", incarnation: "reelected-boot" };
    const refreshed = { ...managed.receipt, operationId: "restart-reelected-boot", runtime: boot.runtime,
      committedAdmissionGeneration: managed.receipt.committedAdmissionGeneration + 1 };
    boot.reply = refreshed;
    f.calls.length = 0;
    expect((await stopLocalDocker(f.options)).complete).toBe(true);
    expect(f.read()).toMatchObject({ managed: { containerId: managed.containerId, receipt: refreshed }, stopped: request });
    expect(f.read()).not.toHaveProperty("pendingDelivery");
    expect((await resumeLocalDocker(f.options)).complete).toBe(true);
    expect(f.read().stopped).toBeNull();
    expect(f.sim.stopped).toBeNull();
    expect(f.calls.map(args => args.at(-2))).toEqual([BOOT_IDENTITY, "state", "state", "stop", BOOT_IDENTITY, "state", "resume"]);
    expect(f.calls.every(args => args[4] === managed.containerId)).toBe(true);
  });

  it("does not dispatch or overwrite a later record writer during the state read", async () => {
    const f = await managedFixture();
    await f.launch();
    const before = f.read();
    const winner = { ...before, stopped: { ...state, by: "later-writer" } };
    f.control.hooks.state = async () => writeLocalRecord(f.root, winner, localRecordGeneration(before));
    f.calls.length = 0;
    await expect(stopLocalDocker(f.options)).rejects.toThrow(/generation/i);
    expect(f.calls.map(args => args.at(-2))).toEqual([BOOT_IDENTITY, "state"]);
    // The writer records the winner's stop as one more audit event (omega deploy events --local-docker); nothing else is added.
    expect(f.read()).toEqual({ ...winner, generation: localRecordGeneration(before) + 1,
      events: [...(before.events ?? []), expect.objectContaining({ action: "deployment.stopped", operation: "stop" })] });
    expect(f.read()).not.toHaveProperty("pendingDelivery");
  });

  it("retires unknown delivery only after keep-data teardown, then redeploys stopped and resumes", async () => {
    const f = await managedFixture(), deployed = await f.launch();
    const volume = f.volumes.get(deployed.volume);
    f.sim.unknownStop = true;
    expect((await stopLocalDocker(f.options)).complete).toBe(false);
    const unknown = f.read();
    expect(unknown).toMatchObject({ stopped: request, pendingDelivery: { op: "stop" } });
    const ordinary = { ...unknown };
    delete ordinary.pendingDelivery;
    writeLocalRecord(f.root, ordinary, localRecordGeneration(unknown));
    expect(f.read().pendingDelivery).toEqual(unknown.pendingDelivery);
    const held = f.read();
    expect(() => retireManagedBoots(f.root, f.name, localRecordGeneration(held) - 1)).toThrow(/generation/i);
    expect(f.read()).toEqual(held);
    f.sim.failRemove = true;
    await expect(f.teardown()).rejects.toThrow("Simulated removal failure");
    expect(f.read()).toEqual(held);
    f.sim.failRemove = false;
    await expect(f.teardown()).resolves.toMatchObject({ keptData: true, volumes: [] });
    expect(f.read()).toMatchObject({ current: null, stopped: held.stopped, generation: localRecordGeneration(held) + 1 });
    expect(f.read()).not.toHaveProperty("managed");
    expect(f.read()).not.toHaveProperty("pendingDelivery");
    expect(f.containers.size).toBe(0);
    expect(f.volumes.get(deployed.volume)).toBe(volume);
    f.sim.unknownStop = false;
    f.calls.length = 0;
    const next = await f.launch(held.managed!.receipt.committedAdmissionGeneration);
    expect(next.previousRevision).toBeNull();
    expect(next.volume).toBe(deployed.volume);
    expect(f.calls.find(args => args[0] === "run" && args.includes("--detach"))).toContain("OMEGA_DEPLOYMENT_STOPPED=1");
    expect(f.read().managed!.containerId).not.toBe(held.managed!.containerId);
    expect(f.read().stopped).toEqual(held.stopped);
    expect(f.sim.stopped).not.toBeNull();
    expect((await resumeLocalDocker(f.options)).complete).toBe(true);
    expect(f.read().stopped).toBeNull();
    expect(f.sim.stopped).toBeNull();
    expect(f.read()).not.toHaveProperty("pendingDelivery");
    expect(f.volumes.get(deployed.volume)).toBe(volume);
  });
});
