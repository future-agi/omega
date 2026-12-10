// CASE 3 (a6): a managed candidate that never becomes healthy is removed by its `docker run` id (the immutable
// container id, never the reusable name) and the old revision keeps serving: record authority unchanged, old container
// neither stopped nor removed.
// Evidence class: Scripted Docker simulation, NOT live Docker proof. Real deployLocalDocker orchestration and real
// record files; Docker, the in-container control endpoint (testing/control-exec-fake.ts) and HTTP health are simulated.
// Managed-design note: on the parallel (port-changing) managed path the candidate's pre-activation readiness gate is the
// control "ready" exec (local-docker.ts:425 waitForControl), and waitForHealth for the candidate runs only AFTER
// activation (local-docker.ts:461). A candidate that never becomes healthy is therefore modelled as: control "ready"
// never answers AND waitForHealth rejects for the candidate's URL. A post-activation health failure is deliberately NOT
// removed (local-docker.ts:471 retains captured containers for reconciliation); the second test pins that boundary.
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

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
type Labels = Record<string, string>;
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
    docker, calls, containers, control,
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
const OLD_PORT = 18180, CANDIDATE_PORT = 18181;
const CANDIDATE_BASE = `http://127.0.0.1:${CANDIDATE_PORT}`;
const probe: typeof waitForHealth = async (base, options = {}) => {
  const response = fake.fetch(`${base}/health`);
  const body = await response.json();
  if (response.status !== 200 || body.deployment?.revision !== options.revision) throw new Error("Scripted revision not ready");
  return body;
};
beforeEach(async () => {
  await mkdir(SCRATCH, { recursive: true });
  temporary = await mkdtemp(path.join(SCRATCH, "a6-case3-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = scriptedDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockReset();
  // The candidate's URL never reports healthy; every other URL is probed against the simulated containers.
  vi.mocked(waitForHealth).mockImplementation(async (base, options) => {
    if (base === CANDIDATE_BASE) throw new Error("Scripted candidate never became healthy");
    return probe(base, options);
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});
const deploy = (port: number, healthTimeoutMs = 2_000) => deployLocalDocker({ projectPath: root, docker: fake.docker, port, healthTimeoutMs,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });
const isExec = (args: readonly string[], action: string) => args[0] === "exec" && args[8] === action;

describe("case 3: an unhealthy managed candidate is removed by run id; the old revision keeps serving", () => {
  it("never-ready candidate: rm targets the docker-run id, old container untouched, record authority unchanged", async () => {
    await deploy(OLD_PORT);
    const before = readLocalRecord(root, NAME)!;
    const old = fake.containers.get(NAMES.container(1))!;
    const oldId = old.id;
    expect(before.current).toBe(1);
    expect(before.managed?.containerId).toBe(oldId);
    expect(fake.control.active(oldId)).toBe(true);

    // The candidate boots but its control endpoint never reports "prepared" (never becomes healthy).
    let readyProbes = 0;
    fake.control.hooks.ready = async (_id, port) => {
      if (port === CANDIDATE_PORT) { readyProbes += 1; throw new Error("Scripted candidate control endpoint not ready"); }
    };
    fake.calls.length = 0;
    const outcome = await deployLocalDocker({ projectPath: root, docker: fake.docker, port: CANDIDATE_PORT, healthTimeoutMs: 250,
      managedRevision: { expectedAdmissionGeneration: before.managed!.receipt.committedAdmissionGeneration } })
      .then(() => undefined, (error: unknown) => error as Error);
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome!.message).toMatch(/Revision 2 of serve-fixture did not become healthy/);
    expect(outcome!.message).toMatch(/Revision 1 is serving again/);
    expect(readyProbes).toBeGreaterThan(0);

    const run = fake.calls.find((args) => args[0] === "run" && args.includes("--detach"))!;
    expect(run[run.indexOf("--name") + 1]).toBe(NAMES.container(2));
    expect(run[run.indexOf("--revision-mode") + 1]).toBe("candidate");
    // Activation authority never moved to the candidate.
    expect(fake.calls.some((args) => isExec(args, "activate") || isExec(args, "compensate"))).toBe(false);

    // Removed by the immutable run id, never by the reusable name; the old revision is neither stopped nor removed.
    const rmTargets = fake.calls.filter((args) => args[0] === "rm").map((args) => args.at(-1));
    const candidateRunId = [...fake.control.boots].find(([, boot]) => boot.port === CANDIDATE_PORT)![0];
    expect(candidateRunId).toMatch(/^[0-9a-f]{64}$/);
    expect(rmTargets).toEqual([candidateRunId]);
    expect(rmTargets).not.toContain(NAMES.container(2));
    const touchesOld = (args: readonly string[]) => (args[0] === "stop" || args[0] === "rm" || args[0] === "start") &&
      args.slice(1).some((ref) => ref === oldId || ref === NAMES.container(1));
    expect(fake.calls.filter(touchesOld)).toEqual([]);
    expect(fake.containers.has(NAMES.container(2))).toBe(false);
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ id: oldId, running: true, port: OLD_PORT });
    expect(fake.control.active(oldId)).toBe(true);

    // Record authority unchanged: same current, port, managed receipt, no reservation; only a failed r2 entry is added.
    const after = readLocalRecord(root, NAME)!;
    expect(after.current).toBe(1);
    expect(after.port).toBe(OLD_PORT);
    expect(after.managed).toEqual(before.managed);
    expect(after.pendingCutover).toBeUndefined();
    expect(after.revisions.filter((item) => item.revision !== 2)).toEqual(before.revisions);
    expect(after.revisions.find((item) => item.revision === 2)?.status).toBe("failed");

    // The stable URL still answers from the old revision.
    const health = await (await fetch(`http://127.0.0.1:${OLD_PORT}/health`)).json();
    expect(health.deployment).toEqual({ name: NAME, revision: 1 });
    expect(vi.mocked(waitForHealth).mock.calls.some(([base]) => base === CANDIDATE_BASE)).toBe(false);
  });

  it("boundary: once activated, an unhealthy candidate is retained for reconciliation, not removed", async () => {
    await deploy(OLD_PORT);
    const before = readLocalRecord(root, NAME)!;
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    fake.calls.length = 0;
    await expect(deploy(CANDIDATE_PORT, 250)).rejects.toThrow(/needs reconciliation; captured containers were retained/);
    expect(vi.mocked(waitForHealth).mock.calls.some(([base]) => base === CANDIDATE_BASE)).toBe(true);
    expect(fake.calls.filter((args) => args[0] === "rm")).toEqual([]);
    const after = readLocalRecord(root, NAME)!;
    expect(after.current).toBe(1);
    expect(after.managed).toEqual(before.managed);
    expect(after.pendingCutover?.candidateContainerId).toBe(fake.containers.get(NAMES.container(2))?.id);
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ id: oldId, running: true });
  });
});
