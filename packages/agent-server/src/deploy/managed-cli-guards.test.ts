// Deployer-side guards behind `omega deploy --local-docker --managed`: the CLI cannot see what the deployer compares
// after its own recovery, so these checks sit in the deployer, under its lock. A same-port redeploy of a live managed
// revision is no longer refused: it cuts over behind a front (the fake below answers the front's Docker calls).
// Deterministic orchestration/control simulation with real record CAS; not live Docker proof.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LocalDeployError, localNames, readLocalRecord, recordDirectory } from "./local-record.js";
import { buildProjectImage } from "./local-images.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async original => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  // The owner a real namespace check derives (the sha256 of the project's real path), so the owner label a run carries is the one the
  // retired-boot reclaim proves before it stops or removes that boot.
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, root: string) => createHash("sha256").update(realpathSync(root)).digest("hex")), existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const NAME = "fixture", OK = { code: 0, stdout: "", stderr: "" };
let root: string, docker: DockerRunner, calls: string[][];
let control: ReturnType<typeof controlExecFake>;
// Each fake container keeps the labels its run carried, so the plain-deploy check that the record-named live container is this
// deployment's (managed, prefix, name, owner, revision labels) sees what Docker would answer.
let containers: Map<string, { id: string; running: boolean; front?: boolean; labels: Record<string, string> }>;
let existingVolumes: string[];
// The front's side: labelled volumes by name, and the target the front holds.
let volumes: Map<string, Record<string, string>>;
let frontTarget: { generation: number; host: string; port: number } | undefined;
// A managed deploy with the in-place replacement opt-out (refuseInPlaceReplace; the CLI itself passes frontCutover). `port` undefined = no --port.
const launch = (port: number | undefined) => deployLocalDocker({ projectPath: root, name: NAME, ...(port === undefined ? {} : { port }), docker, healthTimeoutMs: 0,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0, refuseInPlaceReplace: true } });
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "managed-cli-guards-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  calls = []; containers = new Map(); control = controlExecFake(); existingVolumes = []; volumes = new Map(); frontTarget = undefined;
  let serial = 0;
  docker = async (args, options): Promise<DockerResult> => {
    calls.push([...args]);
    const front = [...containers.values()].find(item => item.front === true && (item.id === args[4] || item.id === args[1]));
    if (args[0] === "exec" && front !== undefined) {
      if (!front.running) return { code: 1, stdout: "", stderr: "container is not running" };
      if (args.at(-1) !== "set") return { ...OK, stdout: frontTarget === undefined ? "{}" : JSON.stringify(frontTarget) };
      const next = JSON.parse(String(options?.input)) as { generation: number; host: string; port: number };
      const accepted = next.generation > (frontTarget?.generation ?? 0);
      if (accepted) frontTarget = next;
      return { ...OK, stdout: JSON.stringify({ ok: accepted, generation: frontTarget?.generation ?? 0 }) };
    }
    if (args[0] === "volume" && args[1] === "create") {
      const labels = Object.fromEntries(args.flatMap((arg, i) => arg === "--label" ? [args[i + 1]!.split(/=(.*)/s).slice(0, 2)] : []));
      if (!volumes.has(args.at(-1)!)) volumes.set(args.at(-1)!, labels);
      return { ...OK, stdout: args.at(-1)! };
    }
    if (args[0] === "volume" && args[1] === "inspect" && volumes.has(args.at(-1)!)) {
      return { ...OK, stdout: JSON.stringify({ createdAt: "volume-created", labels: volumes.get(args.at(-1)!) }) };
    }
    if (args[0] === "volume" && args[1] === "inspect" && args.at(-1)!.endsWith("-front-state")) return { code: 1, stdout: "", stderr: "Error: No such volume" };
    if (args[0] === "exec") {
      if (![...containers.values()].some(item => item.id === args[4] && item.running)) throw new Error("Unavailable boot");
      return control.exec(args, options);
    }
    if (args[0] === "volume" && args[1] === "ls") return { ...OK, stdout: existingVolumes.join("\n") };
    if (args[0] === "image" && args[1] === "inspect") return { ...OK, stdout: JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"]
    } }]) };
    if (args[0] === "run" && args.includes("--detach")) {
      const id = (++serial).toString(16).padStart(64, "0"), isFront = args.includes("--entrypoint");
      const labels = Object.fromEntries(args.flatMap((arg, i) => arg === "--label" ? [args[i + 1]!.split(/=(.*)/s).slice(0, 2)] : []));
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, labels, ...(isFront ? { front: true } : {}) });
      if (isFront) frontTarget = undefined; else control.started(args, id, options);
      return { ...OK, stdout: id };
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${args.at(-1)}` };
      const format = args[args.indexOf("--format") + 1]!;
      const item = found[1];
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

const activated = () => calls.findIndex(args => args[0] === "exec" && args[8] === "activate");
// The front container's own run (a first front's seed run of its control script is not one).
const frontRuns = () => calls.filter(args => args[0] === "run" && args.includes("--detach") && args.includes("--entrypoint"));

it("a managed redeploy that recovery leaves on the same port cuts over behind a front, and the live revision stops only after the new one is active", async () => {
  await launch(18561);
  vi.mocked(waitForHealth).mockRejectedValueOnce(new Error("Crash after activation"));
  await expect(launch(18562)).rejects.toThrow("Managed cutover needs reconciliation");
  expect(readLocalRecord(root, NAME)!.pendingCutover).toMatchObject({ candidatePort: 18562 });
  calls.length = 0;
  // Recovery commits the active candidate on 18562; the deploy then compares 18562 with 18562 and takes the front path.
  await launch(18562);
  const record = readLocalRecord(root, NAME)!;
  expect(record.pendingBootstrap).toBeUndefined();
  expect(record.pendingCutover).toBeUndefined();
  expect(record).toMatchObject({ port: 18562, current: 3, front: { generation: 1, targetRevision: 3 } });
  expect(frontRuns()).toHaveLength(1);
  expect(frontRuns()[0]).toEqual(expect.arrayContaining(["--publish", "127.0.0.1:18562:8080"]));
  const liveId = (2).toString(16).padStart(64, "0");
  expect(activated()).toBeGreaterThanOrEqual(0);
  expect(calls.findIndex(args => args[0] === "stop" && args.at(-1) === liveId)).toBeGreaterThan(activated());
});

it("a same-port managed redeploy with refuseInPlaceReplace cuts over behind a front instead of being refused", async () => {
  await launch(18564);
  calls.length = 0;
  for (const port of [undefined, 18564]) await launch(port);
  expect(readLocalRecord(root, NAME)).toMatchObject({ port: 18564, current: 3, front: { generation: 2, targetRevision: 3 } });
  expect(frontRuns()).toHaveLength(1);
  expect(frontRuns()[0]).toEqual(expect.arrayContaining(["--publish", "127.0.0.1:18564:8080"]));
  expect(frontTarget).toMatchObject({ generation: 2, port: 8080 });
});

it("a managed deploy with no record refuses a run-store volume that already exists", async () => {
  existingVolumes = [localNames(DEFAULT_RESOURCE_PREFIX, NAME).volume];
  const refusal = await launch(18563).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(LocalDeployError);
  expect((refusal as Error).message).toContain(`Run omega deploy teardown --local-docker --name ${NAME}, or deploy without --managed.`);
  expect(calls.some(args => args[0] === "volume" && args[1] === "create")).toBe(false);
  expect(vi.mocked(buildProjectImage)).not.toHaveBeenCalled();
  expect(readLocalRecord(root, NAME)).toBeUndefined();
});

const deployerOptions = (port: number, refuseInPlaceReplace: unknown) => ({ projectPath: root, name: NAME, port, docker, healthTimeoutMs: 0,
  managedRevision: { expectedAdmissionGeneration: 0, refuseInPlaceReplace } as never });

it("a refuseInPlaceReplace that is not a boolean is refused before any side effect", async () => {
  for (const value of ["true", 1, null, {}]) {
    const refusal = await deployLocalDocker(deployerOptions(18570, value)).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(LocalDeployError);
    expect((refusal as Error).message).toMatch(/refuseInPlaceReplace/);
  }
  expect(calls).toEqual([]);
  expect(readLocalRecord(root, NAME)).toBeUndefined();
});

it("refuseInPlaceReplace is read once: a getter that flips after the first read cannot send a same-port redeploy back to stopping the live revision first", async () => {
  await launch(18571);
  let reads = 0;
  const managedRevision = { expectedAdmissionGeneration: readLocalRecord(root, NAME)!.managed!.receipt.committedAdmissionGeneration,
    get refuseInPlaceReplace() { return ++reads === 1; } };
  calls.length = 0;
  await deployLocalDocker({ projectPath: root, name: NAME, port: 18571, docker, healthTimeoutMs: 0, managedRevision });
  expect(reads).toBe(1);
  expect(readLocalRecord(root, NAME)).toMatchObject({ current: 2, front: { generation: 1, targetRevision: 2 } });
  expect(activated()).toBeGreaterThanOrEqual(0);
  expect(calls.findIndex(args => args[0] === "stop")).toBeGreaterThan(activated());
});

it("a managed deploy with refuseInPlaceReplace over a live unmanaged deployment is refused before any side effect", async () => {
  await deployLocalDocker({ projectPath: root, name: NAME, port: 18572, docker, healthTimeoutMs: 0 });
  const live = readLocalRecord(root, NAME)!;
  expect(live.current).not.toBeNull();
  expect(live.managed).toBeUndefined();
  calls.length = 0; vi.mocked(buildProjectImage).mockClear();
  for (const port of [undefined, 18572, 18573]) {
    const refusal = await launch(port).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(LocalDeployError);
    expect((refusal as Error).message).toMatch(/Deploy without --managed or tear it down first/);
  }
  expect(calls.some(args => ["stop", "run", "rm"].includes(args[0]!))).toBe(false);
  expect(vi.mocked(buildProjectImage)).not.toHaveBeenCalled();
  expect(readLocalRecord(root, NAME)).toEqual(live);
});

it("a corrupt recorded drain timeout is refused before any Docker call", async () => {
  await launch(18574);
  const file = path.join(recordDirectory(root, NAME), "deployment.json");
  const record = JSON.parse(readFileSync(file, "utf8"));
  record.revisions.find((item: { revision: number }) => item.revision === record.current).drainTimeoutS = 0;
  writeFileSync(file, JSON.stringify(record));
  calls.length = 0; vi.mocked(buildProjectImage).mockClear();
  const refusal = await launch(18575).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(LocalDeployError);
  expect((refusal as Error).message).toBe("Invalid drain timeout in the local deployment record.");
  expect(calls).toEqual([]);
  expect(vi.mocked(buildProjectImage)).not.toHaveBeenCalled();
});
