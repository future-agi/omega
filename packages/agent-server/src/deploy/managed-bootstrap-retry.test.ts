// Deterministic Docker/control simulation with real durable reservations; cloud execution only.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker } from "./local-docker.js";
import { readLocalRecord, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async original => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  assertLocalNamespaceOwner: vi.fn(async () => "fixture-owner"), existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const NAME = "fixture", OK = { code: 0, stdout: "", stderr: "" };
type Reservation = { revision: number; candidateContainerId?: string; expectedAdmissionGeneration: number; controlPort: number };
const snapshot = () => readLocalRecord(root, NAME) as (LocalDeploymentRecord & { pendingBootstrap?: Reservation }) | undefined;
let root: string, docker: DockerRunner, calls: string[][];
let control: ReturnType<typeof controlExecFake>;
// Each fake container keeps the --label pairs its `docker run` gave it, so the plain-deploy check that the record-named live container
// is this deployment's (refuseForeignLiveContainer: managed, prefix, name, owner, revision labels) sees what real Docker would report.
let containers: Map<string, { id: string; running: boolean; labels: Record<string, string> }>;
const runLabels = (args: readonly string[]): Record<string, string> => Object.fromEntries(
  args.flatMap((arg, index) => arg === "--label" ? [args[index + 1]!.split(/=(.*)/s).slice(0, 2)] : []));
let atRun: Array<ReturnType<typeof snapshot>>, inspectUnavailable: boolean, beforeRun: (() => void) | undefined;
const launch = () => deployLocalDocker({ projectPath: root, name: NAME, port: 18651, docker, healthTimeoutMs: 0,
  managedRevision: { expectedAdmissionGeneration: snapshot()?.managed?.receipt.committedAdmissionGeneration ?? 0 } });
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "bootstrap-retry-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  calls = []; atRun = []; containers = new Map(); control = controlExecFake(); inspectUnavailable = false; beforeRun = undefined;
  let serial = 0;
  docker = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "exec") {
      if (![...containers.values()].some(item => item.id === args[4] && item.running)) throw new Error("Unavailable boot");
      return control.exec(args, options);
    }
    if (args[0] === "image" && args[1] === "inspect") return { ...OK, stdout: JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"]
    } }]) };
    if (args[0] === "run" && args.includes("--detach")) {
      atRun.push(snapshot()); beforeRun?.();
      const id = (++serial).toString(16).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, labels: runLabels(args) });
      control.started(args, id, options);
      return { ...OK, stdout: id };
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (inspectUnavailable) throw new Error("Docker transport unavailable");
      if (!found) return { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${args.at(-1)}` };
      const format = args[args.indexOf("--format") + 1]!, item = found[1];
      return { ...OK, stdout: format.includes(".Id") ? JSON.stringify({ id: item.id, labels: item.labels })
        : format.includes("json .State") ? JSON.stringify({ Running: item.running, Status: item.running ? "running" : "exited",
          ExitCode: 1, FinishedAt: item.running ? "0001-01-01T00:00:00Z" : "2026-01-01T00:00:00Z" })
        : String(item.running) };
    }
    if (args[0] === "stop" && found) found[1].running = false;
    if (args[0] === "rm" && found) containers.delete(found[0]);
    return OK;
  };
  docker = loopbackGateFake(docker);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });
async function loseReceipt() {
  control.hooks.state = async () => { throw new Error("Receipt unavailable"); };
  await expect(launch()).rejects.toThrow(/reconcil/i);
  calls.length = 0;
  return containers.get("omega-deploy-fixture-r1")!.id;
}
it("a lost bootstrap receipt keeps the reservation instead of a failed record", async () => {
  const id = await loseReceipt();
  expect(atRun[0]).toMatchObject({ current: null, pendingBootstrap: {
    revision: 1, expectedAdmissionGeneration: 0, controlPort: 8791
  } });
  expect(atRun[0]?.pendingBootstrap?.candidateContainerId).toBeUndefined();
  expect(snapshot()).toMatchObject({ current: null, pendingBootstrap: { revision: 1, candidateContainerId: id,
    expectedAdmissionGeneration: 0, controlPort: 8791 } });
  expect(snapshot()?.generation).toBe(atRun[0]!.generation! + 1);
  expect(snapshot()?.managed).toBeUndefined();
  expect(containers.size).toBe(1);
});
it("the next deploy adopts a committed bootstrap generation", async () => {
  const id = await loseReceipt();
  control.hooks.state = async () => {};
  const result = await launch();
  expect(result).toMatchObject({ revision: 2, previousRevision: 1 });
  expect(atRun[1]).toMatchObject({ current: 1, managed: { containerId: id, receipt: { committedAdmissionGeneration: 1 } } });
  expect(snapshot()).toMatchObject({ current: 2, managed: { receipt: { committedAdmissionGeneration: 2 } } });
  expect(snapshot()?.pendingBootstrap).toBeUndefined();
  expect(calls.findIndex(args => args[0] === "exec" && args[4] === id)).toBeLessThan(calls.findIndex(args => args[0] === "stop"));
});
it("a dead bootstrap container clears its reservation", async () => {
  const id = await loseReceipt();
  containers.get("omega-deploy-fixture-r1")!.running = false;
  control.hooks.state = async () => {};
  await launch();
  expect(calls).toContainEqual(["rm", "--force", id]);
  expect(calls.findIndex(args => args[0] === "rm" && args.at(-1) === id)).toBeLessThan(calls.findIndex(args => args[0] === "run"));
  expect(atRun[1]?.pendingBootstrap?.revision).toBe(2);
  expect(snapshot()?.pendingBootstrap).toBeUndefined();
  expect(snapshot()?.current).toBe(2);
});
it("unknown bootstrap authority refuses without starting or removing containers", async () => {
  await loseReceipt();
  const before = snapshot();
  inspectUnavailable = true;
  await expect(launch()).rejects.toThrow(/reconcil/i);
  expect(snapshot()).toEqual(before);
  expect(calls.some(args => ["run", "stop", "rm"].includes(args[0]!))).toBe(false);
});
it("ordinary record writes cannot discard or replace a bootstrap reservation", async () => {
  await loseReceipt();
  const record = snapshot()!, pending = record.pendingBootstrap;
  expect(pending).toBeDefined();
  const { pendingBootstrap: _held, ...withoutPending } = record;
  writeLocalRecord(root, withoutPending, record.generation);
  expect(snapshot()?.pendingBootstrap).toEqual(pending);
  writeLocalRecord(root, { ...snapshot()!, pendingBootstrap: { ...pending!, revision: 99 } } as LocalDeploymentRecord, snapshot()!.generation);
  expect(snapshot()?.pendingBootstrap).toEqual(pending);
  expect(() => writeLocalRecord(root, withoutPending, record.generation)).toThrow(/stale/i);
});
it("a restarted bootstrap receipt can be reconciled only at a newer generation", async () => {
  const id = await loseReceipt(), boot = control.boots.get(id)!;
  boot.runtime = { ...boot.runtime, incarnation: "restarted-boot" };
  boot.reply = { phase: "active", operationId: `restart-${boot.runtime.incarnation}`, runtime: boot.runtime, committedAdmissionGeneration: 2 };
  control.hooks.state = async () => {};
  await launch();
  expect(atRun[1]?.managed?.receipt).toMatchObject({ operationId: "restart-restarted-boot", committedAdmissionGeneration: 2 });
  expect(snapshot()?.managed?.receipt.committedAdmissionGeneration).toBe(3);
});
it.each(["stale-generation", "wrong-identity", "wrong-operation"])("refuses a %s bootstrap receipt", async fault => {
  const id = await loseReceipt(), boot = control.boots.get(id)!;
  boot.reply = { phase: "active", operationId: fault === "wrong-operation" ? "unrelated" : `restart-${boot.runtime.incarnation}`,
    runtime: { ...boot.runtime, ...(fault === "wrong-identity" ? { revision: 99 } : {}) },
    committedAdmissionGeneration: fault === "stale-generation" ? 1 : 2 };
  control.hooks.state = async () => {};
  await expect(launch()).rejects.toThrow(/reconcil/i);
  expect(snapshot()?.pendingBootstrap?.candidateContainerId).toBe(id);
  expect(calls.some(args => ["run", "stop", "rm"].includes(args[0]!))).toBe(false);
});
it("a competing record generation cannot silently rebind bootstrap authority", async () => {
  beforeRun = () => { const record = snapshot()!; writeLocalRecord(root, record, record.generation); };
  await expect(launch()).rejects.toThrow(/reconcil/i);
  expect(snapshot()?.pendingBootstrap).toMatchObject({ revision: 1, expectedAdmissionGeneration: 0 });
  expect(snapshot()?.pendingBootstrap?.candidateContainerId).toBeUndefined();
  expect(containers.size).toBe(1);
  expect(calls.some(args => args[0] === "rm")).toBe(false);
});
