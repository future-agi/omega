// Deterministic Docker/control simulation with real record writes; cloud execution only.
// Volume identity is simulated: these checks do not prove real Studio run-store persistence.
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import * as records from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));

const NAME = "fixture", OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
type Labels = Record<string, string>;
const labelsFrom = (args: readonly string[]): Labels => Object.fromEntries(
  args.flatMap((arg, index) => arg === "--label" ? [args[index + 1]!.split(/=(.*)/s).slice(0, 2)] : [])
);
let temporary: string, projectSerial: number;
beforeEach(async () => {
  vi.clearAllMocks();
  await mkdir(SCRATCH, { recursive: true });
  temporary = await mkdtemp(path.join(SCRATCH, "keep-data-managed-"));
  projectSerial = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(temporary, { recursive: true, force: true }); });

async function fixture() {
  const root = path.join(temporary, String(++projectSerial));
  await cp(FIXTURE, root, { recursive: true });
  // Adapted from control-credential-retirement.test.ts; retain the real ownership checks.
  const calls: string[][] = [], control = controlExecFake();
  const containers = new Map<string, { labels: Labels; id: string; running: boolean }>();
  const volumes = new Map<string, { labels: Labels; createdAt: string }>();
  const state = { failRemove: false, contract: "7" };
  let serial = 0;
  const matches = (name: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6), key = filter.slice(6, at);
    return Object.hasOwn(labels, key) && labels[key] === filter.slice(at + 1);
  });
  const wrapped = control.wrap(async (args) => {
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    if (args[0] === "network" && args[1] === "ls") return OK;
    if (args[0] === "image" && args[1] === "inspect") return result(JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: state.contract }, Env: ["NODE_VERSION=22.23.3"]
    } }]));
    if (args[0] === "image" && ["ls", "rm", "prune"].includes(args[1]!)) return OK;
    if (args[0] === "container" && args[1] === "ls") {
      return result([...containers].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if (args[0] === "volume" && args[1] === "ls") {
      return result([...volumes].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), createdAt: `created-${++serial}` });
      return result(name);
    }
    if (args[0] === "volume" && args[1] === "inspect") {
      const volume = volumes.get(args.at(-1)!);
      if (!volume) return { code: 1, stdout: "", stderr: "No such volume" };
      return result(JSON.stringify(args[args.indexOf("--format") + 1]!.includes(".CreatedAt") ? volume : volume.labels));
    }
    if (args[0] === "run" && args.includes("--detach")) {
      const id = (++serial).toString(16).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, { labels: labelsFrom(args), id, running: true });
      return result(id);
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: "No such container" };
      const format = args[args.indexOf("--format") + 1]!;
      if (format.includes(".Id")) return result(JSON.stringify({ id: found[1].id, labels: found[1].labels }));
      if (format.includes("Labels")) return result(JSON.stringify(found[1].labels));
      if (format.includes(".State.Status")) return result(found[1].running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${found[1].running} 0` : String(found[1].running));
    }
    if (args[0] === "stop" || args[0] === "start") { if (found) found[1].running = args[0] === "start"; return OK; }
    if (args[0] === "rm") {
      if (state.failRemove) return { code: 1, stdout: "", stderr: "Simulated removal failure" };
      for (const ref of args.slice(1)) for (const [name, item] of containers) {
        if (name === ref || item.id === ref) containers.delete(name);
      }
      return OK;
    }
    if (args[0] === "logs") return OK;
    // A managed deploy over a plain one is an adoption: its store copy runs in a removed-on-exit helper (save, then discard).
    if (args[0] === "run" && args.includes("--rm") && args.at(-1) === "/data") return OK;
    throw new Error(`Unexpected scripted Docker operation: ${args[0]} ${args[1]}`);
  });
  const docker: DockerRunner = async (args, options) => { calls.push([...args]); return wrapped(args, options); };
  const launch = (port = 18451, extra: Partial<LocalDockerDeployOptions> = {}) =>
    deployLocalDocker({ projectPath: root, name: NAME, port, docker, healthTimeoutMs: 1, ...extra });
  const read = () => records.readLocalRecord(root, NAME)!;
  const teardown = () => teardownLocalDocker({ projectRoot: root, name: NAME, keepData: true, docker });
  const hasCredential = (revision: number) => existsSync(records.controlCredentialFileOf(root, NAME, revision));
  const leavePending = async () => {
    const { afterActivate, state: readState } = control.hooks;
    control.hooks.afterActivate = async () => { throw new Error("Activation response lost"); };
    control.hooks.state = async () => { throw new Error("State unavailable"); };
    try {
      await expect(launch(18452, { managedRevision: {
        expectedAdmissionGeneration: read().managed!.receipt.committedAdmissionGeneration
      } })).rejects.toThrow(/reconcil/);
    } finally {
      // The lost reply belongs to this one cutover; later deploys in the same fixture get a working control plane.
      control.hooks.afterActivate = afterActivate;
      control.hooks.state = readState;
    }
    expect(read().pendingCutover?.runtime.revision).toBe(2);
    expect(containers.size).toBe(2);
  };
  return { root, launch, read, teardown, hasCredential, leavePending, calls, containers, volumes, control, state };
}

it("keep-data teardown clears the pending cutover and managed boot identities", async () => {
  for (const pending of [true, false]) {
    const test = await fixture();
    const deployed = await test.launch(18451, { managedRevision: { expectedAdmissionGeneration: 0 } });
    if (pending) await test.leavePending();
    const before = test.read(), capturedIds = [...test.containers.values()].map(item => item.id);
    const volume = test.volumes.get(deployed.volume);
    test.state.failRemove = true;
    await expect(test.teardown()).rejects.toThrow("Simulated removal failure");
    expect(test.read()).toEqual(before);
    expect(test.hasCredential(1)).toBe(true);
    expect(test.hasCredential(2)).toBe(pending);
    test.state.failRemove = false;
    await expect(test.teardown()).resolves.toMatchObject({ keptData: true, volumes: [] });
    expect(test.calls).toContainEqual(["rm", "--force", ...capturedIds]);
    expect(test.containers.size).toBe(0);
    const retired = test.read();
    expect(retired).not.toHaveProperty("pendingCutover");
    expect(retired).not.toHaveProperty("managed");
    expect(retired).toEqual({ ...before, current: null, generation: records.localRecordGeneration(before) + 1,
      // A revision that never served (the unresolved candidate) stays failed; the rest are replaced.
      revisions: before.revisions.map(item => item.status === "failed" ? item : ({ ...item, status: "replaced" })),
      managed: undefined, pendingCutover: undefined,
      // The teardown is one more audit event (omega deploy events --local-docker); nothing else is added.
      events: [...(before.events ?? []), expect.objectContaining({ action: "deployment.torn_down", operation: "teardown", revision: null })] });
    if (pending) expect(retired.revisions.find(item => item.revision === 2)?.status).toBe("failed");
    expect(test.hasCredential(1)).toBe(false);
    expect(test.hasCredential(2)).toBe(false);
    expect(existsSync(deployed.tokenFile)).toBe(true);
    expect(test.volumes.get(deployed.volume)).toBe(volume);
    const retire = (records as typeof records & {
      retireManagedBoots?: (root: string, name: string, expectedGeneration: number) => void;
    }).retireManagedBoots;
    expect(typeof retire).toBe("function");
    expect(() => retire!(test.root, NAME, records.localRecordGeneration(before))).toThrow(/generation/i);
    expect(test.read()).toEqual(retired);
  }
});

it("a redeploy after keep-data teardown of an unresolved cutover succeeds with the data volume kept", async () => {
  for (const mode of ["legacy", "managed"] as const) {
    const test = await fixture();
    const deployed = await test.launch(18451, { managedRevision: { expectedAdmissionGeneration: 0 } });
    await test.leavePending();
    const volume = test.volumes.get(deployed.volume);
    const pending = test.read().pendingCutover!;
    const admissionGeneration = pending.expectedAdmissionGeneration + 1;
    await test.teardown();
    test.state.contract = mode === "managed" ? "7" : "6";
    test.calls.length = 0;
    const redeployed = await test.launch(18453, mode === "managed"
      ? { managedRevision: { expectedAdmissionGeneration: admissionGeneration } } : {});
    expect(redeployed).toMatchObject({ previousRevision: null, volume: deployed.volume, tokenFile: deployed.tokenFile });
    expect(test.volumes.get(deployed.volume)).toBe(volume);
    expect(existsSync(deployed.tokenFile)).toBe(true);
    expect(test.calls.some(args => args[0] === "volume" && args[1] === "rm")).toBe(false);
    // The torn-down cutover is never reconciled: no control call reaches its candidate or previous container.
    // (A managed bootstrap reads its own new container's receipt with "state".)
    const retiredIds = [pending.candidateContainerId, pending.previous.containerId];
    expect(test.calls.filter(args => args[0] === "exec" && retiredIds.includes(args[4]!) &&
      ["state", "activate", "compensate"].includes(args[8]!))).toEqual([]);
    expect(test.containers.size).toBe(1);
    expect(test.read().current).toBe(redeployed.revision);
    expect(test.read()).not.toHaveProperty("pendingCutover");
    const run = test.calls.find(args => args[0] === "run" && args.includes("--detach"))!;
    if (mode === "managed") {
      expect(run.slice(-6)).toEqual(["--revision-mode", "bootstrap", "--revision-control-port", "8791",
        "--revision-admission-generation", String(admissionGeneration)]);
      expect(test.read().managed?.receipt.committedAdmissionGeneration).toBe(admissionGeneration + 1);
      expect(test.read().managed?.containerId).not.toBe(pending.candidateContainerId);
      expect(test.read().managed?.containerId).not.toBe(pending.previous.containerId);
    } else {
      expect(run).not.toContain("--revision-mode");
      expect(test.read()).not.toHaveProperty("managed");
    }
  }
});

it("ordinary record writes still cannot drop a pending cutover", async () => {
  const test = await fixture();
  await test.launch(18451, { managedRevision: { expectedAdmissionGeneration: 0 } });
  await test.leavePending();
  const before = test.read(), next = { ...before, current: null };
  delete next.pendingCutover;
  delete next.managed;
  records.writeLocalRecord(test.root, next, records.localRecordGeneration(before));
  expect(test.read().pendingCutover).toEqual(before.pendingCutover);
  expect(test.read().generation).toBe(records.localRecordGeneration(before) + 1);
});

// D1 (durable admission generation): the record keeps the run store's admission generation, and the volume it was
// recorded against, across a plain deploy and a keep-data teardown. The booting runtime still checks the generation
// against the volume; these runs use the simulated control plane, which commits expected + 1.
it("a managed redeploy after keep-data teardown uses the kept admission generation", async () => {
  const test = await fixture();
  const deployed = await test.launch(18451, { managedRevision: { expectedAdmissionGeneration: 0 } });
  const committed = test.read().managed!.receipt.committedAdmissionGeneration;
  expect(test.read().admission).toMatchObject({ generation: committed });
  await test.teardown();
  expect(test.read()).not.toHaveProperty("managed");
  const kept = test.read().admission;
  expect(kept).toMatchObject({ generation: committed });
  test.calls.length = 0;
  const redeployed = await test.launch(18453, { managedRevision: { expectedAdmissionGeneration: kept!.generation } });
  expect(redeployed.volume).toBe(deployed.volume);
  const run = test.calls.find(args => args[0] === "run" && args.includes("--detach"))!;
  expect(run.slice(-2)).toEqual(["--revision-admission-generation", String(committed)]);
  expect(test.read().managed?.receipt.committedAdmissionGeneration).toBe(committed + 1);
  expect(test.read().admission).toMatchObject({ generation: committed + 1, volumeCreatedAt: kept!.volumeCreatedAt });
});

it("a plain deploy keeps admission, then a managed deploy proceeds with it", async () => {
  const test = await fixture();
  await test.launch(18451, { managedRevision: { expectedAdmissionGeneration: 0 } });
  const committed = test.read().managed!.receipt.committedAdmissionGeneration;
  const recorded = test.read().admission;
  test.state.contract = "6";
  await test.launch(18453);
  expect(test.read()).not.toHaveProperty("managed");
  expect(test.read().admission).toEqual(recorded);
  test.state.contract = "7";
  test.calls.length = 0;
  await test.launch(18455, { managedRevision: { expectedAdmissionGeneration: test.read().admission!.generation } });
  const run = test.calls.find(args => args[0] === "run" && args.includes("--detach"))!;
  expect(run.slice(-2)).toEqual(["--revision-admission-generation", String(committed)]);
  expect(test.read().managed?.receipt.committedAdmissionGeneration).toBe(committed + 1);
  expect(test.calls.filter(args => args[0] === "run" && args.includes("--rm") && args.at(-1) === "/data").map(args => args.at(-2))).toEqual(["save", "discard"]);
});

it("a managed deploy refuses when the volume's CreatedAt differs from the recorded one", async () => {
  for (const change of ["replaced", "removed"] as const) {
    const test = await fixture();
    const deployed = await test.launch(18451, { managedRevision: { expectedAdmissionGeneration: 0 } });
    await test.teardown();
    const kept = test.read().admission!;
    expect(kept.volumeCreatedAt).toBe(test.volumes.get(deployed.volume)!.createdAt);
    if (change === "replaced") test.volumes.get(deployed.volume)!.createdAt = "created-by-hand";
    else test.volumes.delete(deployed.volume);
    test.calls.length = 0;
    await expect(test.launch(18453, { managedRevision: { expectedAdmissionGeneration: kept.generation } }))
      .rejects.toThrow(/volume.*removed or replaced.*teardown.*then deploy again/is);
    // Refused before anything starts: no container was run and the record keeps what it had.
    expect(test.calls.some(args => args[0] === "run")).toBe(false);
    expect(test.read().admission).toEqual(kept);
    expect(test.read()).not.toHaveProperty("managed");
  }
});
