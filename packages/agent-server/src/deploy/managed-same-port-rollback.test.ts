// D2: rollback of a failed same-port managed redeploy. Deterministic Docker/control simulation. Cloud execution only.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { LABELS, readControlCredential, readLocalRecord, writeLocalRecord } from "./local-record.js";
import { revisionControlDigest } from "../serve/token.js";
import { waitForHealth } from "./health-wait.js";
import { controlExecFake } from "./testing/control-exec-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (original) => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  // The owner a real namespace check derives (the sha256 of the project's real path), so a boot carries the owner the proof checks.
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, root: string) => createHash("sha256").update(realpathSync(root)).digest("hex")), existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));
const NAME = "fixture", OLD = "omega-deploy-fixture-r1";
const imageIdOf = (ref: string) => `sha256:${createHash("sha256").update(ref).digest("hex")}`;
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
let root: string;
let control: ReturnType<typeof controlExecFake>;
let docker: DockerRunner;
let calls: string[][];
let containers: Map<string, { id: string; running: boolean; args: readonly string[]; options: DockerCallOptions }>;
let contract: string;
let serial: number;
let stopping: () => void;
let failRun: boolean;
let stopIgnored: boolean;
const ok = { code: 0, stdout: "", stderr: "" };
const runLabels = (args: readonly string[]) => Object.fromEntries(args.flatMap((arg, i) => {
  if (args[i - 1] !== "--label") return [];
  const at = arg.indexOf("=");
  return [[arg.slice(0, at), arg.slice(at + 1)]];
}));
function barrier() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, wait: async () => { enter(); await held; } };
}
const launch = (port = 18451, extra: Partial<LocalDockerDeployOptions> = {}) => deployLocalDocker({ projectPath: root, name: NAME, port, docker, healthTimeoutMs: 0,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 }, ...extra });
const observe = <T>(pending: Promise<T>) => pending.then(value => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
async function reached(gate: ReturnType<typeof barrier>, pending: Promise<unknown>) {
  await Promise.race([gate.entered, pending.then(() => { throw new Error("Deploy settled before readiness barrier"); })]);
}
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  stopping = () => {};
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", "5".repeat(64));
  failRun = false; stopIgnored = false;
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "same-port-rollback-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  control = controlExecFake(); calls = []; containers = new Map(); contract = "7"; serial = 0;
  docker = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "exec") return control.exec(args, options);
    if (args[0] === "image" && args[1] === "inspect") {
      // A revision image a deploy built carries the labels the deploy gives it (bundle, revision, name, prefix, owner).
      const ref = args.at(-1)!, format = args.includes("--format") ? args[args.indexOf("--format") + 1]! : "";
      const entry = readLocalRecord(root, NAME)?.revisions.find(item => item.image === ref && ref === `omega-deploy-${NAME}:r${item.revision}`);
      const built = entry === undefined ? undefined : { [LABELS.managed]: "local-docker", [LABELS.bundle]: entry.bundleSha256, [LABELS.revision]: String(entry.revision),
        [LABELS.name]: NAME, [LABELS.prefix]: "omega-deploy", [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex") };
      if (built !== undefined && format.includes(".Config.Labels")) return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: imageIdOf(ref), labels: built }) : JSON.stringify(built) };
    }
    if (args[0] === "image" && args[1] === "inspect") return { ...ok, stdout: JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: contract }, Env: ["NODE_VERSION=22.23.3"]
    } }]) };
    if (args[0] === "run" && args.includes("--detach")) {
      if (failRun) { failRun = false; return { code: 1, stdout: "", stderr: "candidate run failed" }; }
      const id = (++serial).toString(16).padStart(64, "0");
      const runOptions = { ...options };
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, args, options: runOptions });
      control.started(args, id, runOptions);
      return { ...ok, stdout: id };
    }
    if (args[0] === "rename") {
      const from = [...containers].find(([name, item]) => name === args[1] || item.id === args[1]);
      if (from) { containers.delete(from[0]); containers.set(args[2]!, from[1]); }
      return ok;
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: "No such container" };
      const format = args[args.indexOf("--format") + 1]!;
      if (format === "{{json .Config.Env}}") return { ...ok, stdout: JSON.stringify(["GREETING=original", "OMEGA_SERVE_TOKEN=sha256:fixture-digest"]) };
      const item = found[1];
      // The labels Docker reports are the ones the fake container was run with (managed, prefix, name, revision and the owner
      // assertLocalNamespaceOwner returns), so the plain-deploy live-container check sees this deployment's own container.
      return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: item.id, image: imageIdOf(item.args.find(arg => arg.startsWith(`omega-deploy-${NAME}:r`)) ?? ""), labels: runLabels(item.args) })
        : format.includes("json .State") ? JSON.stringify({ Running: item.running, Status: item.running ? "running" : "exited",
          ExitCode: 1, FinishedAt: item.running ? "0001-01-01T00:00:00Z" : "2026-01-01T00:00:00Z" })
        : String(item.running) };
    }
    if (args[0] === "stop" && found) { stopping(); if (!stopIgnored) found[1].running = false; }
    if (args[0] === "start" && found) { found[1].running = true; control.started(found[1].args, found[1].id, found[1].options); }
    if (args[0] === "rm" && found) containers.delete(found[0]);
    return ok;
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

const ID = (n: number) => n.toString(16).padStart(64, "0");
const runs = () => calls.filter(args => args[0] === "run" && args.includes("--detach"));
const generationArg = (args: readonly string[]) => Number(args[args.indexOf("--revision-admission-generation") + 1]);
const failCandidateHealth = () => vi.mocked(waitForHealth).mockRejectedValueOnce(new Error("Candidate is unhealthy"));

describe("same-port managed rollback", () => {
  it("a same-port managed redeploy whose candidate fails health restores the previous revision", async () => {
    await launch();
    calls.length = 0;
    failCandidateHealth();
    await expect(launch()).rejects.toThrow(/Revision 1 is serving again/);
    const record = readLocalRecord(root, NAME)!;
    expect(record).toMatchObject({ current: 1, port: 18451 });
    expect(record.pendingBootstrap).toBeUndefined();
    expect(record.managed?.containerId).toBe(ID(3));
    expect(containers.get(OLD)?.id).toBe(ID(3));
    expect(record.revisions.find(item => item.revision === 2)?.status).toBe("failed");
    expect(calls).toContainEqual(["stop", ID(2)]);
    // the candidate committed generation 2, so the restore boots at 2 and commits 3
    expect(runs().map(generationArg)).toEqual([1, 2]);
    expect(record.managed?.receipt.committedAdmissionGeneration).toBe(3);
  });

  it("a candidate that never produced a receipt restores the previous revision at generation G", async () => {
    await launch();
    calls.length = 0;
    control.hooks.state = async id => { if (id === ID(2)) throw new Error("Receipt unavailable"); };
    await expect(launch()).rejects.toThrow(/Revision 1 is serving again/);
    expect(runs().map(generationArg)).toEqual([1, 1]);
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, managed: { containerId: ID(3) } });
  });

  it("a candidate that committed admission restores the previous revision at generation G+1", async () => {
    await launch();
    calls.length = 0;
    failCandidateHealth();
    await expect(launch()).rejects.toThrow();
    expect(generationArg(runs()[1]!)).toBe(readLocalRecord(root, NAME)!.managed!.receipt.committedAdmissionGeneration - 1);
    expect(generationArg(runs()[1]!)).toBe(2);
  });

  it("a candidate that cannot be proven dead keeps the reservation and starts nothing", async () => {
    await launch();
    calls.length = 0;
    failCandidateHealth();
    stopIgnored = true;
    await expect(launch()).rejects.toThrow(/Bootstrap outcome unknown/);
    expect(runs()).toHaveLength(1);
    expect(readLocalRecord(root, NAME)?.pendingBootstrap).toMatchObject({ revision: 2, candidateContainerId: ID(2) });
    expect(calls.some(args => args[0] === "rm" || args[0] === "rename")).toBe(false);
  });

  it("the restore boot gets a fresh control credential and the candidate's credential is removed", async () => {
    await launch();
    const old = readControlCredential(root, NAME, 1);
    failCandidateHealth();
    await expect(launch()).rejects.toThrow();
    const fresh = readControlCredential(root, NAME, 1);
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(old);
    expect(control.boots.get(ID(3))?.controlDigest).toBe(revisionControlDigest(fresh!));
    expect(readControlCredential(root, NAME, 2)).toBeUndefined();
  });

  it("the previous container is renamed, never removed, before its replacement exists", async () => {
    await launch();
    calls.length = 0;
    failCandidateHealth();
    await expect(launch()).rejects.toThrow();
    const rename = calls.findIndex(args => args[0] === "rename" && args[1] === OLD);
    expect(rename).toBeGreaterThan(-1);
    expect(calls[rename]![2]).toMatch(/^omega-deploy-fixture-r1-retired-[0-9a-f]{8}$/);
    const restoreRun = calls.map((args, i) => args[0] === "run" ? i : -1).filter(i => i >= 0)[1]!;
    expect(rename).toBeLessThan(restoreRun);
    const removeOld = calls.findIndex(args => args[0] === "rm" && args.at(-1) === ID(1));
    expect(removeOld).toBeGreaterThan(restoreRun);
  });

  it("the restore is reserved before it runs and bound to its container id", async () => {
    await launch();
    failCandidateHealth();
    const seen: unknown[] = [];
    const inner = docker;
    docker = async (args, options) => {
      if (args[0] === "run" && args.includes("--detach") && calls.filter(c => c[0] === "run").length >= 2) seen.push(readLocalRecord(root, NAME)?.pendingBootstrap);
      return inner(args, options);
    };
    await expect(launch()).rejects.toThrow();
    expect(seen).toEqual([{ revision: 1, expectedAdmissionGeneration: 2, controlPort: 8791 }]);
  });

  it("a deployment found with its managed boot not running is restored by the next deploy", async () => {
    await launch();
    containers.get(OLD)!.running = false;
    calls.length = 0;
    const result = await launch();
    expect(result.revision).toBe(2);
    const [restore, candidate] = runs();
    expect(restore).toBeDefined();
    expect(restore!.some(arg => /revision=1$/.test(arg))).toBe(true);
    expect(candidate).toBeDefined();
  });

  it("a restore refused at both generations leaves no revision running and says so", async () => {
    await launch();
    failCandidateHealth();
    control.hooks.state = async id => { if (Number.parseInt(id, 16) >= 3) throw new Error("Refused"); };
    const failure = await launch().catch((error: unknown) => error);
    expect(String(failure)).toMatch(/No revision is running; deploy again/);
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBeNull();
    expect(record.pendingBootstrap).toBeUndefined();
    expect(calls.filter(args => args[0] === "run").length).toBe(4);
  });

  it("a stopped deployment is not restarted by a failed same-port redeploy", async () => {
    await launch();
    const record = readLocalRecord(root, NAME)!;
    writeLocalRecord(root, { ...record, stopped: { at: "2026-01-01T00:00:00Z", cancelInFlight: false } } as never, record.generation!);
    containers.get(OLD)!.running = false;
    calls.length = 0;
    failCandidateHealth();
    await expect(launch()).rejects.toThrow();
    expect(calls.filter(args => args[0] === "run").length).toBe(1);
    expect(readLocalRecord(root, NAME)?.current).toBeNull();
  });
});
