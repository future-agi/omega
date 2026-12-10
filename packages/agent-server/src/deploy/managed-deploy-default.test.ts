// Deploy/record integration with a deterministic Docker/control simulation. Cloud execution only.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { readLocalRecord } from "./local-record.js";
import { waitForHealth } from "./health-wait.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (original) => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  // The owner a real namespace check derives (the sha256 of the project's real path): the owner label every container is run with,
  // which the retired-boot reclaim checks before it stops or removes the old boot.
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, projectRoot: string) => createHash("sha256").update(realpathSync(projectRoot)).digest("hex")),
  existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));
const NAME = "fixture", OLD = "omega-deploy-fixture-r1";
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
let root: string;
let control: ReturnType<typeof controlExecFake>;
let docker: DockerRunner;
let calls: string[][];
let containers: Map<string, { id: string; running: boolean; args: readonly string[]; options: DockerCallOptions }>;
let contract: string;
let serial: number;
let stopping: () => void;
let failRun: boolean;
const ok = { code: 0, stdout: "", stderr: "" };
/** The labels a `docker run` gave its container (every `--label key=value`), as Docker reports them back. */
const labelsOf = (args: readonly string[]): Record<string, string> => Object.fromEntries(
  args.flatMap((arg, index) => args[index - 1] === "--label" && arg.includes("=") ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] as const] : []));
function barrier() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, wait: async () => { enter(); await held; } };
}
const launch = (port = 18451, extra: Partial<LocalDockerDeployOptions> = {}) => deployLocalDocker({ projectPath: root, name: NAME, port, docker,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 }, ...extra });
const observe = <T>(pending: Promise<T>) => pending.then(value => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
async function reached(gate: ReturnType<typeof barrier>, pending: Promise<unknown>) {
  await Promise.race([gate.entered, pending.then(() => { throw new Error("Deploy settled before readiness barrier"); })]);
}
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  stopping = () => {};
  failRun = false;
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "managed-default-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  control = controlExecFake(); calls = []; containers = new Map(); contract = "7"; serial = 0;
  docker = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "exec") return control.exec(args, options);
    if (args[0] === "image" && args[1] === "inspect") return { ...ok, stdout: JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: contract }, Env: ["NODE_VERSION=22.23.3"]
    } }]) };
    if (args[0] === "run" && args.includes("--detach")) {
      if (failRun) { failRun = false; return { code: 1, stdout: "", stderr: "candidate run failed" }; }
      const id = (++serial).toString(16).padStart(64, "0");
      const runOptions = { ...options };
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, args, options: runOptions });
      control.started(args, id, runOptions);
      return { ...ok, stdout: id };
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: "No such container" };
      const format = args[args.indexOf("--format") + 1]!;
      if (format === "{{json .Config.Env}}") return { ...ok, stdout: JSON.stringify(["GREETING=original", "OMEGA_SERVE_TOKEN=sha256:fixture-digest"]) };
      return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: found[1].id, labels: labelsOf(found[1].args) }) : String(found[1].running) };
    }
    if (args[0] === "stop" && found) { stopping(); found[1].running = false; }
    if (args[0] === "start" && found) { found[1].running = true; control.started(found[1].args, found[1].id, found[1].options); }
    if (args[0] === "rm" && found) containers.delete(found[0]);
    return ok;
  };
  docker = loopbackGateFake(docker);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

describe("managed deploy safe defaults", () => {
  it("pre-ack candidate failure never stops or restarts the live old revision", async () => {
    await launch();
    const before = readLocalRecord(root, NAME)!;
    calls.length = 0;
    failRun = true;
    await expect(launch(18452)).rejects.toThrow();
    expect(calls.filter(args => args[0] === "stop" || args[0] === "start")).toEqual([]);
    expect(containers.get(OLD)?.running).toBe(true);
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, port: 18451, managed: before.managed });
    expect(readLocalRecord(root, NAME)?.revisions.at(-1)?.status).toBe("failed");
  });

  it("same-port managed rollback reactivates a fresh old boot without reusing dead authority", async () => {
    await launch();
    const before = readLocalRecord(root, NAME)!.managed!;
    calls.length = 0;
    failRun = true;
    await expect(launch()).rejects.toThrow();
    const restored = readLocalRecord(root, NAME)!;
    expect(restored).toMatchObject({ current: 1, port: 18451 });
    expect(restored.managed?.receipt.runtime.incarnation).not.toBe(before.receipt.runtime.incarnation);
    expect(restored.managed?.receipt.committedAdmissionGeneration).toBe(before.receipt.committedAdmissionGeneration + 1);
    expect(restored.managed?.containerId).toBe(containers.get(OLD)?.id);
    expect(restored.managed?.containerId).not.toBe(before.containerId);
    const boot = control.boots.get(restored.managed!.containerId)!;
    expect(boot.args.slice(-6)).toEqual(["--revision-mode", "bootstrap", "--revision-control-port", "8791", "--revision-admission-generation", "1"]);
    expect(calls.some(args => args[0] === "start")).toBe(false);
  });

  it("a lost activation response reconciles over exec without removing the active candidate", async () => {
    await launch();
    control.hooks.afterActivate = async () => { throw new Error("response lost after activation"); };
    await expect(launch(18452)).resolves.toMatchObject({ revision: 2 });
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 2, managed: { receipt: { committedAdmissionGeneration: 2 } } });
    expect(calls.some(args => args[0] === "exec" && args.at(-2) === "state")).toBe(true);
    expect(containers.get("omega-deploy-fixture-r2")?.running).toBe(true);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes(":8791"))).toBe(false);
  });

  it("unresolved activation preserves both captured containers and the pending record", async () => {
    await launch();
    calls.length = 0;
    control.hooks.afterActivate = async () => { throw new Error("response lost"); };
    control.hooks.state = async () => { throw new Error("state unavailable"); };
    await expect(launch(18452)).rejects.toThrow(/reconcil|unknown|pending/i);
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, pendingCutover: { expectedAdmissionGeneration: 1 } });
    expect(containers.size).toBe(2);
    expect(calls.filter(args => ["stop", "start", "rm"].includes(args[0]!))).toEqual([]);
  });

  it("replacement keeps the old revision serving until candidate readiness is acknowledged", async () => {
    await launch();
    const gate = barrier();
    // Both the predecessor health boundary and the new control boundary reach the same barrier.
    control.hooks.ready = gate.wait;
    vi.mocked(waitForHealth).mockImplementation(async base => { if (base.endsWith(":18452")) await gate.wait(); return { status: "ok" } as never; });
    const pending = observe(launch(18452));
    try {
      await reached(gate, pending);
      expect(readLocalRecord(root, NAME)?.current).toBe(1);
      expect(containers.get(OLD)?.running).toBe(true);
      expect(calls.filter(args => args[0] === "stop")).toEqual([]);
    } finally { gate.release(); await pending; }
  });

  it("default different-port replacement stops old only after confirmed activation and record commit", async () => {
    await launch();
    const oldId = containers.get(OLD)!.id;
    const gate = barrier();
    control.hooks.activate = gate.wait;
    const pending = observe(launch(18452));
    try {
      await reached(gate, pending);
      expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, port: 18451, pendingCutover: { expectedAdmissionGeneration: 1 } });
      expect(containers.get(OLD)?.running).toBe(true);
      stopping = () => {
        expect(readLocalRecord(root, NAME)).toMatchObject({ current: 2, port: 18452 });
        expect(waitForHealth).toHaveBeenLastCalledWith("http://127.0.0.1:18452", expect.objectContaining({ revision: 2 }));
        expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === "http://127.0.0.1:18452/studio/v1/entries")).toBe(true);
      };
      gate.release();
      expect((await pending).error).toBeUndefined();
      expect(readLocalRecord(root, NAME)).toMatchObject({ current: 2, port: 18452, managed: { receipt: { committedAdmissionGeneration: 2 } } });
      const activate = calls.findIndex(args => args[0] === "exec" && args.at(-2) === "activate");
      const stop = calls.findIndex(args => args[0] === "stop" && args.at(-1) === oldId);
      expect(stop).toBeGreaterThan(activate);
      expect(calls).toContainEqual(["stop", "--time", "30", oldId]);
      expect(calls).toContainEqual(["rm", "--force", oldId]);
    } finally { gate.release(); await pending; }
  });

  it("inherited retired parallelCutover cannot change safe default behavior", async () => {
    for (const retired of [{ parallelCutover: true }, Object.defineProperty({}, "parallelCutover", { get() { throw new Error("retired getter read"); } })]) {
      const before = await launch();
      calls.length = 0;
      const options = Object.assign(Object.create(retired) as object, { projectPath: root, name: NAME, port: before.port + 1, docker,
        managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)!.managed!.receipt.committedAdmissionGeneration } });
      await deployLocalDocker(options as LocalDockerDeployOptions);
      const activate = calls.findIndex(args => args[0] === "exec" && args.at(-2) === "activate");
      const stop = calls.findIndex(args => args[0] === "stop");
      expect(activate).toBeGreaterThanOrEqual(0);
      expect(stop).toBeGreaterThan(activate);
    }
  });
});
