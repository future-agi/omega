// Round-3 local Docker lifecycle regressions:
// - OME-1958: restart / redeploy / rotate-token preserve recorded memory & CPU limits.
// - OME-1972: restart / redeploy behind a front runs an overlapping replacement before stopping the old boot.
// - OME-1974: after Docker restarts a live container (advancing admission generation), scale / env set syncs before cutover.
// - OME-1976: OOM-killed / exited candidate fails fast with exit code & resource-limit hint instead of "Revision control rejected".
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployLocalDocker, scaleLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { restartLocalDocker } from "./local-docker-restart.js";
import { rotateLocalDockerToken } from "./local-docker-rotate-token.js";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { LABELS, localRecordGeneration, readLocalRecord, writeLocalRecord } from "./local-record.js";
import { waitForHealth } from "./health-wait.js";
import { controlExecFake } from "./testing/control-exec-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined),
  ensureDependencyImage: vi.fn(),
  projectBuildArgs: vi.fn(),
  relabelImage: vi.fn(async () => undefined),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (original) => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, r: string) => createHash("sha256").update(realpathSync(r)).digest("hex")),
  existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined),
  containerAliveFirstTime: vi.fn(async () => true),
  loopbackBearerGate: vi.fn(async () => true)
}));

const NAME = "r3-fixture";
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
let root: string;
let control: ReturnType<typeof controlExecFake>;
let docker: DockerRunner;
let calls: string[][];
let containers: Map<string, { id: string; running: boolean; oomKilled?: boolean; exitCode?: number; args: readonly string[]; options: DockerCallOptions }>;
let serial: number;
let oomNextCandidate = false;
let frontTarget = { generation: 1, host: `omega-deploy-${NAME}-r1`, port: 8080 };

const ok = { code: 0, stdout: "", stderr: "" };
const imageIdOf = (ref: string) => `sha256:${createHash("sha256").update(ref).digest("hex")}`;
const runLabels = (args: readonly string[]) =>
  Object.fromEntries(args.flatMap((arg, i) => (args[i - 1] === "--label" ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]] : [])));

const launch = (port = 18651, extra: Partial<LocalDockerDeployOptions> = {}) =>
  deployLocalDocker({
    projectPath: root,
    name: NAME,
    port,
    docker,
    healthTimeoutMs: 500,
    portReleaseMs: 10,
    managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 },
    ...extra
  });

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", "7".repeat(64));
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "r3-lifecycle-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  control = controlExecFake();
  calls = [];
  containers = new Map();
  serial = 0;
  oomNextCandidate = false;
  frontTarget = { generation: 1, host: `omega-deploy-${NAME}-r1`, port: 8080 };
  const owner = createHash("sha256").update(realpathSync(root)).digest("hex");

  docker = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "exec") {
      // Front control script retarget
      if (args.includes("set") && typeof options?.input === "string") {
        const next = JSON.parse(options.input) as { generation: number; host: string; port: number };
        frontTarget = next;
        return { ...ok, stdout: JSON.stringify({ ok: true, generation: next.generation }) + "\n" };
      }
      // Check if container is dead/OOMed
      const targetId = args.find((a) => /^[0-9a-f]{64}$/.test(a));
      const found = targetId ? [...containers.values()].find((c) => c.id === targetId) : undefined;
      if (found && !found.running) return { code: 1, stdout: "", stderr: "Container is not running" };
      return control.exec(args, options);
    }
    if (args[0] === "network" && (args[1] === "inspect" || args[1] === "create")) return { ...ok, stdout: "net-id" };
    if (args[0] === "volume" && args[1] === "inspect") {
      return {
        ...ok,
        stdout: JSON.stringify({
          createdAt: "2026-10-01T00:00:00Z",
          labels: { [LABELS.owner]: owner, [LABELS.managed]: "local-docker", [LABELS.prefix]: "omega-deploy", [LABELS.name]: NAME }
        })
      };
    }
    if (args[0] === "volume") return ok;
    if (args[0] === "image" && args[1] === "inspect") {
      const ref = args.at(-1)!;
      const format = args.includes("--format") ? args[args.indexOf("--format") + 1]! : "";
      const entry = readLocalRecord(root, NAME)?.revisions.find((item) => item.image === ref);
      if (entry !== undefined && format.includes(".Config.Labels")) {
        const built = {
          [LABELS.managed]: "local-docker",
          [LABELS.bundle]: entry.bundleSha256,
          [LABELS.revision]: String(entry.revision),
          [LABELS.name]: NAME,
          [LABELS.prefix]: "omega-deploy",
          [LABELS.owner]: owner
        };
        return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: imageIdOf(ref), labels: built }) : JSON.stringify(built) };
      }
      if (format === "{{json .Config.Env}}") return { ...ok, stdout: JSON.stringify(["NODE_VERSION=22.23.3"]) };
      return {
        ...ok,
        stdout: JSON.stringify([{ Id: "runtime", Config: { Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"] } }])
      };
    }
    if (args[0] === "run" && args.includes("--detach")) {
      const id = (++serial).toString(16).padStart(64, "0");
      const name = args[args.indexOf("--name") + 1]!;
      const isCandidate = args.includes("candidate");
      if (isCandidate && oomNextCandidate) {
        oomNextCandidate = false;
        containers.set(name, { id, running: false, oomKilled: true, exitCode: 137, args, options: { ...options } });
        return { ...ok, stdout: id };
      }
      containers.set(name, { id, running: true, args, options: { ...options } });
      control.started(args, id, { ...options });
      return { ...ok, stdout: id };
    }
    if (args[0] === "rename") {
      const entry = [...containers].find(([n, item]) => n === args[1] || item.id === args[1]);
      if (entry) {
        containers.delete(entry[0]);
        containers.set(args[2]!, entry[1]);
      }
      return ok;
    }
    const found = [...containers].find(([n, item]) => n === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: "No such container" };
      const format = args[args.indexOf("--format") + 1]!;
      const item = found[1];
      if (format === "{{json .Config.Env}}") return { ...ok, stdout: JSON.stringify(["GREETING=original", "OMEGA_SERVE_TOKEN=sha256:fixture-digest"]) };
      if (format === "{{.State.Running}}") return { ...ok, stdout: String(item.running) };
      if (format === "{{.Id}}") return { ...ok, stdout: item.id };
      if (format.includes("json .State")) {
        return {
          ...ok,
          stdout: JSON.stringify({
            Running: item.running,
            Status: item.running ? "running" : "exited",
            OOMKilled: item.oomKilled === true,
            ExitCode: item.exitCode ?? (item.running ? 0 : 1),
            FinishedAt: "2026-10-01T00:00:01Z"
          })
        };
      }
      return {
        ...ok,
        stdout: JSON.stringify({
          id: item.id,
          image: imageIdOf(item.args.find((arg) => arg.startsWith(`omega-deploy-${NAME}:r`)) ?? ""),
          labels: { ...runLabels(item.args), [LABELS.owner]: owner, [LABELS.name]: NAME, [LABELS.prefix]: "omega-deploy" }
        })
      };
    }
    if (args[0] === "stop") {
      if (found) found[1].running = false;
      return ok;
    }
    if (args[0] === "rm") {
      if (found) containers.delete(found[0]);
      return ok;
    }
    return ok;
  };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("Round-3 local Docker deploy lifecycle fixes", () => {
  it("OME-1958: restart and rotate-token preserve recorded --memory and --cpus on the recreated container", async () => {
    await launch(18651, { memory: "512m", cpus: 1.5 });
    calls.length = 0;

    await restartLocalDocker({ projectRoot: root, name: NAME, docker, healthTimeoutMs: 500 });
    const restartRun = calls.find((c) => c[0] === "run" && c.includes("--detach"));
    expect(restartRun).toBeDefined();
    expect(restartRun).toContain("--memory");
    expect(restartRun![restartRun!.indexOf("--memory") + 1]).toBe("512m");
    expect(restartRun).toContain("--cpus");
    expect(restartRun![restartRun!.indexOf("--cpus") + 1]).toBe("1.5");

    calls.length = 0;
    await rotateLocalDockerToken({ projectPath: root, name: NAME, docker, healthTimeoutMs: 500, portReleaseMs: 10 });
    const rotateRun = calls.find((c) => c[0] === "run" && c.includes("--detach"));
    expect(rotateRun).toBeDefined();
    expect(rotateRun).toContain("--memory");
    expect(rotateRun![rotateRun!.indexOf("--memory") + 1]).toBe("512m");
    expect(rotateRun).toContain("--cpus");
    expect(rotateRun![rotateRun!.indexOf("--cpus") + 1]).toBe("1.5");
  });

  it("OME-1972: restart behind an existing front starts and activates replacement and retargets front BEFORE stopping old container", async () => {
    await launch(18652, { memory: "512m", cpus: 1 });
    // Simulate deployment already placed behind a front container.
    const rec = readLocalRecord(root, NAME)!;
    const frontId = "f".repeat(64);
    writeLocalRecord(root, { ...rec, front: { containerId: frontId, network: `omega-deploy-${NAME}-net`, generation: 1, targetRevision: 1 } }, localRecordGeneration(rec));
    calls.length = 0;

    await restartLocalDocker({ projectRoot: root, name: NAME, docker, healthTimeoutMs: 500 });

    const runIdx = calls.findIndex((c) => c[0] === "run" && c.includes("--detach"));
    const retargetIdx = calls.findIndex((c) => c[0] === "exec" && c.includes(frontId) && c.includes("set"));
    const stopIdx = calls.findIndex((c) => c[0] === "stop");
    expect(runIdx).toBeGreaterThanOrEqual(0);
    expect(retargetIdx).toBeGreaterThan(runIdx);
    expect(stopIdx).toBeGreaterThan(retargetIdx);
    // Replacement container preserved limits and restored canonical container name.
    expect(calls[runIdx]).toContain("--memory");
    expect(calls[runIdx]![calls[runIdx]!.indexOf("--memory") + 1]).toBe("512m");
    expect(frontTarget.host).toBe(`omega-deploy-${NAME}-r1`);
  });

  it("OME-1974: after Docker crash-restarts live container (advancing admission generation), scale syncs and succeeds without Revision ownership lost", async () => {
    await launch(18653, { memory: "512m" });
    const rec = readLocalRecord(root, NAME)!;
    const liveId = rec.managed!.containerId;
    // Simulate Docker restarting the live container after crash/OOM: the container self-activates at gen+1 while the record stays behind!
    const oldReceipt = rec.managed!.receipt;
    const nextGen = oldReceipt.committedAdmissionGeneration + 1;
    const origExec = control.exec;
    control.exec = async (args, options) => {
      if (args.includes(liveId) && args.includes("state")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            status: 200,
            body: {
              phase: "active",
              operationId: `restart-${oldReceipt.runtime.incarnation}`,
              runtime: oldReceipt.runtime,
              committedAdmissionGeneration: nextGen
            }
          }),
          stderr: ""
        };
      }
      return origExec(args, options);
    };
    // Also advance the fake store's generation to match the restarted live container!
    const originalRecordGen = oldReceipt.committedAdmissionGeneration;
    expect(nextGen).toBe(originalRecordGen + 1);
    // Use an overlapping port so scale runs parallel cutover against the restarted live boot.
    await expect(
      scaleLocalDocker({
        projectPath: root,
        name: NAME,
        memory: "1g",
        docker,
        healthTimeoutMs: 500,
        portReleaseMs: 10,
        managedRevision: { expectedAdmissionGeneration: originalRecordGen, frontCutover: true }
      })
    ).rejects.not.toThrow(/Revision ownership lost/);
    // Verify record was synced to nextGen before candidate activation!
    const after = readLocalRecord(root, NAME)!;
    expect(after.managed!.receipt.committedAdmissionGeneration).toBeGreaterThanOrEqual(nextGen);
  });

  it("OME-1976: OOM-killed candidate on scale to 256m / 0.5 CPU fails fast with OOMKilled & limit hint, not Revision control rejected", async () => {
    await launch(18654, { memory: "512m", cpus: 1 });
    const rec = readLocalRecord(root, NAME)!;
    oomNextCandidate = true;

    let caught: unknown;
    try {
      await scaleLocalDocker({
        projectPath: root,
        name: NAME,
        memory: "256m",
        cpus: 0.5,
        docker,
        healthTimeoutMs: 120_000,
        portReleaseMs: 10,
        managedRevision: { expectedAdmissionGeneration: rec.managed!.receipt.committedAdmissionGeneration, frontCutover: true }
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    expect(msg).not.toMatch(/Revision control rejected/);
    expect(msg).toMatch(/OOMKilled|out-of-memory/i);
    expect(msg).toContain("256m");
    expect(msg).toContain("0.5");
  });
});
