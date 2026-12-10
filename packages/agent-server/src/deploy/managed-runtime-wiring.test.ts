// Scripted Docker/health boundaries; deployment selection, runtime inspection, command generation,
// record writes and the worker environment scrub are production code. No live container is claimed.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import * as templates from "./dockerfile.js";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { chooseRuntime, ensureRuntime } from "./local-runtime.js";
import { buildRuntimeImage, runtimeImageState } from "./runtime-image.js";
import { withoutServerToken } from "../serve/agent-server.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { readLocalRecord, writeLocalRecord } from "./local-record.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined),
  ensureDependencyImage: vi.fn(async () => { throw new Error("Fixture has no dependencies"); }),
  projectBuildArgs: (image: string, context: string) => ["build", "--tag", image, context],
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./local-docker-ops.js")>(),
  assertLocalNamespaceOwner: vi.fn(async () => "fixture-owner"),
  existingRevisions: vi.fn(async () => []),
  containerRunning: vi.fn(async () => true),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));
vi.mock("./runtime-image.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./runtime-image.js")>(), buildRuntimeImage: vi.fn()
}));
vi.mock("./runtime-source.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./runtime-source.js")>(),
  runtimeSource: vi.fn(() => ({ kind: "checkout", root: "/fixture/runtime" }))
}));

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../../../.omega/", import.meta.url));
const IMAGE = `registry.example/agent@sha256:${"b".repeat(64)}`;
const CONTROL_BEARER = "OMEGA_REVISION_CONTROL_BEARER";
const CONTROL_DIGEST = "OMEGA_REVISION_CONTROL_DIGEST";
const OK = { code: 0, stdout: "", stderr: "" };
const COMMAND = ["serve", "--project", "/srv/omega/app", "--host", "0.0.0.0", "--port", "8080",
  "--store", "/data/studio.sqlite", "--grace-ms", "20000", "--studio"];
type Call = { args: string[]; options: DockerCallOptions };
// Structural extra options collect and type-check before the new option exists on the predecessor.
type Request = LocalDockerDeployOptions & { managedRevision?: unknown; imageUri?: string };
let root: string;
let contract: string;
let calls: Call[];
let docker: DockerRunner;
let labelsByName: Map<string, Record<string, string>>;
const runLabels = (args: readonly string[]) => Object.fromEntries(args.flatMap((arg, index) => {
  if (arg !== "--label") return [];
  const label = args[index + 1]!, at = label.indexOf("=");
  return at < 0 ? [] : [[label.slice(0, at), label.slice(at + 1)]];
}));

beforeEach(async () => {
  vi.clearAllMocks();
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "managed-wiring-"));
  await cp(FIXTURE, root, { recursive: true });
  contract = "7";
  calls = [];
  labelsByName = new Map();
  docker = controlExecFake().wrap(async (args, options = {}) => {
    calls.push({ args: [...args], options });
    if (args[0] === "image" && args[1] === "inspect") return { ...OK, stdout: JSON.stringify([{
      Id: `sha256:${"d".repeat(64)}`, RepoTags: [], Config: {
        Labels: { [templates.RUNTIME_IMAGE_LABEL]: "serve", [templates.RUNTIME_CONTRACT_LABEL]: contract },
        Env: ["NODE_VERSION=22.23.3"], Entrypoint: ["omega"], Cmd: COMMAND
      }
    }]) };
    if (args[0] === "run" || args[0] === "create") {
      const name = args[args.indexOf("--name") + 1];
      if (name !== undefined) labelsByName.set(name, runLabels(args));
      return { ...OK, stdout: "c".repeat(64) };
    }
    // Docker reports the labels a container was run with, so the record-named live container is this deployment's own.
    if (args[0] === "container" && args[1] === "inspect") return { ...OK, stdout: JSON.stringify({ id: "c".repeat(64), labels: labelsByName.get(args.at(-1)!) ?? {} }) };
    if (args[0] === "rename" && labelsByName.has(args[1]!)) { labelsByName.set(args[2]!, labelsByName.get(args[1]!)!); labelsByName.delete(args[1]!); }
    if (args[0] === "volume" && args[1] === "inspect") return { ...OK, stdout: JSON.stringify({ createdAt: "fixture", labels: {} }) };
    return OK;
  });
  docker = loopbackGateFake(docker);
  vi.mocked(buildRuntimeImage).mockImplementation(async (options) => {
    contract = "7";
    return { image: options.image, source: { kind: "checkout", root } };
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "echo", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

function request(extra: Record<string, unknown> = {}): Request {
  return { projectPath: root, name: "fixture", port: 18451, docker, healthTimeoutMs: 10, ...extra };
}
function launch(extra: Record<string, unknown> = {}) { return deployLocalDocker(request(extra)); }
function runs() { return calls.filter(({ args }) => args[0] === "run" && args.includes("--detach")); }
function command(call: Call): string[] { return call.args.slice(call.args.indexOf("serve")); }
function managedFlags(mode: "bootstrap" | "candidate", generation: number): string[] {
  return ["--revision-mode", mode, "--revision-control-port", "8791", "--revision-admission-generation", String(generation)];
}
function inheritedOption(): Record<string, unknown> {
  return Object.create(Object.defineProperty({}, "managedRevision", { get: () => { throw new Error("Inherited option was read"); } })) as Record<string, unknown>;
}

describe("managed local runtime wiring", () => {
  it("managed deployment requires the prepare-activate runtime capability", async () => {
    contract = "6";
    await expect(launch({ runtimeImage: "caller/runtime:local", managedRevision: { expectedAdmissionGeneration: 0 } }))
      .rejects.toThrow(/below 7.*--rebuild-runtime/);
    expect(runs()).toEqual([]);
    expect(buildRuntimeImage).not.toHaveBeenCalled();
    // A default inspection and an ordinary checkout bridge still accept 6; ordinary native deploys accept 4.
    expect((await runtimeImageState(docker, templates.DEFAULT_RUNTIME_IMAGE)).state).toBe("current");
    await expect(ensureRuntime({ docker, choice: { ...chooseRuntime({}), contract: "5" }, log: () => undefined }))
      .resolves.toMatchObject({ built: false });
    contract = "4";
    await launch();
    expect(runs().at(-1)!.args).not.toContain("--revision-mode");
    expect(buildRuntimeImage).not.toHaveBeenCalled();
    contract = "6";
    await launch({ managedRevision: { expectedAdmissionGeneration: 1 } });
    expect(buildRuntimeImage).toHaveBeenCalledWith(expect.objectContaining({ image: templates.DEFAULT_RUNTIME_IMAGE, because: "outdated" }));
    const exported = templates as unknown as Record<string, unknown>;
    expect(exported["MANAGED_REVISION_RUNTIME_CONTRACT"]).toBe("7");
    expect(templates.runtimeDockerfile({ baseImage: "node:22-bookworm-slim" })).toContain('org.omega.runtime.contract="7"');
    expect(templates.runtimeDockerfile({ baseImage: "node:22-bookworm-slim", source: "package" })).toContain('org.omega.runtime.contract="7"');
    for (const value of [undefined, null, {}, [], { expectedAdmissionGeneration: -1 }, { expectedAdmissionGeneration: 0.5 },
      { expectedAdmissionGeneration: "0" }, { expectedAdmissionGeneration: Number.MAX_SAFE_INTEGER + 1 },
      Object.create({ expectedAdmissionGeneration: 0 })]) {
      const before = calls.length;
      await expect(launch({ managedRevision: value })).rejects.toThrow(/managedRevision/);
      expect(calls).toHaveLength(before);
    }
    const inherited = Object.assign(inheritedOption(), request());
    await deployLocalDocker(inherited as LocalDockerDeployOptions);
    expect(runs().at(-1)!.args).not.toContain("--revision-mode");
    expect(readLocalRecord(root, "fixture")?.managed).toBeUndefined();
  });

  it("candidate container receives prepare mode and a container-internal control port with nothing published for it", async () => {
    await launch({ managedRevision: { expectedAdmissionGeneration: 2 } });
    await launch({ port: 18452, managedRevision: { expectedAdmissionGeneration: 3 } });
    const candidate = runs().at(-1)!;
    expect(command(candidate)).toEqual([...COMMAND, ...managedFlags("candidate", 3)]);
    expect(candidate.args.flatMap((arg, index) => arg === "--publish" || arg === "-p" ? [candidate.args[index + 1]] : []))
      .toEqual(["127.0.0.1:18452:8080"]);
    expect(candidate.args.filter((arg) => /publish|8791/.test(arg))).toEqual(["--publish", "8791"]);
  });

  it("managed bootstrap and same-port restart do not use live-WAL candidate readiness", async () => {
    await launch({ studio: false, managedRevision: { expectedAdmissionGeneration: 0 } });
    expect(command(runs()[0]!)).toEqual([...COMMAND.slice(0, -1), ...managedFlags("bootstrap", 0)]);
    await launch({ managedRevision: { expectedAdmissionGeneration: 9 } });
    expect(command(runs()[1]!)).toEqual([...COMMAND.slice(0, -1), ...managedFlags("bootstrap", 9)]);
    const firstStop = calls.findIndex(({ args }) => args[0] === "stop");
    expect(firstStop).toBeGreaterThan(-1);
    expect(firstStop).toBeLessThan(calls.indexOf(runs()[1]!));
    // No live revision: even a different port uses cold bootstrap, never live-WAL readiness.
    const stopped = readLocalRecord(root, "fixture")!;
    writeLocalRecord(root, { ...stopped, current: null }, stopped.generation);
    await launch({ port: 18452, managedRevision: { expectedAdmissionGeneration: 10 } });
    expect(command(runs()[2]!)).toEqual([...COMMAND.slice(0, -1), ...managedFlags("bootstrap", 10)]);
  });

  it("caller-owned image-source deployments do not receive managed runtime flags", async () => {
    await expect(launch({ imageUri: IMAGE, managedRevision: { expectedAdmissionGeneration: 0 } }))
      .rejects.toThrow(/image-uri.*managedRevision/);
    expect(calls).toEqual([]);
    const inherited = Object.assign(inheritedOption(), request({ imageUri: IMAGE }));
    await deployLocalDocker(inherited as LocalDockerDeployOptions & { imageUri: string });
    const created = calls.find(({ args }) => args[0] === "create")!;
    expect(created.args.at(-1)).toBe(IMAGE);
    expect(created.args).not.toContain("--revision-mode");
    expect(created.args).not.toContain("--revision-control-port");
    expect(buildRuntimeImage).not.toHaveBeenCalled();
  });

  it("the candidate container environment carries no control bearer and the project worker cannot inherit one", async () => {
    for (const field of ["env", "secrets"]) {
      await expect(launch({ managedRevision: { expectedAdmissionGeneration: 0 }, [field]: { [CONTROL_DIGEST]: "fixture-only-control" } }))
        .rejects.toThrow(/control digest/i);
      expect(calls).toEqual([]);
    }
    await launch({ managedRevision: { expectedAdmissionGeneration: 0 } });
    await launch({ port: 18452, managedRevision: { expectedAdmissionGeneration: 1 }, env: { GREETING: "hello" }, secrets: { API_KEY: "fixture-only-setting" } });
    const candidate = runs().at(-1)!;
    expect(command(candidate)).toEqual([...COMMAND, ...managedFlags("candidate", 1)]);
    expect(candidate.args.some((arg) => arg.includes(CONTROL_BEARER))).toBe(false);
    expect(Object.hasOwn(candidate.options.env!, CONTROL_BEARER)).toBe(false);
    expect(candidate.options.env).toEqual({
      API_KEY: "fixture-only-setting", OMEGA_SERVE_TOKEN: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      [CONTROL_DIGEST]: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
    });
    const raw = new Headers(vi.mocked(fetch).mock.calls.at(-1)![1]?.headers).get("authorization")!.slice("Bearer ".length);
    expect(raw.length).toBeGreaterThan(0);
    expect(JSON.stringify(candidate.args)).not.toContain(raw);
    expect(JSON.stringify(candidate.options.env)).not.toContain(raw);
    // Model exactly Docker's --env selection, then use the same scrub passed to StudioWorkerHost.start.
    const containerEnv: NodeJS.ProcessEnv = {};
    candidate.args.forEach((arg, index) => {
      if (arg !== "--env") return;
      const setting = candidate.args[index + 1]!;
      const at = setting.indexOf("=");
      if (at < 0) containerEnv[setting] = candidate.options.env?.[setting];
      else containerEnv[setting.slice(0, at)] = setting.slice(at + 1);
    });
    expect(containerEnv[CONTROL_BEARER]).toBeUndefined();
    expect(containerEnv[CONTROL_DIGEST]).toBe(candidate.options.env![CONTROL_DIGEST]);
    const worker = withoutServerToken(containerEnv);
    expect(worker).toMatchObject({ GREETING: "hello", API_KEY: "fixture-only-setting" });
    expect(worker[CONTROL_BEARER]).toBeUndefined();
    expect(worker[CONTROL_DIGEST]).toBeUndefined();
    expect(worker.OMEGA_SERVE_TOKEN).toBeUndefined();
    expect(JSON.stringify(worker)).not.toContain(raw);
  });
});
