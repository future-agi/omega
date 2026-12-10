// broker2 M2: a managed deploy adopts a live never-managed deployment and a leftover run-store volume (no refusal).
// Deterministic orchestration/control simulation with real record CAS; not live Docker proof.
import { readFileSync, writeFileSync } from "node:fs";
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
let root: string, docker: DockerRunner, calls: string[][];
let control: ReturnType<typeof controlExecFake>;
// Each fake container keeps the --label pairs its `docker run` gave it, so the plain-deploy check that the record-named live container
// is this deployment's (refuseForeignLiveContainer: managed, prefix, name, owner, revision labels) sees what real Docker would report.
let containers: Map<string, { id: string; running: boolean; labels: Record<string, string> }>;
const runLabels = (args: readonly string[]): Record<string, string> => Object.fromEntries(
  args.flatMap((arg, index) => arg === "--label" ? [args[index + 1]!.split(/=(.*)/s).slice(0, 2)] : []));
let existingVolumes: string[];
let volumeLabels: Record<string, string> | "unreadable";
// As `omega deploy --managed` calls it: with the in-place replacement opt-out. `port` undefined = no --port.
const adopt = (port: number | undefined) => deployLocalDocker({ projectPath: root, name: NAME, ...(port === undefined ? {} : { port }), docker, healthTimeoutMs: 0,
  managedRevision: { expectedAdmissionGeneration: 0 } });
const plain = (port: number) => deployLocalDocker({ projectPath: root, name: NAME, port, docker, healthTimeoutMs: 0 });
const launch = (port: number | undefined) => deployLocalDocker({ projectPath: root, name: NAME, ...(port === undefined ? {} : { port }), docker, healthTimeoutMs: 0,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0, refuseInPlaceReplace: true } });
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "managed-cli-guards-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  calls = []; containers = new Map(); control = controlExecFake(); existingVolumes = []; volumeLabels = { "org.omega.deploy.prefix": DEFAULT_RESOURCE_PREFIX, "org.omega.deploy.name": NAME, "org.omega.deploy.owner": "fixture-owner" };
  let serial = 0;
  docker = async (args, options): Promise<DockerResult> => {
    calls.push([...args]);
    if (args[0] === "exec") {
      if (![...containers.values()].some(item => item.id === args[4] && item.running)) throw new Error("Unavailable boot");
      return control.exec(args, options);
    }
    if (args[0] === "volume" && args[1] === "inspect") {
      return volumeLabels === "unreadable" ? { code: 1, stdout: "", stderr: "Error: No such volume" }
        : { ...OK, stdout: JSON.stringify({ createdAt: "2026-01-01T00:00:00Z", labels: volumeLabels }) };
    }
    if (args[0] === "volume" && args[1] === "ls") return { ...OK, stdout: existingVolumes.join("\n") };
    if (args[0] === "image" && args[1] === "inspect") return { ...OK, stdout: JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"]
    } }]) };
    if (args[0] === "run" && args.includes("--detach")) {
      const id = (++serial).toString(16).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, labels: runLabels(args) });
      control.started(args, id, options);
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
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });


it.each([undefined, 18602])("ADOPT-LIVE-UNMANAGED-READS-GENERATION: a managed deploy (port %s) adopts a live never-managed deployment at generation 0 and commits 1", async (port) => {
  await plain(18601);
  const live = readLocalRecord(root, NAME)!;
  expect(live.managed).toBeUndefined(); expect(live).not.toHaveProperty("admission");
  const oldContainer = live.revisions.find(item => item.revision === live.current)!.container;
  calls.length = 0;
  await adopt(port);
  const record = readLocalRecord(root, NAME)!;
  expect(record.managed?.receipt.committedAdmissionGeneration).toBe(1);
  expect(record).toMatchObject({ admission: { generation: 1 }, current: 2 });
  expect(record.pendingBootstrap).toBeUndefined();
  // Same port: the old revision is stopped by its container name before the candidate boots.
  if (port === undefined) expect(calls.some(args => args[0] === "stop" && args.at(-1) === oldContainer)).toBe(true);
});

it("ADOPT-FAILED-CANDIDATE-RESTORES-UNMANAGED: a failed adoption restarts the old unmanaged revision and leaves the record unmanaged", async () => {
  await plain(18603);
  const live = readLocalRecord(root, NAME)!;
  const oldContainer = live.revisions.find(item => item.revision === live.current)!.container;
  vi.mocked(waitForHealth).mockRejectedValueOnce(new Error("candidate never became healthy"));
  calls.length = 0;
  const failure = await adopt(undefined).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(LocalDeployError);
  expect(calls.some(args => args[0] === "start" && args.at(-1) === oldContainer)).toBe(true);
  const record = readLocalRecord(root, NAME)!;
  expect(record.current).toBe(live.current);
  expect(record.managed).toBeUndefined();
  expect(record.pendingBootstrap).toBeUndefined();
});

it("ADOPT-LEFTOVER-VOLUME: a managed deploy with no record adopts a run-store volume whose labels match this project and name", async () => {
  existingVolumes = [localNames(DEFAULT_RESOURCE_PREFIX, NAME).volume];
  await adopt(18604);
  expect(readLocalRecord(root, NAME)).toMatchObject({ managed: { receipt: { committedAdmissionGeneration: 1 } }, admission: { generation: 1 } });
});

it("ADOPT-LEFTOVER-VOLUME: a leftover volume labelled for another project or owner is refused before any side effect", async () => {
  existingVolumes = [localNames(DEFAULT_RESOURCE_PREFIX, NAME).volume];
  volumeLabels = { "org.omega.deploy.prefix": DEFAULT_RESOURCE_PREFIX, "org.omega.deploy.name": "someone-else", "org.omega.deploy.owner": "fixture-owner" };
  calls.length = 0;
  const refusal = await adopt(18605).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(LocalDeployError);
  expect((refusal as Error).message).toMatch(/labels of the run-store volume .* do not match this project and name/);
  expect(calls.some(args => ["stop", "run", "rm"].includes(args[0]!))).toBe(false);
  expect(readLocalRecord(root, NAME)).toBeUndefined();
});

it("ADOPT-UNREADABLE-GENERATION-REFUSES: when the leftover volume's labels cannot be read, the deploy is refused before any side effect", async () => {
  existingVolumes = [localNames(DEFAULT_RESOURCE_PREFIX, NAME).volume];
  volumeLabels = "unreadable";
  calls.length = 0;
  const refusal = await adopt(18606).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(LocalDeployError);
  expect((refusal as Error).message).toMatch(/labels of the run-store volume .* could not be read/);
  expect(calls.some(args => ["stop", "run", "rm"].includes(args[0]!))).toBe(false);
  expect(readLocalRecord(root, NAME)).toBeUndefined();
});

// A bootstrap migrates the shared store before it is admitted, so an adoption copies the stopped old revision's store
// first and puts it back before the old revision restarts. The copy itself is proven on a real store in run-store-copy.test.ts.
// The helper is recognised by its shape (a removed-on-exit run with the run-store volume, ending `<mode> /data`), not by its script.
const storeHelper = (args: readonly string[]) => args[0] === "run" && args.includes("--rm") && !args.includes("--detach") && args.at(-1) === "/data";
const copyCall = (args: readonly string[], mode: string) => storeHelper(args) && args.at(-2) === mode;
const indexOf = (match: (args: readonly string[]) => boolean) => calls.findIndex(args => match(args));

it("ADOPT-COPIES-STORE-BEFORE-BOOTSTRAP: the old revision is stopped, its store copied, then the candidate boots; a committed adoption discards the copy", async () => {
  await plain(18607);
  const live = readLocalRecord(root, NAME)!;
  const oldContainer = live.revisions.find(item => item.revision === live.current)!.container;
  calls.length = 0;
  await adopt(undefined);
  const stop = indexOf(args => args[0] === "stop" && args.at(-1) === oldContainer);
  const save = indexOf(args => copyCall(args, "save"));
  const boot = indexOf(args => args[0] === "run" && args.includes("--detach"));
  expect(stop).toBeGreaterThanOrEqual(0);
  expect(save).toBeGreaterThan(stop);
  expect(boot).toBeGreaterThan(save);
  const helper = calls[save]!;
  expect(helper).toEqual(expect.arrayContaining(["--rm", "--network", "none", "--volume", `${localNames(DEFAULT_RESOURCE_PREFIX, NAME).volume}:/data`]));
  expect(indexOf(args => copyCall(args, "discard"))).toBeGreaterThan(boot);
  expect(indexOf(args => copyCall(args, "restore"))).toBe(-1);
  expect(readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration).toBe(1);
});

it("ADOPT-FAILED-RESTORES-STORE-BEFORE-OLD-STARTS: a failed adoption puts the copied store back after the candidate is removed and before the old revision starts", async () => {
  await plain(18608);
  const live = readLocalRecord(root, NAME)!;
  const oldContainer = live.revisions.find(item => item.revision === live.current)!.container;
  vi.mocked(waitForHealth).mockRejectedValueOnce(new Error("candidate never became healthy"));
  calls.length = 0;
  const failure = await adopt(undefined).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(LocalDeployError);
  const removed = indexOf(args => args[0] === "rm" && args.includes("--force"));
  const restore = indexOf(args => copyCall(args, "restore"));
  const start = indexOf(args => args[0] === "start" && args.at(-1) === oldContainer);
  expect(removed).toBeGreaterThanOrEqual(0);
  expect(restore).toBeGreaterThan(removed);
  expect(start).toBeGreaterThan(restore);
  expect(indexOf(args => copyCall(args, "discard"))).toBe(-1);
  expect(readLocalRecord(root, NAME)).toMatchObject({ current: live.current });
});

it("ADOPT-RESTORE-FAILS-OLD-NOT-STARTED: when the copy cannot be put back, the old revision is not started on the migrated store, and the error says where the copy is", async () => {
  await plain(18609);
  const live = readLocalRecord(root, NAME)!;
  const oldContainer = live.revisions.find(item => item.revision === live.current)!.container;
  vi.mocked(waitForHealth).mockRejectedValueOnce(new Error("candidate never became healthy"));
  const inner = docker;
  docker = async (args, options) => copyCall(args, "restore") ? { code: 1, stdout: "", stderr: "restore failed" } : inner(args, options);
  calls.length = 0;
  const failure = await adopt(undefined).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(LocalDeployError);
  expect((failure as Error).message).toMatch(/not restarted/);
  expect((failure as Error).message).toContain(".omega-adoption-store-copy");
  expect(calls.some(args => args[0] === "start" && args.at(-1) === oldContainer)).toBe(false);
  expect(readLocalRecord(root, NAME)?.current).toBeNull();
});

it("ADOPT-COPY-FAILS-NO-BOOTSTRAP: when the store cannot be copied, no candidate boots and the old revision starts again on its untouched store", async () => {
  await plain(18610);
  const live = readLocalRecord(root, NAME)!;
  const oldContainer = live.revisions.find(item => item.revision === live.current)!.container;
  const inner = docker;
  docker = async (args, options) => copyCall(args, "save") ? { code: 1, stdout: "", stderr: "copy failed" } : inner(args, options);
  calls.length = 0;
  const failure = await adopt(undefined).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(LocalDeployError);
  expect(calls.some(args => args[0] === "run" && args.includes("--detach"))).toBe(false);
  expect(indexOf(args => copyCall(args, "restore"))).toBe(-1);
  expect(calls.some(args => args[0] === "start" && args.at(-1) === oldContainer)).toBe(true);
  expect(readLocalRecord(root, NAME)).toMatchObject({ current: live.current });
});

it("ADOPT-COPY-ONLY-FOR-ADOPTION: an unmanaged replacement takes no store copy", async () => {
  await plain(18611);
  calls.length = 0;
  await plain(18611);
  expect(calls.some(args => storeHelper(args))).toBe(false);
});
