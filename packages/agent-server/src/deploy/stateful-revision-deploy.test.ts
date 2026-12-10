// Row 41 / slice 4, census C2-R1/R2/R4. Scripted Docker simulation, NOT live Docker proof.
// Real deploy orchestration and record files; only Docker/HTTP health are simulated.
// Separate from the real-loopback lifecycle/control file so its fetch is never replaced.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord } from "./local-record.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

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

// Adapted from local-docker-redeploy-port.test.ts, with immutable container IDs assigned at creation.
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
  temporary = await mkdtemp(path.join(SCRATCH, "stateful-deploy-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = scriptedDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockReset();
  vi.mocked(waitForHealth).mockImplementation(probe);
});
afterEach(async () => {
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
function holdReadiness(port: number) {
  const entered = deferred<void>();
  const release = deferred<void>();
  fake.control.hooks.ready = async (_id, candidatePort) => {
    if (candidatePort === port) { entered.resolve(); await release.promise; }
  };
  return { entered: entered.promise, release: () => release.resolve() };
}
function observe<T>(promise: Promise<T>) {
  // Observe rejection immediately, including when an assertion fails while readiness is held.
  return promise.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
}
async function reached<T>(entered: Promise<void>, completed: ReturnType<typeof observe<T>>) {
  await Promise.race([entered, completed.then((outcome) => {
    if (!outcome.ok) throw outcome.error;
    throw new Error("Deployment completed before entering the readiness barrier");
  })]);
}

describe("stateful revision cutover contract: durable deployment simulations", () => {
  // Managed behavior is explicitly opted into by the fixture; the default stays legacy.
  it("replacement keeps the old revision serving until candidate readiness is acknowledged", async () => {
    await deploy(18080);
    const gate = holdReadiness(18081);
    fake.calls.length = 0;
    const replacement = observe(deploy(18081));
    try {
      await reached(gate.entered, replacement);
      expect(readLocalRecord(root, NAME)?.current).toBe(1);
      expect.soft(fake.containers.get(NAMES.container(1))?.running).toBe(true);
      expect.soft(fake.calls.some((args) => args[0] === "stop" && args.at(-1) === NAMES.container(1))).toBe(false);
    } finally { gate.release(); await replacement; }
  });

  it("a second deploy waits and refuses while the first holds the lifecycle lock", async () => {
    await deploy(18080);
    const entered = deferred<void>(), release = deferred<void>();
    const gate = { entered: entered.promise, release: () => release.resolve() };
    // This existing fixture is unmanaged: hold HTTP readiness, not a managed control callback.
    vi.mocked(waitForHealth).mockImplementation(async (base, options = {}) => {
      if (base === "http://127.0.0.1:18081") { entered.resolve(); await release.promise; }
      return probe(base, options);
    });
    const slow = observe(deploy(18081));
    try {
      await reached(gate.entered, slow);
      expect(readLocalRecord(root, NAME)?.current).toBe(1);
      const before = fake.calls.length;
      vi.useFakeTimers();
      const waiting = observe(deploy(18082));
      await vi.advanceTimersByTimeAsync(5001);
      const outcome = await waiting;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toBeInstanceOf(Error);
        expect((outcome.error as Error).message).toMatch(/deployment lifecycle busy/i);
      }
      expect(fake.calls).toHaveLength(before);
      expect(readLocalRecord(root, NAME)?.current).toBe(1);
      vi.useRealTimers();
      gate.release();
      expect((await slow).ok).toBe(true);
      expect(readLocalRecord(root, NAME)?.current).toBe(2);
      expect(fake.containers.get(NAMES.container(2))?.running).toBe(true);
    } finally { vi.useRealTimers(); gate.release(); await slow; }
  });

  it("replacement cleanup removes only the captured old container identity, not a reused name", async () => {
    await deploy(18080);
    const old = fake.containers.get(NAMES.container(1))!;
    const oldId = old.id;
    const freshId = "f".repeat(64);
    expect(oldId).toMatch(/^[0-9a-f]{64}$/);
    expect(oldId).not.toBe(freshId);
    const gate = holdReadiness(18081);
    const replacement = observe(deploy(18081));
    try {
      await reached(gate.entered, replacement);
      // Reuse the mutable name while the asynchronous readiness boundary is held.
      fake.containers.set(NAMES.container(1), { ...old, id: freshId, running: true });
      gate.release();
      expect((await replacement).ok).toBe(true);
      const rmTargets = fake.calls.filter((args) => args[0] === "rm").flatMap((args) => args.slice(1));
      expect.soft(fake.containers.get(NAMES.container(1))?.id).toBe(freshId);
      expect.soft(fake.containers.get(NAMES.container(1))?.running).toBe(true);
      expect.soft(rmTargets).not.toContain(freshId);
      expect.soft(rmTargets).not.toContain(NAMES.container(1));
    } finally { gate.release(); await replacement; }
  });
});
