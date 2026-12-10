// Local deployment audit events across managed revisions (omega deploy --local-docker, the CLI default: managedRevision with
// frontCutover: true). Evidence class: scripted Docker, control and front simulation; no daemon, no live traffic. The deploy,
// rollback, scale and env orchestration, the record writers and the event recorder (local-docker-events.ts) are the real ones;
// the events are read back with localDockerEvents as `omega deploy events --local-docker --json` reads them.
// The Docker double is copied from local-docker-front-cutover.test.ts (not imported), trimmed of its crash hook.
import { createHash as ownerHash } from "node:crypto";
import { realpathSync as ownerRealpath } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { changeLocalDockerEnv, deployLocalDocker, rollbackLocalDocker, scaleLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { localDockerEvents } from "./local-docker-ops.js";
import { LABELS, localNames, readLocalRecord, recordDirectory, retireManagedBoots, writeCandidateFailure, writeCandidatePlaceholder, writeLocalRecord,
  type LocalDeploymentRecord } from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";
/** The owner label a deployment's built image carries: the sha256 of the project's real path (local-images.ts buildLabels). */
const ownerOf = (project: string): string => ownerHash("sha256").update(ownerRealpath(project)).digest("hex");

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(), relabelImage: vi.fn(async () => undefined),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (original) => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, projectRoot: string) => ownerOf(projectRoot)), existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));

const NAME = "fixture", PREFIX = "omega-deploy", NAMES = localNames(PREFIX, NAME), USER_PORT = 18461, OTHER_PORT = 18462;
const FRONT_STATE = `${NAMES.repository}-front-state`;
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const ID_FORMAT = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
// The ownership proof's identity reads (local-docker-proof.ts).
const IMAGE_IDENTITY = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
const CONTAINER_IDENTITY = '{"id":{{json .Id}},"image":{{json .Image}},"labels":{{json .Config.Labels}}}';
const VOLUME_FORMAT = '{"createdAt":{{json .CreatedAt}},"labels":{{json .Labels}}}';
const ok = (stdout = ""): DockerResult => ({ code: 0, stdout, stderr: "" });
type Box = { id: string; running: boolean; args: readonly string[]; options: DockerCallOptions; labels: Record<string, string>; port: number; front: boolean; state?: string;
  policy: string };
type Target = { generation: number; host: string; port: number };

let root: string;
let control: ReturnType<typeof controlExecFake>;
let docker: DockerRunner;
let calls: string[][];
let boxes: Map<string, Box>;
let networks: Set<string>;
let serial: number;
let target: Target | undefined;
// Volumes by name with their labels, and the front target each state volume holds (a front without one keeps it on tmpfs).
let volumes: Map<string, Record<string, string>>;
let stateTargets: Map<string, Target>;
let setInputs: Target[];
// What seed runs (a first front's target, written onto its state volume before the front starts) were given.
let seedInputs: Target[];
// Seed containers a failed or timed-out seed run left behind (id -> labels), and every `docker image inspect --format {{.Id}}` asked.
let seedLeftovers: Map<string, Record<string, string>>;
let imageIdCalls: string[];
let unhealthy: Set<number>;
let healthBases: string[];
let fetched: string[];
let hooks: { onSet?: (next: Target) => void; setReply?: "lost"; failRun?: number; setRefusals?: number; healthMisses?: number; corruptRead?: boolean;
  onFrontRun?: () => void; onFrontStart?: () => void; seedRefused?: boolean; seedLeaves?: boolean; logs?: string };

const ID = (n: number) => n.toString(16).padStart(64, "0");
const labelsOf = (args: readonly string[]) => Object.fromEntries(args.flatMap((arg, i) => arg === "--label" ? [args[i + 1]!.split(/=(.*)/s).slice(0, 2)] : []));
const published = (args: readonly string[]) => Number(args[args.indexOf("--publish") + 1]!.split(":")[1]);
const byRef = (ref: string) => [...boxes].find(([name, box]) => name === ref || box.id === ref);
const container = (revision: number) => boxes.get(NAMES.container(revision));
const front = () => boxes.get(NAMES.front);
const record = () => readLocalRecord(root, NAME)! as LocalDeploymentRecord;
const runs = () => calls.filter(args => args[0] === "run" && args.includes("--detach"));
// The front container's own run or create (a seed run of its control script is neither).
const frontMade = (args: readonly string[]) => ((args[0] === "run" && args.includes("--detach")) || args[0] === "create") && args.includes("--entrypoint");
const frontRuns = () => calls.filter(frontMade);
const revisionRuns = () => runs().filter(args => !args.includes("--entrypoint"));
const at = (match: (args: string[]) => boolean) => calls.findIndex(match);
const imageIdOf = (ref: string) => [...ref].reduce((sum, ch) => (sum * 31 + ch.charCodeAt(0)) % 0xffffffff, 7).toString(16).padStart(8, "0").repeat(8);
const isSet = (args: string[]) => args[0] === "exec" && args.at(-1) === "set";
const isSeed = (args: string[]) => args[0] === "run" && args.includes("--rm") && args.at(-1) === "set";
const controlVerb = (args: readonly string[]) => args[0] === "exec" && args.length === 10 ? args[8] : undefined;

beforeEach(async () => {
  vi.clearAllMocks();
  // A constant per-user local deploy key (no key file, no ledger): the records these deploys write carry a secrets MAC it verifies.
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", "5".repeat(64)); vi.stubEnv("OMEGA_HOME", "");
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "events-cutover-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  control = controlExecFake(); calls = []; boxes = new Map(); networks = new Set(); serial = 0; target = undefined; setInputs = []; seedInputs = []; seedLeftovers = new Map(); imageIdCalls = [];
  volumes = new Map(); stateTargets = new Map();
  unhealthy = new Set(); healthBases = []; fetched = []; hooks = {};
  vi.mocked(waitForHealth).mockReset().mockImplementation(async (base, options = {}) => {
    healthBases.push(base);
    if (options.revision !== undefined && unhealthy.has(options.revision)) throw new Error(`Revision ${options.revision} is unhealthy`);
    if ((hooks.healthMisses ?? 0) > 0) { hooks.healthMisses = hooks.healthMisses! - 1; throw new Error("One health probe missed"); }
    // Like the real server, a revision serves /health only once activated: a prepared candidate has no serving listener.
    const box = [...boxes.values()].find(item => item.running && !item.front && item.port === Number(new URL(base).port));
    // (An unmanaged container has no revision mode and serves as soon as it runs.)
    if (box !== undefined && box.args.includes("--revision-mode") && !control.active(box.id)) throw new Error("A prepared candidate does not serve before activation");
    return { status: "ok" } as never;
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    fetched.push(String(input));
    return String(input).endsWith("/health") ? Response.json({ status: "ok", worker: "ready" })
      : Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] });
  });
  docker = async (args, options = {}) => {
    calls.push([...args]);
    // A recorded revision image (a rollback checks its labels against the record); anything else is the runtime image.
    if (args[0] === "image" && args[1] === "inspect" && args.includes("{{json .Config.Labels}}")) {
      const revision = Number(args.at(-1)!.split(":r")[1]);
      const item = readLocalRecord(root, NAME)?.revisions.find(entry => entry.revision === revision);
      return ok(JSON.stringify({ [LABELS.bundle]: item?.bundleSha256, [LABELS.revision]: String(revision), [LABELS.name]: NAME, [LABELS.prefix]: PREFIX, [LABELS.owner]: ownerOf(root) }));
    }
    // The ownership proof's identity read (local-docker-proof.ts): a recorded revision image's Docker Id beside the same labels.
    if (args[0] === "image" && args[1] === "inspect" && args.includes(IMAGE_IDENTITY)) {
      const revision = Number(args.at(-1)!.split(":r")[1]);
      const item = readLocalRecord(root, NAME)?.revisions.find(entry => entry.revision === revision);
      if (item === undefined) return { code: 1, stdout: "", stderr: `Error: No such image: ${args.at(-1)}` };
      return ok(JSON.stringify({ id: `sha256:${imageIdOf(args.at(-1)!)}`, labels: { [LABELS.bundle]: item.bundleSha256, [LABELS.revision]: String(revision),
        [LABELS.name]: NAME, [LABELS.prefix]: PREFIX, [LABELS.owner]: ownerOf(root) } }));
    }
    // An image's Id is its content, not its tag: a tag can be moved to another image between two commands.
    if (args[0] === "image" && args[1] === "inspect" && args.includes("{{.Id}}")) {
      imageIdCalls.push(args.at(-1)!);
      return ok(`sha256:${imageIdOf(args.at(-1)!)}`);
    }
    if (args[0] === "image" && args[1] === "inspect") return ok(JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"] } }]));
    if (args[0] === "image") return ok();
    if (args[0] === "volume" && args[1] === "ls") return ok();
    if (args[0] === "volume" && args[1] === "inspect") {
      // The run store reads as present (as before); any other volume exists only once created.
      const labels = volumes.get(args.at(-1)!);
      if (labels === undefined && args.at(-1) !== NAMES.volume) return { code: 1, stdout: "", stderr: `Error: No such volume: ${args.at(-1)}` };
      return ok(JSON.stringify({ createdAt: "volume-created", labels: labels ?? {} }));
    }
    if (args[0] === "volume" && args[1] === "create") { if (!volumes.has(args.at(-1)!)) volumes.set(args.at(-1)!, labelsOf(args)); return ok(args.at(-1)); }
    if (args[0] === "volume" && args[1] === "rm") {
      // Like Docker, a volume a container still uses (running or not) is not removed.
      if ([...boxes.values()].some(box => box.state === args.at(-1))) return { code: 1, stdout: "", stderr: `Error response from daemon: remove ${args.at(-1)}: volume is in use` };
      volumes.delete(args.at(-1)!); stateTargets.delete(args.at(-1)!); return ok(args.at(-1));
    }
    if (args[0] === "volume") return ok(args.at(-1));
    if (args[0] === "network" && args[1] === "inspect") return networks.has(args.at(-1)!) ? ok("e".repeat(64)) : { code: 1, stdout: "", stderr: `No such network: ${args.at(-1)}` };
    if (args[0] === "network" && args[1] === "create") { networks.add(args.at(-1)!); return ok("e".repeat(64)); }
    // Containers by label, as Docker filters them: one `--filter label=k=v` per label, every one an exact match.
    if (args[0] === "container" && args[1] === "ls" && args.includes("label=org.omega.deploy.role=front-seed")) {
      const wanted = args.flatMap((arg, i) => args[i - 1] === "--filter" && arg.startsWith("label=") ? [arg.slice(6).split(/=(.*)/s).slice(0, 2) as [string, string]] : []);
      return ok([...seedLeftovers].filter(([, labels]) => wanted.every(([key, value]) => labels[key] === value)).map(([id]) => id).join("\n"));
    }
    if (args[0] === "container" && args[1] === "ls") return ok([...boxes].map(([name, box]) => `${box.id} ${name}`).join("\n"));
    // A container's output (what `docker logs` reads), on stderr as a server's errors are.
    if (args[0] === "logs") return byRef(args.at(-1)!) === undefined ? { code: 1, stdout: "", stderr: `Error: No such container: ${args.at(-1)}` }
      : { code: 0, stdout: "", stderr: hooks.logs ?? "" };
    // A seed run of the front's control script writes onto the state volume it mounts, under the same generation fence.
    if (isSeed([...args])) {
      const state = args[args.indexOf("--volume") + 1]!.split(":")[0]!, next = JSON.parse(String(options.input)) as Target;
      seedInputs.push(next);
      if (hooks.seedLeaves === true) {
        // The run missed its deadline or failed with its container still alive: the seed's own, and another deployment's.
        const own = labelsOf(args), other = { ...own, [LABELS.name]: "someone-else" };
        seedLeftovers.set(ID(901), own); seedLeftovers.set(ID(902), other);
        return { code: 1, stdout: "", stderr: "seed failed" };
      }
      const held = stateTargets.get(state)?.generation ?? 0;
      if (hooks.seedRefused === true) { delete hooks.seedRefused; return ok(JSON.stringify({ ok: false, generation: held })); }
      if (next.generation > held) stateTargets.set(state, next);
      return ok(JSON.stringify({ ok: next.generation > held, generation: Math.max(next.generation, held) }));
    }
    // Like Docker, a created container takes a port only once it starts, and a name in use is refused.
    if (args[0] === "create") {
      const name = args[args.indexOf("--name") + 1]!, labels = labelsOf(args);
      if (boxes.has(name)) return { code: 125, stdout: "", stderr: `Conflict. The container name "/${name}" is already in use.` };
      const id = ID(++serial), isFront = labels["org.omega.deploy.role"] === "front";
      const state = isFront && args.includes("--volume") ? args[args.indexOf("--volume") + 1]!.split(":")[0]! : undefined;
      const policy = args.includes("--restart") ? args[args.indexOf("--restart") + 1]! : "no";
      boxes.set(name, { id, running: false, args, options: { ...options }, labels, port: published(args), front: isFront, policy, ...(state === undefined ? {} : { state }) });
      return ok(id);
    }
    if (args[0] === "run" && args.includes("--detach")) {
      const name = args[args.indexOf("--name") + 1]!, labels = labelsOf(args), port = published(args);
      if (hooks.failRun !== undefined && labels[LABELS.revision] === String(hooks.failRun)) { delete hooks.failRun; return { code: 1, stdout: "", stderr: "scripted run failure" }; }
      if ([...boxes.values()].some(box => box.running && box.port === port)) return { code: 125, stdout: "", stderr: `Bind for 127.0.0.1:${port} failed: port is already allocated` };
      const id = ID(++serial), isFront = labels["org.omega.deploy.role"] === "front";
      const state = isFront && args.includes("--volume") ? args[args.indexOf("--volume") + 1]!.split(":")[0]! : undefined;
      const policy = args.includes("--restart") ? args[args.indexOf("--restart") + 1]! : "no";
      boxes.set(name, { id, running: true, args, options: { ...options }, labels, port, front: isFront, policy, ...(state === undefined ? {} : { state }) });
      if (isFront) { target = state === undefined ? undefined : stateTargets.get(state); hooks.onFrontRun?.(); } else control.started(args, id, { ...options });
      return ok(id);
    }
    const found = byRef(args.at(-1)!) ?? (args[0] === "exec" ? byRef(args[args[1] === "-i" ? 4 : 1]!) : undefined);
    if (args[0] === "exec") {
      if (!found || !found[1].running) return { code: 1, stdout: "", stderr: "container is not running" };
      if (!found[1].front) return control.exec(args, options);
      if (args.at(-1) === "set") {
        const next = JSON.parse(String(options.input)) as Target;
        setInputs.push(next);
        hooks.onSet?.(next);
        // A refused write (the front answers, but does not take the target): nothing is applied.
        if ((hooks.setRefusals ?? 0) > 0) {
          hooks.setRefusals = hooks.setRefusals! - 1;
          return ok(JSON.stringify({ ok: false, generation: target?.generation ?? 0 }));
        }
        const accepted = next.generation > (target?.generation ?? 0);
        if (accepted) { target = next; if (found[1].state !== undefined) stateTargets.set(found[1].state, next); }
        if (hooks.setReply === "lost") { delete hooks.setReply; return { code: 1, stdout: "", stderr: "exec ack lost" }; }
        return ok(JSON.stringify({ ok: accepted, generation: accepted ? next.generation : target?.generation ?? 0 }));
      }
      if (hooks.corruptRead === true) return ok("{\"generation\":");
      return ok(target === undefined ? "{}" : JSON.stringify(target));
    }
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: `No such container: ${args.at(-1)}` };
      const box = found[1], format = args[args.indexOf("--format") + 1]!;
      if (format === ID_FORMAT) return ok(JSON.stringify({ id: box.id, labels: box.labels }));
      // The ownership proof's container read (local-docker-proof.ts): `.Image` is the Id of the revision image the container runs.
      if (format === CONTAINER_IDENTITY) return ok(JSON.stringify({ id: box.id, image: box.labels[LABELS.revision] === undefined ? null
        : `sha256:${imageIdOf(NAMES.image(Number(box.labels[LABELS.revision])))}`, labels: box.labels }));
      if (format.includes("json .State")) return ok(JSON.stringify({ Running: box.running, Status: box.running ? "running" : "exited",
        ExitCode: 0, FinishedAt: box.running ? "0001-01-01T00:00:00Z" : "2026-11-20T00:00:00Z" }));
      if (format.includes("RestartPolicy")) return ok(box.policy);
      if (format.includes(".State.Status")) return ok(box.running ? "running" : "exited");
      return ok(String(box.running));
    }
    if (args[0] === "stop" && found) found[1].running = false;
    if (args[0] === "start" && found) {
      // A front's start publishes its port: refused while another running container holds it.
      if (found[1].front && [...boxes.values()].some(box => box.running && box !== found[1] && box.port === found[1].port)) {
        return { code: 1, stdout: "", stderr: `Bind for 127.0.0.1:${found[1].port} failed: port is already allocated` };
      }
      found[1].running = true;
      // A front started again serves what its state volume holds (tmpfs comes back empty).
      if (found[1].front) { target = found[1].state === undefined ? undefined : stateTargets.get(found[1].state); hooks.onFrontStart?.(); }
      else control.started(found[1].args, found[1].id, found[1].options);
    }
    if (args[0] === "update" && found && args.includes("--restart")) found[1].policy = args[args.indexOf("--restart") + 1]!;
    if (args[0] === "rm" && seedLeftovers.has(args.at(-1)!)) seedLeftovers.delete(args.at(-1)!);
    if (args[0] === "rm" && found) boxes.delete(found[0]);
    if (args[0] === "rename" && found) { boxes.delete(found[0]); boxes.set(args[2]!, found[1]); }
    return ok();
  };
  docker = loopbackGateFake(docker);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

/** As `omega deploy --local-docker` passes it (deploy-command.ts localDockerOptions): the committed generation, frontCutover: true. */
function launch(extra: Partial<LocalDockerDeployOptions> = {}) {
  const expectedAdmissionGeneration = readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0;
  return deployLocalDocker({ projectPath: root, name: NAME, port: USER_PORT, docker, healthTimeoutMs: 0, portReleaseMs: 300,
    managedRevision: { expectedAdmissionGeneration, frontCutover: true }, ...extra });
}
/** As `omega deploy rollback|scale --local-docker` pass it (deploy-local-management.ts frontManagedRevision). */
const frontManaged = () => ({ expectedAdmissionGeneration: record().managed!.receipt.committedAdmissionGeneration, frontCutover: true as const });
/** The events page `omega deploy events --local-docker --json` prints: [action, revision] oldest first. */
const page = () => localDockerEvents({ projectRoot: root, name: NAME })!;
const actions = () => page().events.map(event => [event.action, event.revision]);

describe("local deployment events across managed revisions behind a front", () => {
  it("two successful managed deploys record one revision_live each and no revision_failed", async () => {
    await launch();
    await launch();
    expect(record()).toMatchObject({ current: 2 });
    expect(record().revisions.map(item => [item.revision, item.status])).toEqual([[1, "replaced"], [2, "live"]]);
    expect(actions()).toEqual([["deployment.revision_live", 1], ["deployment.revision_live", 2]]);
  });

  it("a successful env set, env unset and scale after a managed deploy record revision_live each and no revision_failed", async () => {
    await launch({ env: { GREETING: "hello", MODE: "fast" } });
    await changeLocalDockerEnv({ projectPath: root, name: NAME, docker, healthTimeoutMs: 0, portReleaseMs: 300, set: { GREETING: "hi" } });
    await changeLocalDockerEnv({ projectPath: root, name: NAME, docker, healthTimeoutMs: 0, portReleaseMs: 300, unset: ["MODE"] });
    await scaleLocalDocker({ projectPath: root, name: NAME, memory: "512m", docker, healthTimeoutMs: 0, portReleaseMs: 300, managedRevision: frontManaged() });
    expect(record()).toMatchObject({ current: 4 });
    expect(record().revisions.find(item => item.revision === 4)).toMatchObject({ status: "live", resources: { memory: "512m" } });
    expect(actions()).toEqual([["deployment.revision_live", 1], ["deployment.revision_live", 2], ["deployment.revision_live", 3], ["deployment.revision_live", 4]]);
  });

  it("a rollback to revision 1 after deploys r1 and r2 is recorded as deployment.rolled_back with operation rollback, with no revision_failed", async () => {
    await launch();
    await launch();
    await rollbackLocalDocker({ projectPath: root, name: NAME, revision: 1, docker, healthTimeoutMs: 0, portReleaseMs: 300, managedRevision: frontManaged() });
    // The rollback is a new revision (3) serving revision 1's image.
    expect(record()).toMatchObject({ current: 3 });
    expect(record().revisions.find(item => item.revision === 3)).toMatchObject({ status: "live", change: "rollback", imageOf: 1 });
    // The rollback's own events (its revision, 3), as [action, operation, outcome, revision, previousRevision]: one rolled_back, no revision_failed.
    const events = page().events;
    expect(events.filter(event => event.revision === 3).map(event => [event.action, event.operation, event.outcome, event.revision, event.previousRevision]))
      .toEqual([["deployment.rolled_back", "rollback", "succeeded", 3, 2]]);
    expect(events.at(-1)).toMatchObject({ action: "deployment.rolled_back", operation: "rollback" });
  });

  it("control: a managed candidate that fails health records deployment.revision_failed for its revision", async () => {
    await launch();
    await launch();
    unhealthy.add(3);
    await expect(launch()).rejects.toThrow(/Revision 2 still serves/);
    expect(record()).toMatchObject({ current: 2 });
    expect(record().revisions.find(item => item.revision === 3)?.status).toBe("failed");
    const failed = page().events.filter(event => event.action === "deployment.revision_failed" && event.revision === 3);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ outcome: "failed", operation: "deploy", previousRevision: 2 });
    expect(page().events.at(-1)).toMatchObject({ action: "deployment.revision_failed", revision: 3 });
  });
});

// Record-level sequences on the real record writer (CAS, lock, rename) for the two paths a deploy reaches only on a refusal.
describe("local deployment events for a candidate placeholder", () => {
  const roots: string[] = [];
  afterEach(async () => { for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true }); });
  const entry = (n: number, status: "live" | "failed" | "replaced") => ({ revision: n, image: `img:${n}`, container: `c-${n}`, bundleSha256: "ab".repeat(32),
    contentSha256: "cd".repeat(32), createdAt: `2026-11-0${n}T00:00:00.000Z`, status });
  const recordOf = (revisions: ReturnType<typeof entry>[], current: number | null) => ({ schema: "omega-local-deployment/1", name: "placeholder", prefix: "omega-deploy",
    port: 18701, volume: "omega-deploy-placeholder-data", studio: true, current, revisions }) as LocalDeploymentRecord;
  const fresh = async () => { const dir = await mkdtemp(path.join(tmpdir(), "local-events-placeholder-")); roots.push(dir); return dir; };
  const list = (dir: string) => localDockerEvents({ projectRoot: dir, name: "placeholder" })!.events.map(event => [event.action, event.revision]);

  it("a placeholder whose reservation was refused is reported failed once, by the write that records the failure", async () => {
    const dir = await fresh();
    writeLocalRecord(dir, recordOf([entry(1, "live")], 1), 0);
    writeCandidatePlaceholder(dir, recordOf([entry(1, "live"), entry(2, "failed")], 1), 1, 2);
    expect(list(dir)).toEqual([["deployment.revision_live", 1]]);
    writeCandidateFailure(dir, recordOf([entry(1, "live"), entry(2, "failed")], 1), 2, 2);
    writeLocalRecord(dir, recordOf([entry(1, "live"), entry(2, "failed")], 1), 3);
    expect(list(dir)).toEqual([["deployment.revision_live", 1], ["deployment.revision_failed", 2]]);
  });

  it("a keep-data teardown that releases a held reservation records the teardown only, and the candidate stays failed", async () => {
    const dir = await fresh();
    writeLocalRecord(dir, recordOf([entry(1, "live")], 1), 0);
    writeCandidatePlaceholder(dir, recordOf([entry(1, "live"), entry(2, "failed")], 1), 1, 2);
    // The reservation as an interrupted cutover left it in the file.
    const file = path.join(recordDirectory(dir, "placeholder"), "deployment.json");
    const held = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...held, pendingCutover: { phase: "reserved" } }));
    retireManagedBoots(dir, "placeholder", 2);
    expect(list(dir)).toEqual([["deployment.revision_live", 1], ["deployment.torn_down", null]]);
    // keep-data-teardown-managed.test.ts pins the same: the teardown is one more audit event, and nothing else is added.
  });
});
