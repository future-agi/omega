// A local deployment's record keeps the admission generation that restores and restarts commit on its run-store volume.
// Deterministic Docker/control simulation with real record writes; cloud execution only. The control protocol is the
// scripted one (testing/control-exec-fake.ts); on top of it, every boot follows the serve side's startup rule
// (serve/managed-revision-server.ts with serve/revision-runtime.ts readRevisionAdmissionGeneration): a boot whose
// deployment and revision the volume's admission row names self-activates `restart-<incarnation>` at the volume's
// generation, whatever mode or generation it was started with; any other bootstrap commits only when its
// --revision-admission-generation equals the volume's generation, and otherwise fails startup and exits.
// The volume is simulated: no SQLite store, no real process restart.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { changeLocalDockerEnv, deployLocalDocker, rollbackLocalDocker, scaleLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { restartLocalDocker } from "./local-docker-restart.js";
import { LABELS, readLocalRecord, type LocalDeploymentRecord } from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { createHash as ownerHash } from "node:crypto";
import { realpathSync as ownerRealpath } from "node:fs";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";
/** The owner label a deployment's built image carries: the sha256 of the project's real path (local-images.ts buildLabels). */
const ownerOf = (project: string): string => ownerHash("sha256").update(ownerRealpath(project)).digest("hex");
/** A scripted image's Docker id: sha256 of its reference. */
const imageIdOf = (reference: string): string => `sha256:${ownerHash("sha256").update(reference).digest("hex")}`;

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), relabelImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));

const NAME = "fixture", PORT = 18461, OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
type Labels = Record<string, string>;
type Container = { labels: Labels; id: string; running: boolean; args: readonly string[]; options: DockerCallOptions };
const labelsFrom = (args: readonly string[]): Labels => Object.fromEntries(
  args.flatMap((arg, index) => arg === "--label" ? [args[index + 1]!.split(/=(.*)/s).slice(0, 2)] : []));
const option = (args: readonly string[], name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

let temporary: string, root: string, docker: DockerRunner, calls: string[][], control: ReturnType<typeof controlExecFake>;
let containers: Map<string, Container>, volumes: Map<string, { labels: Labels; createdAt: string }>, serial: number;
/** Revisions whose plain (unmanaged) container never answers its health check. */
let unhealthy: Set<number>;
/** A `docker stop` of this exact id fails once, as when the deployer is killed while it reclaims the retired boot. */
let stopFailsFor: string | undefined;
let runFails: boolean;

/** The volume's studio_admission generation: the highest generation any boot committed on it. */
function volumeGeneration(): number {
  return Math.max(0, ...[...control.boots.values()].map(boot => boot.reply.phase === "active" ? Number(boot.reply.committedAdmissionGeneration) : 0));
}
/** The volume's admission ledger: each committed generation and the kind of operation that committed it. */
let committed: Map<number, string>;
function noteCommits(): void {
  for (const boot of control.boots.values()) {
    if (boot.reply.phase === "active") committed.set(Number(boot.reply.committedAdmissionGeneration), String(boot.reply.operationId).replace(/-boot-\d+$/, ""));
  }
}
const ledger = () => [...committed].sort((a, b) => a[0] - b[0]).map(([generation, operation]) => `${generation} ${operation}`);

/** A boot starts (a `docker run`, or Docker starting the same container again): the serve side's startup rule. */
function boot(item: Container, fresh: boolean): void {
  const mode = option(item.args, "--revision-mode");
  if (mode === undefined) return;
  const candidateArgs = item.args.map((arg, index) => index > 0 && item.args[index - 1] === "--revision-mode" ? "candidate" : arg);
  if (fresh || !control.boots.has(item.id)) control.started(candidateArgs, item.id, item.options);
  try { control.restart(item.id); return; }
  catch { /* the admission row names another revision (or none): no restart */ }
  if (mode !== "bootstrap") return;
  if (Number(option(item.args, "--revision-admission-generation")) === volumeGeneration()) control.started(item.args, item.id, item.options);
  // "managed revision startup failed": the bootstrap CAS lost against the volume's generation, and the process exits.
  else item.running = false;
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockImplementation(async (base: string, options: { revision?: number } = {}) => {
    const port = Number(new URL(base).port);
    const live = [...containers.values()].find(item => item.running && Number(option(item.args, "--publish")?.split(":")[1]) === port &&
      (options.revision === undefined || Number(item.labels[LABELS.revision]) === options.revision));
    if (live === undefined || (option(live.args, "--revision-mode") === undefined && unhealthy.has(Number(live.labels[LABELS.revision])))) {
      throw new Error("scripted revision is not healthy at requested endpoint");
    }
    return { status: "ok" } as never;
  });
  await mkdir(SCRATCH, { recursive: true });
  temporary = await mkdtemp(path.join(SCRATCH, "admission-drift-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  calls = []; containers = new Map(); volumes = new Map(); serial = 0; unhealthy = new Set(); stopFailsFor = undefined; runFails = false;
  control = controlExecFake();
  const matches = (name: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6), key = filter.slice(6, at);
    return Object.hasOwn(labels, key) && labels[key] === filter.slice(at + 1);
  });
  committed = new Map();
  const scripted: DockerRunner = async (args, options) => {
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    if (args[0] === "exec") return control.exec(args, options);
    if (args[0] === "network") return args[1] === "ls" ? OK : result("");
    if (args[0] === "image" && args[1] === "inspect") {
      // A recorded revision's image carries that revision's labels; anything else is the runtime image.
      const entry = readLocalRecord(root, NAME)?.revisions.find(item => item.image === args.at(-1));
      const imageLabels = entry === undefined ? undefined :
        { [LABELS.bundle]: entry.bundleSha256, [LABELS.revision]: String(entry.revision), [LABELS.name]: NAME, [LABELS.prefix]: "omega-deploy", [LABELS.owner]: ownerOf(root) };
      if (imageLabels !== undefined && args.includes("{{json .Config.Labels}}")) return result(JSON.stringify(imageLabels));
      // The ownership proof's identity read (local-docker-proof.ts): Docker's image id beside the same labels.
      if (imageLabels !== undefined && args.some(arg => arg.includes('"id":{{json .Id}}'))) return result(JSON.stringify({ id: imageIdOf(entry!.image), labels: imageLabels }));
      return result(JSON.stringify([{ Id: "runtime", Config: { Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"] } }]));
    }
    if (args[0] === "image" || args[0] === "build" || args[0] === "logs") return OK;
    if (args[0] === "container" && args[1] === "ls") {
      return result([...containers].filter(([name, item]) => matches(name, item.labels, args)).map(([name, item]) => args.some(arg => arg.includes("{{.ID}}")) ? `${item.id} ${name}` : name).join("\n"));
    }
    if (args[0] === "volume" && args[1] === "ls") return result([...volumes].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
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
    if (args[0] === "volume" && args[1] === "rm") { for (const name of args.slice(2)) volumes.delete(name); return OK; }
    if (args[0] === "run" && args.includes("--rm")) return OK; // the run-store copy helper
    if (args[0] === "run" && args.includes("--detach")) {
      if (runFails) { runFails = false; return { code: 1, stdout: "", stderr: "scripted docker run failure" }; }
      const id = (++serial).toString(16).padStart(64, "0");
      const item: Container = { labels: labelsFrom(args), id, running: true, args: [...args], options: { ...options } };
      containers.set(args[args.indexOf("--name") + 1]!, item);
      boot(item, true);
      return result(id);
    }
    if (args[0] === "rename") {
      const from = [...containers].find(([name, item]) => name === args[1] || item.id === args[1]);
      if (from) { containers.delete(from[0]); containers.set(args[2]!, from[1]); }
      return OK;
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: `Error: No such container: ${args.at(-1)}` };
      const item = found[1], format = args[args.indexOf("--format") + 1]!;
      if (format === "{{json .Config.Env}}") return result(JSON.stringify(["GREETING=original", "OMEGA_SERVE_TOKEN=sha256:fixture-digest"]));
      if (format.includes(".Id")) {
        // The image the container was made from, as Docker's image id (the ownership proof compares it with the image's own id).
        const image = readLocalRecord(root, NAME)?.revisions.find(entry => String(entry.revision) === item.labels[LABELS.revision])?.image;
        return result(JSON.stringify({ id: item.id, image: image === undefined ? undefined : imageIdOf(image), labels: item.labels }));
      }
      if (format.includes("Labels")) return result(JSON.stringify(item.labels));
      if (format.includes("json .State")) return result(JSON.stringify({ Running: item.running, Status: item.running ? "running" : "exited",
        ExitCode: item.running ? 0 : 1, FinishedAt: item.running ? "0001-01-01T00:00:00Z" : "2026-01-01T00:00:00Z" }));
      if (format.includes("RestartPolicy")) return result(option(item.args, "--restart") ?? "unless-stopped");
      if (format.includes(".State.Status")) return result(item.running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${item.running} 0` : String(item.running));
    }
    if (args[0] === "stop") {
      if (found && stopFailsFor === found[1].id) { stopFailsFor = undefined; throw new Error("deployer killed while it stopped the retired boot"); }
      if (found) found[1].running = false;
      return OK;
    }
    if (args[0] === "start") {
      if (found) { found[1].running = true; boot(found[1], false); }
      return OK;
    }
    if (args[0] === "update") return OK;
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) for (const [name, item] of containers) if (name === ref || item.id === ref) containers.delete(name);
      return OK;
    }
    throw new Error(`Unexpected scripted Docker operation: ${args.join(" ")}`);
  };
  docker = async (args, options) => {
    calls.push([...args]);
    try { return await scripted(args, options); } finally { noteCommits(); }
  };
  docker = loopbackGateFake(docker);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(temporary, { recursive: true, force: true }); });

const read = (): LocalDeploymentRecord => readLocalRecord(root, NAME)!;
const opts = (extra: Partial<LocalDockerDeployOptions> = {}): LocalDockerDeployOptions => ({ projectPath: root, name: NAME, docker, healthTimeoutMs: 1, ...extra });
const rollback = (revision: number, extra: Partial<LocalDockerDeployOptions> = {}) => rollbackLocalDocker({ ...opts(extra), revision });
/** A managed deploy as the CLI's --managed asks for it (deploy-command.ts committedAdmissionGeneration): the record's managed
 * receipt, else its kept admission generation, else 0. */
const managedGeneration = () => {
  const record = readLocalRecord(root, NAME);
  return record?.managed?.receipt.committedAdmissionGeneration ?? record?.admission?.generation ?? 0;
};
const managedDeploy = (port = PORT, extra: Partial<LocalDockerDeployOptions> = {}) =>
  deployLocalDocker(opts({ port, managedRevision: { expectedAdmissionGeneration: managedGeneration() }, ...extra }));
const observe = <T>(pending: Promise<T>) => pending.then(value => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Two managed revisions on one port: revision 2 is live and holds the admission row. */
async function twoManagedRevisions(): Promise<void> {
  await managedDeploy();
  await managedDeploy();
  expect(read()).toMatchObject({ current: 2, managed: { receipt: { runtime: { revision: 2 } } } });
  expect(read().managed!.receipt.committedAdmissionGeneration).toBe(volumeGeneration());
}
/** The record's two copies of the admission generation, beside the volume's. */
const generations = () => ({ admission: read().admission?.generation, receipt: read().managed?.receipt.committedAdmissionGeneration });
const expectRecordFollowsVolume = () => {
  const volume = volumeGeneration();
  expect(generations(), `the volume's admission ledger is ${JSON.stringify(ledger())}`).toEqual({ admission: volume, receipt: volume });
};

describe("a local deployment's record keeps the admission generation its restores and restarts commit", () => {
  it("a failed rollback that starts the live revision again records the generation that start committed", async () => {
    await twoManagedRevisions();
    unhealthy.add(3); // the rollback's new revision
    // Without a front the CLI asks for a plain rollback (deploy-local-management.ts frontManagedRevision): the live managed
    // boot is stopped, revision 1 fails its health check, and revision 2's own container is started again.
    await expect(rollback(1)).rejects.toThrow(/Revision 2 is serving again/);
    expect(read().current).toBe(2);
    expectRecordFollowsVolume();
  });

  it("a failed managed rollback whose previous revision comes back as a second bootstrap records the generation it committed", async () => {
    await twoManagedRevisions();
    runFails = true;
    const outcome = await observe(rollback(1, { managedRevision: { expectedAdmissionGeneration: managedGeneration() } }));
    expectRecordFollowsVolume();
    expect(message(outcome.error)).toMatch(/Revision 2 is serving again/);
    expect(read().current).toBe(2);
  });

  it("a failed scale that starts the live revision again records the generation that start committed", async () => {
    await twoManagedRevisions();
    unhealthy.add(3);
    await expect(scaleLocalDocker(opts({ memory: "512m" }))).rejects.toThrow(/Revision 2 is serving again/);
    expect(read().current).toBe(2);
    expectRecordFollowsVolume();
  });

  it("a failed env set that starts the live revision again records the generation that start committed", async () => {
    await twoManagedRevisions();
    unhealthy.add(3);
    await expect(changeLocalDockerEnv({ ...opts(), set: { GREETING: "changed" } })).rejects.toThrow(/Revision 2 is serving again/);
    expect(read().current).toBe(2);
    expectRecordFollowsVolume();
  });

  it("restart of a managed deployment records the generation its new boot committed and serves again", async () => {
    await twoManagedRevisions();
    const outcome = await observe(restartLocalDocker({ projectRoot: root, name: NAME, docker, healthTimeoutMs: 1 }));
    expectRecordFollowsVolume();
    expect(outcome.error).toBeUndefined();
    expect(read()).toMatchObject({ current: 2, managed: { receipt: { runtime: { revision: 2 } } } });
  });

  it("after a failed rollback restored the live revision, a keep-data teardown and a managed deploy reach the health wait and succeed", async () => {
    await twoManagedRevisions();
    unhealthy.add(3); // the rollback's new revision
    await expect(rollback(1)).rejects.toThrow(/Revision 2 is serving again/);
    unhealthy.delete(3);
    await teardownLocalDocker({ projectRoot: root, name: NAME, keepData: true, docker });
    expect(read().current).toBeNull();
    vi.mocked(waitForHealth).mockClear();
    const outcome = await observe(managedDeploy());
    expect(message(outcome.error ?? "")).not.toMatch(/Bootstrap outcome unknown|startup failed/);
    expect(outcome.error).toBeUndefined();
    // r3 is the failed rollback's own revision, so the deploy is r4.
    expect(vi.mocked(waitForHealth).mock.calls.some(([, health]) => health?.revision === 4)).toBe(true);
    expect(read()).toMatchObject({ current: 4, managed: { receipt: { runtime: { revision: 4 } } } });
    expectRecordFollowsVolume();
  });

  it("restart after a deploy killed while it reclaimed the retired boot reconciles and restarts, or names the command to run", async () => {
    await managedDeploy(PORT);
    const retired = read().managed!.containerId;
    // A managed redeploy on another port is a parallel cutover; the deployer dies while it stops the retired boot.
    stopFailsFor = retired;
    await managedDeploy(PORT + 1);
    expect(read()).toMatchObject({ current: 2, retiring: { containerId: retired, revision: 1 } });
    expect([...containers.values()].find(item => item.id === retired)?.running).toBe(true);
    const outcome = await observe(restartLocalDocker({ projectRoot: root, name: NAME, docker, healthTimeoutMs: 1 }));
    if (outcome.error === undefined) {
      expectRecordFollowsVolume();
      expect(read()).toMatchObject({ current: 2 });
      expect(read().retiring).toBeUndefined();
    } else {
      expect(message(outcome.error)).not.toMatch(/Revision control rejected/);
      expect(message(outcome.error)).toMatch(/omega deploy [a-z]|docker rm/);
    }
  });
});
