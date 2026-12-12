// Local Docker deploy lifecycle regressions:
// - restart / redeploy / rotate-token preserve recorded memory & CPU limits.
// - restart behind a front uses durable stop-and-restore with pendingBootstrap and preserves limits/network/container name.
// - redeploy behind a front verifies all entries before retargeting the front proxy.
// - after Docker restarts a live container (advancing admission generation), scale syncs and succeeds cleanly.
// - OOM-killed / exited candidate fails fast with exit code & resource-limit hint instead of "Revision control rejected".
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
let failNextEntries = false;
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
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/studio/v1/entries")) {
      if (failNextEntries) {
        failNextEntries = false;
        return new Response(
          JSON.stringify({
            entries: [{ id: "broken", status: "error", loadError: { code: "load_failed", message: "entry failed to load" } }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ entries: [{ id: "assistant", status: "ready" }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ status: "ok" }), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", "7".repeat(64));
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "r3-lifecycle-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  control = controlExecFake();
  calls = [];
  containers = new Map();
  serial = 0;
  oomNextCandidate = false;
  failNextEntries = false;
  frontTarget = { generation: 1, host: `omega-deploy-${NAME}-r1`, port: 8080 };
  const owner = createHash("sha256").update(realpathSync(root)).digest("hex");

  docker = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "exec") {
      // Front control script retarget or state probe
      if (args.includes("set") && typeof options?.input === "string") {
        const next = JSON.parse(options.input) as { generation: number; host: string; port: number };
        frontTarget = next;
        return { ...ok, stdout: JSON.stringify({ ok: true, generation: next.generation }) + "\n" };
      }
      if (args.includes("get")) {
        return { ...ok, stdout: JSON.stringify(frontTarget) + "\n" };
      }
      // Loopback entries check inside container
      if (args.some((a) => a.includes("/v1/entries") || a.includes("/entries"))) {
        if (failNextEntries) {
          failNextEntries = false;
          return { code: 0, stdout: JSON.stringify({ status: 200, body: { entries: [{ id: "broken", status: "error", error: "load failed" }] } }), stderr: "" };
        }
        return { code: 0, stdout: JSON.stringify({ status: 200, body: { entries: [{ id: "assistant", status: "loaded" }] } }), stderr: "" };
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

describe("Local Docker deploy lifecycle regressions", () => {
  it("restart and rotate-token preserve recorded --memory and --cpus on the recreated container", async () => {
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

  it("restart behind an existing front stops old boot cleanly, preserves limits/network/container name, and keeps front routing intact", async () => {
    await launch(18652, { memory: "512m", cpus: 1 });
    // Simulate deployment already placed behind a front container.
    const rec = readLocalRecord(root, NAME)!;
    const frontId = "f".repeat(64);
    writeLocalRecord(root, { ...rec, front: { containerId: frontId, network: `omega-deploy-${NAME}-net`, generation: 1, targetRevision: 1 } }, localRecordGeneration(rec));
    calls.length = 0;

    await restartLocalDocker({ projectRoot: root, name: NAME, docker, healthTimeoutMs: 500 });

    const stopIdx = calls.findIndex((c) => c[0] === "stop");
    const runIdx = calls.findIndex((c) => c[0] === "run" && c.includes("--detach"));
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(runIdx).toBeGreaterThan(stopIdx);
    // Replacement container preserved limits, joined the front network, and kept the canonical container name.
    expect(calls[runIdx]).toContain("--memory");
    expect(calls[runIdx]![calls[runIdx]!.indexOf("--memory") + 1]).toBe("512m");
    expect(calls[runIdx]).toContain("--network");
    expect(calls[runIdx]![calls[runIdx]!.indexOf("--network") + 1]).toBe(`omega-deploy-${NAME}-net`);
    expect(calls[runIdx]![calls[runIdx]!.indexOf("--name") + 1]).toBe(`omega-deploy-${NAME}-r1`);
    expect(frontTarget.host).toBe(`omega-deploy-${NAME}-r1`);
    const after = readLocalRecord(root, NAME)!;
    expect(after.pendingBootstrap).toBeUndefined();
    expect(after.front?.containerId).toBe(frontId);
  });

  it("does not retarget an existing front before verifying every entry loaded on redeploy", async () => {
    await launch(18655, { memory: "512m", cpus: 1 });
    const rec = readLocalRecord(root, NAME)!;
    const frontId = "f".repeat(64);
    containers.set(`omega-deploy-${NAME}-front`, { id: frontId, running: true, args: [], options: {} });
    writeLocalRecord(root, { ...rec, front: { containerId: frontId, network: `omega-deploy-${NAME}-net`, generation: 1, targetRevision: 1 } }, localRecordGeneration(rec));
    calls.length = 0;
    failNextEntries = true;

    await expect(
      scaleLocalDocker({
        projectPath: root,
        name: NAME,
        memory: "1g",
        docker,
        healthTimeoutMs: 500,
        portReleaseMs: 10,
        managedRevision: { expectedAdmissionGeneration: rec.managed!.receipt.committedAdmissionGeneration, frontCutover: true }
      })
    ).rejects.toThrow();

    // Front must NOT have been retargeted to revision 2 before entry verification passed.
    const frontRetargetsToR2 = calls.filter(
      (c) => c[0] === "exec" && c.includes(frontId) && c.includes("set")
    );
    expect(frontRetargetsToR2).toHaveLength(0);
    expect(frontTarget.host).toBe(`omega-deploy-${NAME}-r1`);
  });

  it("after Docker crash-restarts live container (advancing admission generation), scale syncs and succeeds cleanly", async () => {
    await launch(18653, { memory: "512m" });
    const rec = readLocalRecord(root, NAME)!;
    const liveId = rec.managed!.containerId;
    const frontId = "f".repeat(64);
    containers.set(`omega-deploy-${NAME}-front`, { id: frontId, running: true, args: [], options: {} });
    writeLocalRecord(root, { ...rec, front: { containerId: frontId, network: `omega-deploy-${NAME}-net`, generation: 1, targetRevision: 1 } }, localRecordGeneration(rec));
    // Simulate Docker restarting the live container after crash/OOM: the container self-activates at gen+1 while the record stays behind.
    const originalRecordGen = rec.managed!.receipt.committedAdmissionGeneration;
    const restarted = control.restart(liveId);
    const nextGen = restarted.committedAdmissionGeneration;
    expect(nextGen).toBe(originalRecordGen + 1);

    const scaled = await scaleLocalDocker({
      projectPath: root,
      name: NAME,
      memory: "1g",
      docker,
      healthTimeoutMs: 500,
      portReleaseMs: 10,
      managedRevision: { expectedAdmissionGeneration: originalRecordGen, frontCutover: true }
    });
    expect(scaled.revision).toBe(2);
    const after = readLocalRecord(root, NAME)!;
    expect(after.managed!.receipt.committedAdmissionGeneration).toBeGreaterThan(nextGen);
  });

  it("OOM-killed candidate on scale to 256m / 0.5 CPU fails fast with OOMKilled and limit hint", async () => {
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
