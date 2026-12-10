// M4b: `restart --local-docker` of a MANAGED deployment, exactly-once matrix. Deterministic Docker/control simulation (the D2 harness).
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restartLocalDocker } from "./local-docker-restart.js";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { LABELS, readLocalRecord, reservePendingBootstrap, writeLocalRecord } from "./local-record.js";
import { waitForHealth } from "./health-wait.js";
import { controlExecFake } from "./testing/control-exec-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (original) => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  // The owner a real namespace check derives (the sha256 of the project's real path), so the boot a deploy runs carries the owner the proof checks.
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, root: string) => createHash("sha256").update(realpathSync(root)).digest("hex")), existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));
const NAME = "fixture";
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
let labelOverride: Record<string, string>;
const ok = { code: 0, stdout: "", stderr: "" };
const imageIdOf = (ref: string) => `sha256:${createHash("sha256").update(ref).digest("hex")}`;
/** The labels a `docker run` gave a container (its --label arguments). */
const runLabels = (args: readonly string[]) => Object.fromEntries(args.flatMap((arg, i) => args[i - 1] === "--label" ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]] : []));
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
  failRun = false; stopIgnored = false; labelOverride = {};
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
      return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: item.id, image: imageIdOf(item.args.find(arg => arg.startsWith(`omega-deploy-${NAME}:r`)) ?? ""), labels: { ...runLabels(item.args), [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex"), [LABELS.name]: NAME, [LABELS.prefix]: "omega-deploy", ...labelOverride } })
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


const restart = () => restartLocalDocker({ projectRoot: root, name: NAME, docker, healthTimeoutMs: 1_000 });
const index = (match: (args: string[]) => boolean) => calls.findIndex(match);

describe("restart --local-docker of a managed deployment", () => {
  it("RESTART-MANAGED-REACKNOWLEDGES stops the live boot, boots it again at the committed generation and follows the new receipt", async () => {
    await launch();
    const before = readLocalRecord(root, NAME)!;
    const committed = before.managed!.receipt.committedAdmissionGeneration;
    calls.length = 0;
    const result = await restart();
    expect(result).toMatchObject({ name: NAME, revision: 1, container: ID(2).slice(0, 12) });
    expect(calls.some(args => args[0] === "restart")).toBe(false);
    expect(runs().map(generationArg)).toEqual([committed]);
    const record = readLocalRecord(root, NAME)!;
    expect(record).toMatchObject({ current: 1, managed: { containerId: ID(2) } });
    expect(record.pendingBootstrap).toBeUndefined();
    expect(record.managed!.receipt.committedAdmissionGeneration).toBe(committed + 1);
    expect(index(args => args[0] === "stop" && args.at(-1) === ID(1))).toBeLessThan(index(args => args[0] === "run"));
    expect(calls).toContainEqual(["rm", "--force", ID(1)]);
  });

  it("RESTART-AT-EXPECTED-AND-EXPECTED-PLUS-1 retries once at the next generation when the first boot gives no receipt", async () => {
    await launch();
    const committed = readLocalRecord(root, NAME)!.managed!.receipt.committedAdmissionGeneration;
    calls.length = 0;
    control.hooks.state = async id => { if (id === ID(2)) throw new Error("Receipt unavailable"); };
    await restart();
    expect(runs().map(generationArg)).toEqual([committed, committed + 1]);
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, managed: { containerId: ID(3) } });
  });

  it("RESTART-MANAGED-FAILURE-RESTORES clears the failed boot, proves it dead and serves from the replacement", async () => {
    await launch();
    calls.length = 0;
    vi.mocked(waitForHealth).mockRejectedValueOnce(new Error("Replacement is unhealthy"));
    await restart();
    expect(calls).toContainEqual(["stop", ID(2)]);
    const record = readLocalRecord(root, NAME)!;
    expect(record).toMatchObject({ current: 1, managed: { containerId: ID(3) } });
    expect(record.pendingBootstrap).toBeUndefined();
    expect([...containers.values()].filter(item => item.running).map(item => item.id)).toEqual([ID(3)]);
  });

  it("RESTART-STALE-RECEIPT-REFUSED refuses a boot whose receipt does not match, and never starts the old boot again", async () => {
    await launch();
    calls.length = 0;
    control.hooks.state = async id => { if (Number.parseInt(id, 16) >= 2) throw new Error("Refused"); };
    await expect(restart()).rejects.toThrow();
    const record = readLocalRecord(root, NAME)!;
    expect(record.pendingBootstrap).toBeUndefined();
    expect(calls.some(args => args[0] === "start")).toBe(false);
    expect([...containers.values()].filter(item => item.running)).toEqual([]);
  });

  it("RESTART-NEVER-ANSWERS-FAILS-CLOSED does nothing when the live boot cannot be proven stopped", async () => {
    await launch();
    calls.length = 0;
    stopIgnored = true;
    await expect(restart()).rejects.toThrow(/could not be proven stopped/);
    expect(runs()).toHaveLength(0);
    expect(calls.some(args => args[0] === "rename" || args[0] === "rm")).toBe(false);
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, managed: { containerId: ID(1) } });
  });

  it("RESTART-RACING-PENDING-CUTOVER-REFUSED refuses a pending bootstrap or a stop before touching Docker", async () => {
    await launch();
    const record = readLocalRecord(root, NAME)!;
    reservePendingBootstrap(root, record, record.generation!, { revision: 1, expectedAdmissionGeneration: 1, controlPort: 8791 });
    expect(readLocalRecord(root, NAME)?.pendingBootstrap).toBeDefined();
    calls.length = 0;
    await expect(restart()).rejects.toThrow(/cutover is pending/);
    const held = readLocalRecord(root, NAME)!;
    writeLocalRecord(root, { ...held, pendingBootstrap: undefined, stopped: { at: "2026-01-01T00:00:00Z", cancelInFlight: false } } as never, held.generation!);
    expect(readLocalRecord(root, NAME)?.stopped).toBeDefined();
    await expect(restart()).rejects.toThrow(/stopped/);
    expect(calls.filter(args => args[0] === "stop" || args[0] === "run" || args[0] === "restart")).toEqual([]);
  });

  it("RESTART-NEVER-TWO-GENERATIONS-ADMIT never has two boots running and never boots an old container again", async () => {
    await launch();
    calls.length = 0;
    vi.mocked(waitForHealth).mockRejectedValueOnce(new Error("Replacement is unhealthy"));
    control.hooks.state = async id => { if (id === ID(3)) throw new Error("Receipt unavailable"); };
    await restart().catch(() => undefined);
    expect([...containers.values()].filter(item => item.running).length).toBeLessThanOrEqual(1);
    expect(calls.some(args => args[0] === "start")).toBe(false);
    // every boot was reserved at a generation no lower than the one before it
    const generations = runs().map(generationArg);
    expect(generations).toEqual([...generations].sort((a, b) => a - b));
  });

  it("refuses a container whose labels are not this deployment's", async () => {
    await launch();
    labelOverride = { [LABELS.name]: "someone-else" };
    calls.length = 0;
    await expect(restart()).rejects.toThrow(/names no container of this deployment/);
    expect(calls.filter(args => args[0] === "stop" || args[0] === "run")).toEqual([]);
  });
});
