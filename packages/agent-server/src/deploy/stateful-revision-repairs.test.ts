// Row 41 / S4e: scripted Docker races and real record-writer subprocess crashes. Cloud only.
// Docker/HTTP are simulated; the subprocess exercises the actual synchronous record writer.
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";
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

// Copied from stateful-revision-deploy.test.ts, with Docker's name-conflict refusal added.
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
      const name = args[args.indexOf("--name") + 1]!;
      if (containers.has(name)) return { code: 125, stdout: "", stderr: "Conflict: container name already in use" };
      const id = nextId();
      containers.set(name, {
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
    docker: loopbackGateFake(docker), calls, containers, images, control,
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
  temporary = await mkdtemp(path.join(SCRATCH, "stateful-repairs-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = scriptedDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockReset();
  vi.mocked(waitForHealth).mockImplementation(async (base) => (await fake.fetch(`${base}/health`)).json());
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});
const deploy = (port: number, docker = fake.docker) => deployLocalDocker({ projectPath: root, docker, port,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });

describe("stateful revision repairs", () => {
  it("a candidate name conflict preserves the competing container, image and committed record", async () => {
    await deploy(18080);
    fake.calls.length = 0;
    let winner: LocalDeploymentRecord | undefined;
    let winnerId: string | undefined;
    const competingDocker: DockerRunner = async (args, options) => {
      if (args[0] === "run" && args.includes("--detach")) {
        winnerId = (await fake.docker(args, options)).stdout;
        const record = readLocalRecord(root, NAME)!;
        writeLocalRecord(root, { ...record, port: 18081, current: 2, revisions: [
          { ...record.revisions[0]!, status: "replaced" },
          { ...record.revisions[0]!, revision: 2, container: NAMES.container(2), image: NAMES.image(2) }
        ] }, record.generation);
        winner = readLocalRecord(root, NAME);
      }
      return fake.docker(args, options);
    };
    await expect(deploy(18081, competingDocker)).rejects.toThrow(/stale|generation|superseded/i);
    expect(winnerId).toMatch(/^[0-9a-f]{64}$/);
    expect.soft(fake.containers.get(NAMES.container(2))?.id).toBe(winnerId);
    expect.soft(fake.containers.get(NAMES.container(2))?.running).toBe(true);
    expect.soft(fake.images.has(NAMES.image(2))).toBe(true);
    expect.soft(readLocalRecord(root, NAME)).toEqual(winner);
    expect.soft(fake.calls.filter((args) => args[0] === "rm")).toEqual([]);
    expect.soft(fake.calls.filter((args) => args[0] === "image" && ["rm", "prune"].includes(args[1]!))).toEqual([]);
  });

  it("post-ack health failure retains captured authority after the candidate name and image tag are reused", async () => {
    await deploy(18080);
    fake.calls.length = 0;
    let createdId: string | undefined;
    const freshId = "f".repeat(64);
    vi.mocked(waitForHealth).mockImplementation(async (base) => {
      if (Number(new URL(base).port) === 18081) {
        const created = fake.containers.get(NAMES.container(2))!;
        createdId = created.id;
        fake.containers.set(NAMES.container(2), { ...created, id: freshId });
        fake.images.set(NAMES.image(2), `sha256:${freshId}`);
        throw new Error("Scripted candidate not ready");
      }
      return (await fake.fetch(`${base}/health`)).json();
    });
    const failure = await deploy(18081).then(() => undefined, (error: unknown) => error as Error);
    expect(failure?.message).toContain("Managed cutover needs reconciliation; captured containers were retained.");
    expect(createdId).toMatch(/^[0-9a-f]{64}$/);
    // CUTOVER-KEPT-NAMES the error names the deployment, both revisions and the kept containers, and one command that settles it.
    expect(failure?.message).toContain(`${NAME}: revision 2 (container ${createdId}) did not take over from revision 1 (container `);
    expect(failure?.message).toMatch(/, and both were kept\. Settle it with: omega deploy --local-docker --name \S+ \(run it in this project; it reconciles the cutover first, then deploys\)\.$/u);
    expect.soft(fake.containers.get(NAMES.container(2))?.id).toBe(freshId);
    expect.soft(fake.images.get(NAMES.image(2))).toBe(`sha256:${freshId}`);
    expect.soft(fake.calls.filter((args) => args[0] === "rm")).toEqual([]);
    expect.soft(fake.calls.filter((args) => args[0] === "logs")).toEqual([]);
    expect.soft(readLocalRecord(root, NAME)).toMatchObject({ current: 1, port: 18080,
      managed: { containerId: fake.containers.get(NAMES.container(1))!.id, receipt: { committedAdmissionGeneration: 1 } },
      pendingCutover: { candidateContainerId: createdId, expectedAdmissionGeneration: 1 } });
    expect.soft(fake.control.active(createdId!)).toBe(true);
    expect.soft(fake.containers.get(NAMES.container(1))?.running).toBe(true);
  });

  it.each(["before", "after"] as const)("recovers a writer that exits %s record rename but blocks its live lock", async (phase) => {
    const record: LocalDeploymentRecord = {
      schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18080,
      volume: NAMES.volume, studio: true, current: null, revisions: []
    };
    // Pause the real writer at the record rename, with its lock acquired. Kill only this child.
    const script = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const [source, root, serialized, phase] = process.argv.slice(1);
      const rename = fs.renameSync;
      const hold = () => {
        process.send({ held: true });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      };
      fs.renameSync = (from, to) => {
        if (String(to).endsWith("/deployment.json") && phase === "before") hold();
        rename(from, to);
        if (String(to).endsWith("/deployment.json") && phase === "after") hold();
      };
      syncBuiltinESMExports();
      const { writeLocalRecord } = await import(source);
      writeLocalRecord(root, JSON.parse(serialized), 0);
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script,
      new URL("./local-record.ts", import.meta.url).href, root, JSON.stringify(record), phase],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
    const exited = new Promise<void>((resolve, reject) => {
      child.once("exit", () => resolve());
      child.once("error", reject);
    });
    const held = new Promise<void>((resolve) => { child.once("message", () => resolve()); });
    const generation = phase === "before" ? 0 : 1;
    try {
      await Promise.race([held, exited.then(() => { throw new Error(`Writer exited before holding lock: ${stderr}`); })]);
      expect(() => writeLocalRecord(root, record, generation)).toThrow(/locked/i);
      expect(readLocalRecord(root, NAME)?.generation ?? 0).toBe(generation);
      child.kill("SIGKILL");
      await exited;
      expect(() => writeLocalRecord(root, record, generation)).not.toThrow();
      expect(readLocalRecord(root, NAME)?.generation).toBe(generation + 1);
      expect(() => writeLocalRecord(root, record, generation)).toThrow(/stale|generation/i);
      expect(readLocalRecord(root, NAME)?.generation).toBe(generation + 1);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  });
});

describe("default managed deploy cutover keeps old serving", () => {
  it("a different-port managed redeploy keeps old serving until acknowledged activation commits", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    fake.calls.length = 0;
    let ready!: () => void, activate!: () => void, releaseReady!: () => void, releaseActivate!: () => void;
    const atReady = new Promise<void>(resolve => { ready = resolve; });
    const atActivate = new Promise<void>(resolve => { activate = resolve; });
    const readyHeld = new Promise<void>(resolve => { releaseReady = resolve; });
    const activateHeld = new Promise<void>(resolve => { releaseActivate = resolve; });
    fake.control.hooks.ready = async () => { ready(); await readyHeld; };
    fake.control.hooks.activate = async () => { activate(); await activateHeld; };
    const replacement = deploy(18081);
    const premature = replacement.then(() => { throw new Error("Deploy completed before control barrier"); });
    try {
      await Promise.race([atReady, premature]);
      expect(readLocalRecord(root, NAME)?.current).toBe(1);
      expect(fake.containers.get(NAMES.container(1))?.running).toBe(true);
      expect(fake.calls.filter(args => args[0] === "stop")).toEqual([]);
      releaseReady();
      await Promise.race([atActivate, premature]);
      expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, pendingCutover: { expectedAdmissionGeneration: 1 } });
      expect(fake.containers.get(NAMES.container(1))?.running).toBe(true);
      expect(fake.calls.filter(args => args[0] === "stop")).toEqual([]);
      releaseActivate();
      await replacement;
      expect(readLocalRecord(root, NAME)?.current).toBe(2);
      const ack = fake.calls.findIndex(args => args[0] === "exec" && args.at(-2) === "activate");
      const stop = fake.calls.findIndex(args => args[0] === "stop" && args.at(-1) === oldId);
      expect(stop).toBeGreaterThan(ack);
    } finally { releaseReady(); releaseActivate(); await replacement.catch(() => undefined); }
  });
});

describe("final-byte repairs: own-property gate and authoritative candidate id", () => {
  it("an inherited parallelCutover or throwing getter cannot change the safe managed default", async () => {
    await deploy(18080);
    for (const prototype of [{ parallelCutover: true }, Object.defineProperty({}, "parallelCutover", { get() { throw new Error("retired getter read"); } })]) {
      const previous = readLocalRecord(root, NAME)!;
      fake.calls.length = 0;
      fake.control.hooks.activate = async () => {
        expect(readLocalRecord(root, NAME)?.current).toBe(previous.current);
        expect(fake.containers.get(NAMES.container(previous.current!))?.running).toBe(true);
        expect(fake.calls.filter(args => args[0] === "stop")).toEqual([]);
      };
      const inherited = Object.assign(Object.create(prototype) as object, { projectPath: root, docker: fake.docker, port: previous.port + 1,
        managedRevision: { expectedAdmissionGeneration: previous.managed!.receipt.committedAdmissionGeneration } });
      await deployLocalDocker(inherited as Parameters<typeof deployLocalDocker>[0]);
      const ack = fake.calls.findIndex(args => args[0] === "exec" && args.at(-2) === "activate");
      const stop = fake.calls.findIndex(args => args[0] === "stop" && args.at(-1) === previous.managed!.containerId);
      expect(ack).toBeGreaterThanOrEqual(0);
      expect(stop).toBeGreaterThan(ack);
    }
  });

  it("post-ack health failure retains exactly the id docker run returned when the name cannot be inspected", async () => {
    await deploy(18080);
    fake.calls.length = 0;
    let createdId: string | undefined;
    const blind: DockerRunner = (args, options) =>
      args[0] === "container" && args[1] === "inspect" && args.at(-1) === NAMES.container(2)
        ? Promise.resolve({ code: 1, stdout: "", stderr: "inspection unavailable" })
        : fake.docker(args, options);
    vi.mocked(waitForHealth).mockImplementation(async (base) => {
      if (Number(new URL(base).port) === 18081) {
        createdId = fake.containers.get(NAMES.container(2))?.id;
        throw new Error("Scripted candidate not ready");
      }
      return (await fake.fetch(`${base}/health`)).json();
    });
    await expect(deploy(18081, blind)).rejects.toThrow("Managed cutover needs reconciliation; captured containers were retained.");
    expect(createdId).toMatch(/^[0-9a-f]{64}$/);
    expect(fake.calls.filter((args) => args[0] === "rm")).toEqual([]);
    expect(fake.containers.get(NAMES.container(2))).toMatchObject({ id: createdId, running: true });
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, port: 18080,
      managed: { containerId: fake.containers.get(NAMES.container(1))!.id, receipt: { committedAdmissionGeneration: 1 } },
      pendingCutover: { candidateContainerId: createdId, expectedAdmissionGeneration: 1 } });
    expect(fake.containers.get(NAMES.container(1))?.running).toBe(true);
  });
});
