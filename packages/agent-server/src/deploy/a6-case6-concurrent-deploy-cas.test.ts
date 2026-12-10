// CASE 6: two concurrent deploys - the slower one loses its record compare-and-swap cleanly and
// leaves the winner's record untouched.
// Evidence class: Scripted Docker simulation (in-process fake Docker + control-exec fake), NOT live
// Docker proof. Real deployLocalDocker orchestration, real withLocalLifecycle lock files and real
// local-record generation CAS on disk; only Docker, the control channel and HTTP health are simulated.
// The "winner" in the mid-flight CAS test is an out-of-band record writer injected while the slower
// deploy is parked; in production the lifecycle lock (pid-owned, never age-evicted) normally
// serialises deploys, so that CAS is defence in depth behind the lock.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker } from "./local-docker.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";
import {
  commitPendingCutover, DEFAULT_RESOURCE_PREFIX, LABELS, localNames, localRecordGeneration, readLocalRecord, recordDirectory,
  reservePendingCutover, writeLocalRecord, type LocalDeploymentRecord
} from "./local-record.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
type Labels = Record<string, string>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function labelsFrom(args: readonly string[]): Labels {
  const labels: Labels = {};
  args.forEach((arg, index) => {
    if (arg !== "--label") return;
    const text = args[index + 1]!;
    const at = text.indexOf("=");
    labels[text.slice(0, at)] = text.slice(at + 1);
  });
  return labels;
}

// Copied from stateful-revision-deploy.test.ts (immutable container ids, control-exec fake).
function scriptedDocker() {
  const calls: string[][] = [];
  const control = controlExecFake();
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id: string }>();
  const volumes = new Map<string, { labels: Labels; createdAt: string }>();
  const images = new Map<string, string>();
  let identity = 0;
  const nextId = () => (++identity).toString(16).padStart(64, "0");
  const matches = (name: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6);
    return labels[filter.slice(6, at)] === filter.slice(at + 1);
  });
  const docker: DockerRunner = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "exec") return control.exec(args, options);
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    if (args[0] === "network" && args[1] === "ls") return OK;
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.at(-1) === DEFAULT_RUNTIME_IMAGE) return result(JSON.stringify([{ Id: `sha256:${"a".repeat(64)}`, Config: { Labels: {
        [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT
      }, Env: ["NODE_VERSION=22.23.3"] } }]));
      const image = [...images].find(([tag, id]) => tag === args.at(-1) || id === args.at(-1));
      if (!image) return { code: 1, stdout: "", stderr: "No such image" };
      return result(JSON.stringify({ id: image[1], labels: { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME }, tags: [image[0]] }));
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result([...images].map(([tag, id]) => format === "{{.Tag}}" ? tag.split(":")[1]! : format === "{{.ID}}" ? id : tag).join("\n"));
    }
    if (args[0] === "build") { images.set(args[args.indexOf("--tag") + 1]!, `sha256:${nextId()}`); return OK; }
    if (args[0] === "container" && args[1] === "ls") {
      return result([...containers].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if (args[0] === "volume" && args[1] === "ls") {
      return result([...volumes].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if ((args[0] === "container" || args[0] === "volume") && args[1] === "inspect") {
      const ref = args.at(-1)!;
      const item = args[0] === "container" ? containers.get(ref) ?? [...containers.values()].find((value) => value.id === ref) : volumes.get(ref);
      if (!item) return { code: 1, stdout: "", stderr: `No such ${args[0]}` };
      const format = args[args.indexOf("--format") + 1]!;
      if (format.includes(".Id") && "id" in item) return result(JSON.stringify({ id: item.id, labels: item.labels }));
      if (format.includes(".CreatedAt") && "createdAt" in item) return result(JSON.stringify({ createdAt: item.createdAt, labels: item.labels }));
      if (format.includes("Labels")) return result(JSON.stringify(item.labels));
      const running = "running" in item && item.running;
      if (format.includes(".State.Status")) return result(running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${running} 0` : String(running));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), createdAt: `created-${nextId()}` });
      return result(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return result(JSON.stringify(SBOM));
    if (args[0] === "run" && args.includes("--detach")) {
      const id = nextId();
      containers.set(args[args.indexOf("--name") + 1]!, {
        labels: labelsFrom(args), running: true, port: Number(args[args.indexOf("--publish") + 1]!.split(":")[1]), id
      });
      control.started(args, id, options);
      return result(id);
    }
    if (args[0] === "stop" || args[0] === "start") {
      const ref = args.at(-1)!;
      const item = containers.get(ref) ?? [...containers.values()].find((value) => value.id === ref);
      if (item) item.running = args[0] === "start";
      return OK;
    }
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) for (const [name, item] of containers) {
        if (name === ref || item.id === ref) containers.delete(name);
      }
      return OK;
    }
    if (args[0] === "image" && args[1] === "rm") {
      for (const ref of args.slice(2)) for (const [tag, id] of images) if (tag === ref || id === ref) images.delete(tag);
      return OK;
    }
    if (args[0] === "image" && args[1] === "prune") return OK;
    if (args[0] === "logs") return OK;
    throw new Error(`Unexpected scripted Docker operation: ${args[0]} ${args[1]}`);
  };
  return {
    docker: loopbackGateFake(docker), calls, containers, control,
    fetch(input: string) {
      const url = new URL(input);
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("Fixture only supports loopback");
      const live = [...containers.values()].find((item) => item.running && item.port === Number(url.port));
      if (!live || !control.active(live.id)) return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      return new Response(JSON.stringify(url.pathname === "/health"
        ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: Number(live.labels[LABELS.revision]) } }
        : { entries: [{ id: "greet", status: "ready", loadError: null }] }), { status: 200 });
    }
  };
}

let temporary: string;
let root: string;
let fake: ReturnType<typeof scriptedDocker>;
beforeEach(async () => {
  await mkdir(SCRATCH, { recursive: true });
  temporary = await mkdtemp(path.join(SCRATCH, "a6-case6-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = scriptedDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockReset();
  vi.mocked(waitForHealth).mockImplementation(probe);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});
const deploy = (port: number) => deployLocalDocker({ projectPath: root, docker: fake.docker, port,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });
const probe: typeof waitForHealth = async (base, options = {}) => {
  const response = fake.fetch(`${base}/health`);
  const body = await response.json();
  if (response.status !== 200 || body.deployment?.revision !== options.revision) throw new Error("Scripted candidate not ready");
  return body;
};
const recordFile = () => path.join(recordDirectory(root, NAME), "deployment.json");
const lifecycleLockFile = () => path.join(recordDirectory(realpathSync(root), NAME), "lifecycle-lock.json");
const recordBytes = () => readFileSync(recordFile());
function holdReadiness(port: number) {
  const entered = deferred<void>();
  const release = deferred<void>();
  fake.control.hooks.ready = async (_id, candidatePort) => {
    if (candidatePort === port) { entered.resolve(); await release.promise; }
  };
  return { entered: entered.promise, release: () => release.resolve() };
}
function observe<T>(promise: Promise<T>) {
  return promise.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
}
async function reached<T>(entered: Promise<void>, completed: ReturnType<typeof observe<T>>) {
  await Promise.race([entered, completed.then((outcome) => {
    if (!outcome.ok) throw outcome.error;
    throw new Error("Deployment completed before entering the readiness barrier");
  })]);
}

describe("case 6: concurrent deploys serialise and a stale writer loses the record CAS", () => {
  it("while the first managed deploy holds the lifecycle lock, a second refuses busy without touching the record or Docker", async () => {
    await deploy(18080);
    const gate = holdReadiness(18081);
    const slow = observe(deploy(18081));
    try {
      await reached(gate.entered, slow);
      const recordBefore = recordBytes();
      const lockBefore = readFileSync(lifecycleLockFile(), "utf8");
      expect(JSON.parse(lockBefore)).toMatchObject({ pid: process.pid, op: "deploy" });
      const callsBefore = fake.calls.length;
      vi.useFakeTimers();
      const second = observe(deploy(18082));
      await vi.advanceTimersByTimeAsync(5_001);
      const outcome = await second;
      vi.useRealTimers();
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect((outcome.error as Error).message).toMatch(/deployment lifecycle busy/i);
      // The refused deploy never reached Docker, left the record byte-identical, and did not steal or drop the lock.
      expect(fake.calls).toHaveLength(callsBefore);
      expect(recordBytes().equals(recordBefore)).toBe(true);
      expect(readFileSync(lifecycleLockFile(), "utf8")).toBe(lockBefore);
      expect(fake.containers.has(NAMES.container(3))).toBe(false);
      gate.release();
      const first = await slow;
      expect(first.ok).toBe(true);
      const after = readLocalRecord(root, NAME)!;
      expect(after.current).toBe(2);
      expect(localRecordGeneration(after)).toBeGreaterThan(localRecordGeneration(JSON.parse(recordBefore.toString("utf8"))));
      expect(after.revisions.some((item) => item.revision === 3)).toBe(false);
      expect(existsSync(lifecycleLockFile())).toBe(false);
    } finally { vi.useRealTimers(); gate.release(); await slow; }
  });

  it("a slower managed deploy whose captured generation is superseded mid-flight loses the CAS and leaves the winner record byte-identical", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    const gate = holdReadiness(18081);
    const slow = observe(deploy(18081));
    let winnerBytes: Buffer;
    try {
      await reached(gate.entered, slow);
      // The slower deploy has captured generation G and is parked before its first record write.
      const captured = readLocalRecord(root, NAME)!;
      const g = localRecordGeneration(captured);
      expect(captured).not.toHaveProperty("pendingCutover");
      // Winner commits generation G -> G+1 under the record lock (out-of-band writer; see header).
      writeLocalRecord(root, { ...captured, revisions: captured.revisions.map((item) => ({ ...item, createdAt: "2026-11-18T00:00:00.000Z" })) }, g);
      winnerBytes = recordBytes();
      expect(localRecordGeneration(readLocalRecord(root, NAME))).toBe(g + 1);
    } finally { gate.release(); }
    const outcome = await slow;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect((outcome.error as Error).message).toMatch(/stale deployment generation/i);
    // Loser cleaned only its own candidate and wrote nothing: the winner's bytes survive exactly.
    expect(recordBytes().equals(winnerBytes!)).toBe(true);
    const after = readLocalRecord(root, NAME)!;
    expect(after.current).toBe(1);
    expect(after).not.toHaveProperty("pendingCutover");
    expect(after.revisions.some((item) => item.revision === 2)).toBe(false);
    expect(fake.containers.get(NAMES.container(1))?.id).toBe(oldId);
    expect(fake.containers.get(NAMES.container(1))?.running).toBe(true);
    expect(fake.containers.has(NAMES.container(2))).toBe(false);
    // The loser removes its candidate by the immutable id docker run returned, never by the reusable name,
    // and never removes the winner's serving r1 container.
    const candidateId = [...fake.control.boots].find(([, boot]) => boot.runtime.revision === 2)?.[0];
    expect(candidateId).toMatch(/^[0-9a-f]{64}$/);
    expect(fake.calls.some((args) => args[0] === "rm" && args.includes(candidateId!))).toBe(true);
    expect(fake.calls.some((args) => args[0] === "rm" && args.includes(NAMES.container(2)))).toBe(false);
    expect(fake.calls.some((args) => args[0] === "rm" && (args.includes(oldId) || args.includes(NAMES.container(1))))).toBe(false);
    expect(fake.calls.some((args) => args[0] === "stop" && (args.at(-1) === oldId || args.at(-1) === NAMES.container(1)))).toBe(false);
    expect(fake.calls.some((args) => args[0] === "exec" && args[8] === "activate")).toBe(false);
    expect(existsSync(lifecycleLockFile())).toBe(false);
  });
});

describe("case 6 at the local-record level: generation compare-and-swap", () => {
  const RECORD_NAME = "a6-case6-record";
  const OLD = { deploymentId: RECORD_NAME, revision: 1, runtimeId: "old-runtime", incarnation: "old-boot" };
  const CANDIDATE = { deploymentId: RECORD_NAME, revision: 2, runtimeId: "new-runtime", incarnation: "new-boot" };
  const MANAGED = { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:19001",
    receipt: { phase: "active" as const, operationId: "bootstrap", runtime: OLD, committedAdmissionGeneration: 7 } };
  const REQUEST = { operationId: "case6-op", runtime: CANDIDATE, expectedAdmissionGeneration: 7 };
  const RECEIPT = { phase: "active" as const, operationId: REQUEST.operationId, runtime: CANDIDATE, committedAdmissionGeneration: 8 };
  const file = () => path.join(recordDirectory(temporary, RECORD_NAME), "deployment.json");
  const read = () => readLocalRecord(temporary, RECORD_NAME)!;
  const base = (): LocalDeploymentRecord => ({
    schema: "omega-local-deployment/1", name: RECORD_NAME, prefix: "fixture", port: 18080, volume: "fixture-data", studio: true, current: 1,
    revisions: [{ revision: 1, image: "fixture:r1", container: "fixture-r1", createdAt: "2026-01-01T00:00:00Z", status: "live", bundleSha256: "a", contentSha256: "b" }],
    managed: MANAGED
  });
  const candidateRecord = (from: LocalDeploymentRecord): LocalDeploymentRecord => ({ ...from, current: 2, port: 18081, revisions: [
    { ...from.revisions[0]!, status: "replaced" },
    { ...from.revisions[0]!, revision: 2, image: "fixture:r2", container: "fixture-r2", status: "live" }
  ] });

  it("two writers that captured the same generation: the winner advances it, the stale loser is refused and the winner bytes are untouched", () => {
    writeLocalRecord(temporary, base(), 0);
    const snapshotA = read(), snapshotB = read();
    const g = localRecordGeneration(snapshotA);
    expect(localRecordGeneration(snapshotB)).toBe(g);
    writeLocalRecord(temporary, { ...snapshotA, port: 18090 }, g);
    const winner = readFileSync(file());
    expect(read()).toMatchObject({ port: 18090, generation: g + 1 });
    expect(() => writeLocalRecord(temporary, { ...snapshotB, port: 18091 }, g)).toThrow(/stale deployment generation/i);
    // A managed record also refuses an unchecked (generation-less) overwrite from the loser.
    expect(() => writeLocalRecord(temporary, { ...snapshotB, port: 18092 })).toThrow(/generation/i);
    expect(readFileSync(file()).equals(winner)).toBe(true);
    expect(existsSync(`${file()}.tmp`)).toBe(false);
    expect(existsSync(path.join(recordDirectory(temporary, RECORD_NAME), "record-lock"))).toBe(false);
  });

  it("a stale reservation or commit of a managed cutover loses the CAS and leaves the winner record byte-identical", () => {
    writeLocalRecord(temporary, base(), 0);
    const g = localRecordGeneration(read());
    // Winner reserves and commits its cutover first.
    reservePendingCutover(temporary, RECORD_NAME, g, REQUEST, "b".repeat(64), "http://127.0.0.1:19002", 18081);
    const reservedGeneration = g + 1;
    // A loser holding the pre-reservation generation cannot reserve over the winner's pending cutover.
    const reservedBytes = readFileSync(file());
    expect(() => reservePendingCutover(temporary, RECORD_NAME, g, { ...REQUEST, operationId: "loser" }, "c".repeat(64), "http://127.0.0.1:19003", 18082))
      .toThrow(/stale deployment generation/i);
    expect(readFileSync(file()).equals(reservedBytes)).toBe(true);
    commitPendingCutover(temporary, candidateRecord(read()), reservedGeneration, RECEIPT);
    const winner = readFileSync(file());
    expect(read()).toMatchObject({ current: 2, generation: reservedGeneration + 1, managed: { containerId: "b".repeat(64), receipt: RECEIPT } });
    // The loser's late commit with its stale generation is refused; nothing on disk moves.
    expect(() => commitPendingCutover(temporary, candidateRecord(read()), reservedGeneration, RECEIPT)).toThrow(/stale deployment generation/i);
    expect(() => reservePendingCutover(temporary, RECORD_NAME, reservedGeneration, { ...REQUEST, operationId: "loser" }, "c".repeat(64), "http://127.0.0.1:19003", 18082))
      .toThrow(/stale deployment generation/i);
    expect(() => writeLocalRecord(temporary, base(), reservedGeneration)).toThrow(/stale deployment generation/i);
    expect(readFileSync(file()).equals(winner)).toBe(true);
  });
});
