import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployLocalDocker, type LocalDeployment, type LocalDockerDeployOptions } from "./local-docker.js";

// FIX static checks: BASE has no image result, so its runtime RED suite still typechecks.
// On image-capable builds these assert exact overload results, without casting acceptance.
function imageReceipt(request: LocalDockerDeployOptions & { readonly imageUri: string }) { return deployLocalDocker(request); }
function nativeReceipt(request: LocalDockerDeployOptions) { return deployLocalDocker(request); }
function optionalReceipt(request: LocalDockerDeployOptions & { readonly imageUri?: string }) { return deployLocalDocker(request); }
type ImageReceipt = Awaited<ReturnType<typeof imageReceipt>>;
type OptionalReceipt = Awaited<ReturnType<typeof optionalReceipt>>;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
export type ImageSourceTypeChecks = [
  Assert<Equal<Awaited<ReturnType<typeof nativeReceipt>>, LocalDeployment>>,
  Assert<"source" extends keyof ImageReceipt ? Equal<OptionalReceipt, LocalDeployment | ImageReceipt> : true>,
  Assert<"source" extends keyof ImageReceipt ? ("bundle" extends keyof ImageReceipt ? false : true) : true>
];
import { localDockerStatus, teardownLocalDocker } from "./local-docker-ops.js";
import { LABELS, readLocalRecord, recordDirectory, writeLocalRecord } from "./local-record.js";
import { RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import { serveTokenDigest } from "../serve/token.js";
import * as projects from "./project-check.js";
import * as bundles from "./bundle.js";
import * as runtimes from "./local-runtime.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

const REF = `registry.example/agent@sha256:${"a".repeat(64)}`;
const ID = `sha256:${"b".repeat(64)}`;
const CID = "c".repeat(64);
const NAME = "image-test";
const CONTAINER = "omega-deploy-image-test-r1";
const VOLUME = "omega-deploy-image-test-data";
const CMD = ["serve", "--project", "/srv/omega/app", "--host", "0.0.0.0", "--port", "8080", "--store", "/data/studio.sqlite", "--grace-ms", "20000", "--studio"];
const OK = { code: 0, stdout: "", stderr: "" };
let root: string;

function harness() {
  const calls: { args: string[]; options: DockerCallOptions }[] = [];
  const image = { Id: ID, RepoTags: ["registry.example/agent:1.0"], RepoDigests: [REF], Config: {
    Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT } as Record<string, string>,
    Entrypoint: ["omega"], Cmd: [...CMD], Env: ["OMEGA_DEPLOY_NAME=baked", "OMEGA_DEPLOY_REVISION=99"]
  } };
  let available = true;
  let container: { labels: Record<string, string>; running: boolean } | undefined;
  let volume: { labels: Record<string, string> } | undefined;
  const labels = (args: readonly string[]) => Object.fromEntries(args.flatMap((arg, index) => {
    if (arg !== "--label") return [];
    const text = args[index + 1]!; const at = text.indexOf("=");
    return [[text.slice(0, at), text.slice(at + 1)]];
  }));
  const result = (stdout: string) => ({ ...OK, stdout });
  const docker: DockerRunner = async (args, options = {}) => {
    calls.push({ args: [...args], options });
    if (args[0] === "image" && args[1] === "inspect") return available
      ? result(JSON.stringify([image])) : { code: 1, stdout: "", stderr: "No such image" };
    if (args[0] === "pull") { available = true; return OK; }
    if (args[0] === "image" && args[1] === "ls") return OK;
    if (args[0] === "container" && args[1] === "ls") return result(container ? CONTAINER : "");
    if (args[0] === "volume" && args[1] === "ls") return result(volume ? VOLUME : "");
    // Docker volume create is idempotent; container names, unlike volumes, conflict.
    if (args[0] === "volume" && args[1] === "create") { volume ??= { labels: labels(args) }; return result(VOLUME); }
    if (args[0] === "create" || args[0] === "run") {
      if (container) return { code: 1, stdout: "", stderr: "Conflict: container name is already in use" };
      container = { labels: labels(args), running: args[0] === "run" }; return result(CID);
    }
    if (args[0] === "start" && container) { container.running = true; return result(CID); }
    if (args[0] === "container" && args[1] === "inspect") {
      if (!container) return { code: 1, stdout: "", stderr: "No such container" };
      const format = args[args.indexOf("--format") + 1]!;
      if (format.includes(".Id")) return result(JSON.stringify({ id: CID, labels: container.labels }));
      if (format.includes("Labels")) return result(JSON.stringify(container.labels));
      return result(format.includes(".State.Status") ? (container.running ? "running" : "created")
        : format.includes(".RestartCount") ? `${container.running} 0` : String(container.running));
    }
    if (args[0] === "volume" && args[1] === "inspect") {
      if (!volume) return { code: 1, stdout: "", stderr: "No such volume" };
      const format = args[args.indexOf("--format") + 1]!;
      return result(JSON.stringify(format.includes(".CreatedAt") ? { createdAt: "fixture-created", labels: volume.labels } : volume.labels));
    }
    if (args[0] === "rm") { container = undefined; return OK; }
    if (args[0] === "volume" && args[1] === "rm") {
      if (container) return { code: 1, stdout: "", stderr: "volume is in use" };
      volume = undefined; return OK;
    }
    return OK;
  };
  return { docker: loopbackGateFake(docker), calls, image, missing: () => { available = false; }, exists: () => available,
    resources: () => ({ container, volume }),
    seedVolume: () => { volume = { labels: { [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex") } }; } };
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
function settled<T>(promise: Promise<T>) {
  return promise.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
}
const mutation = (args: string[]) => ["create", "run", "start", "stop", "rm", "pull", "build", "tag", "push"].includes(args[0]!) || ["create", "rm", "prune"].includes(args[1]!);
const imageMutations = (args: string[]) => ["build", "tag", "push"].includes(args[0]!) || (args[0] === "image" && ["rm", "prune", "tag"].includes(args[1]!));
const options = (docker: DockerRunner) => ({ projectPath: root, name: NAME, imageUri: REF, port: 18451, healthTimeoutMs: 10, docker });
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-image-source-"));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => Response.json(String(input).endsWith("/health")
    ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: 1 } }
    : { entries: [{ id: "entry", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

describe("local caller-owned image source", () => {
  it("I01 failed readiness removes created resources but never the caller image", async () => {
    const h = harness();
    vi.mocked(fetch).mockImplementation(async (input) => Response.json(String(input).endsWith("/health")
      ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: 1 } } : { entries: [] }));
    await expect(deployLocalDocker(options(h.docker))).rejects.toThrow(/entries|ready/i);
    expect(h.calls.some(({ args }) => args[0] === "rm" && args.at(-1) === CID)).toBe(true);
    expect(h.calls.some(({ args }) => args[0] === "volume" && args[1] === "rm")).toBe(true);
    expect(h.calls.filter(({ args }) => imageMutations(args))).toEqual([]);
    expect(h.exists()).toBe(true);
    expect(readLocalRecord(root, NAME)?.revisions[0]).toMatchObject({ source: "image", imageOwnership: "caller", status: "failed" });
  });

  it("I02 deploys without project or build I/O and reports only known image facts", async () => {
    const h = harness();
    await writeFile(path.join(root, "omega.studio.json"), "deliberately not JSON");
    const check = vi.spyOn(projects, "checkDeployProject");
    const bundle = vi.spyOn(bundles, "bundleProject");
    const runtime = vi.spyOn(runtimes, "ensureRuntime");
    const result = await deployLocalDocker({ ...options(h.docker), env: { GREETING: "hi" }, secrets: { API_KEY: "private-test-value" } });
    expect(result).toMatchObject({ name: NAME, revision: 1, image: REF, source: "image", imageOwnership: "caller", studioUrl: "http://127.0.0.1:18451/" });
    for (const key of ["bundle", "sbom", "runtimeImage", "runtimeBuilt", "dependencies"]) expect(result).not.toHaveProperty(key);
    const entry = readLocalRecord(root, NAME)!.revisions[0]!;
    expect(entry).toMatchObject({ image: REF, source: "image", imageOwnership: "caller" });
    for (const key of ["bundleSha256", "contentSha256", "sbom"]) expect(entry).not.toHaveProperty(key);
    // Signed like every entry a deploy writes (local-revision-mac.ts), bound with no bundle.
    expect((await import("./local-revision-mac.js")).revisionSecretsProven({ projectRoot: root, name: NAME, revision: entry })).toBe(true);
    const run = h.calls.find(({ args }) => args[0] === "run" || args[0] === "create")!;
    expect(run.args.at(-1)).toBe(REF);
    for (const arg of ["127.0.0.1:18451:8080", `${VOLUME}:/data`, `OMEGA_DEPLOY_NAME=${NAME}`, "OMEGA_DEPLOY_REVISION=1", "GREETING=hi", "API_KEY"]) expect(run.args).toContain(arg);
    const token = (await readFile(result.tokenFile, "utf8")).trim();
    expect(run.options.env).toMatchObject({ OMEGA_SERVE_TOKEN: serveTokenDigest(token), API_KEY: "private-test-value" });
    expect(JSON.stringify(h.calls.map(({ args }) => args))).not.toContain(token);
    expect(JSON.stringify(h.calls.map(({ args }) => args))).not.toContain("private-test-value");
    expect(check).not.toHaveBeenCalled(); expect(bundle).not.toHaveBeenCalled(); expect(runtime).not.toHaveBeenCalled();
    expect(h.calls.filter(({ args }) => imageMutations(args))).toEqual([]);
  });

  it("records the image deployment's environment and passes it to the container", async () => {
    const h = harness(), deploymentEnvironment = { environment: "test", environmentOf: "image" };
    const result = await deployLocalDocker({ ...options(h.docker), deploymentEnvironment });
    expect(result.name).toBe(NAME);
    expect(readLocalRecord(root, NAME)).toMatchObject(deploymentEnvironment);
    expect(h.calls.find(({ args }) => args[0] === "create")?.args).toContain("OMEGA_DEPLOY_ENV=test");
  });

  it.each(["agent:latest", "agent@sha256:bad", `https://registry.example/agent@sha256:${"a".repeat(64)}`])("I03 refuses malformed or mutable reference %s before Docker", async (imageUri) => {
    const h = harness();
    const request = { ...options(h.docker), imageUri };
    await expect(deployLocalDocker(request)).rejects.toThrow(/image-uri.*sha256/i);
    expect(h.calls).toEqual([]);
  });

  it.each(["help", "foreign", "shell", "old", "managed", "alias"])("I04 refuses unsupported serving contract %s without mutations", async (kind) => {
    const h = harness();
    if (kind === "help") h.image.Config.Cmd = ["serve", "--help"];
    if (kind === "foreign") h.image.Config.Labels = {};
    if (kind === "shell") h.image.Config.Entrypoint = ["sh", "-c"];
    if (kind === "old") h.image.Config.Labels[RUNTIME_CONTRACT_LABEL] = "1";
    if (kind === "managed") h.image.Config.Labels[LABELS.prefix] = "omega-deploy";
    if (kind === "alias") h.image.RepoTags.push("omega-deploy-image-test:r1");
    await expect(deployLocalDocker(options(h.docker))).rejects.toThrow(/serving|managed|contract/i);
    expect(h.calls.filter(({ args }) => mutation(args))).toEqual([]);
  });

  it("I05 pulls only the exact missing digest without a build fallback", async () => {
    const h = harness(); h.missing();
    await expect(deployLocalDocker(options(h.docker))).resolves.toMatchObject({ image: REF });
    expect(h.calls.filter(({ args }) => args[0] === "pull").map(({ args }) => args)).toEqual([["pull", REF]]);
    expect(h.calls.filter(({ args }) => imageMutations(args))).toEqual([]);
  });

  it("I06 refuses every existing deployment before Docker or state mutation", async () => {
    const h = harness();
    writeLocalRecord(root, { schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 18451, volume: VOLUME, studio: true, current: null, revisions: [] });
    const file = path.join(recordDirectory(root, NAME), "deployment.json");
    const before = await readFile(file, "utf8");
    await expect(deployLocalDocker(options(h.docker))).rejects.toThrow(/new deployment|existing deployment/i);
    expect(h.calls).toEqual([]); expect(await readFile(file, "utf8")).toBe(before);
  });

  it.each([false, true])("I07 status and teardown preserve source image with record lost=%s", async (lost) => {
    const h = harness();
    await deployLocalDocker(options(h.docker));
    expect(await localDockerStatus({ projectRoot: root, name: NAME, docker: h.docker })).toMatchObject({ state: "running", record: { current: 1 } });
    if (lost) await rm(path.join(recordDirectory(root, NAME), "deployment.json"));
    const report = await teardownLocalDocker({ projectRoot: root, name: NAME, docker: h.docker });
    expect(report.images).toEqual([]); expect(report.containers).toEqual([CONTAINER]);
    expect(h.calls.filter(({ args }) => imageMutations(args))).toEqual([]); expect(h.exists()).toBe(true);
  });

  it("I08 refuses a native redeploy over an image-source record before mutation", async () => {
    const h = harness(); await deployLocalDocker(options(h.docker)); h.calls.length = 0;
    await expect(deployLocalDocker({ projectPath: root, name: NAME, docker: h.docker })).rejects.toThrow(/image.*deployment|source.*change/i);
    expect(h.calls.filter(({ args }) => mutation(args))).toEqual([]);
  });

  it.each([{}, { entries: [] }, { entries: [{ id: "entry", status: "error", loadError: null }] }])("I09 health 200 is not readiness: %j", async (entries) => {
    const h = harness();
    const routes: string[] = [];
    vi.mocked(fetch).mockImplementation(async (input) => {
      const route = new URL(String(input)).pathname; routes.push(route);
      return Response.json(route === "/health"
        ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: 1 } } : entries);
    });
    await expect(deployLocalDocker(options(h.docker))).rejects.toThrow(/entries|ready/i);
    expect(h.calls.some(({ args }) => args[0] === "start" && args[1] === CID)).toBe(true);
    expect(routes).toContain("/health"); expect(routes).toContain("/studio/v1/entries");
    expect(h.calls.some(({ args }) => args[0] === "rm" && args.at(-1) === CID)).toBe(true);
    expect(h.calls.some(({ args }) => args[0] === "volume" && args[1] === "rm")).toBe(true);
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: null,
      revisions: [{ source: "image", imageOwnership: "caller", status: "failed", image: REF }] });
    expect(h.resources()).toEqual({ container: undefined, volume: undefined });
    expect(h.calls.filter(({ args }) => imageMutations(args))).toEqual([]); expect(h.exists()).toBe(true);
  });

  it("I10 atomic claim keeps a concurrent loser out of token, resources and winner record", async () => {
    const h = harness();
    const inspecting = gate(), releaseInspect = gate(), secondCreating = gate(), releaseSecond = gate();
    const loserCalls: string[][] = [];
    const firstDocker: DockerRunner = async (args, opts) => {
      if (args[0] === "image" && args[1] === "inspect") { inspecting.resolve(); await releaseInspect.promise; }
      return h.docker(args, opts);
    };
    const secondDocker: DockerRunner = async (args, opts) => {
      loserCalls.push([...args]);
      if (args[0] === "volume" && args[1] === "create") { secondCreating.resolve(); await releaseSecond.promise; }
      return h.docker(args, opts);
    };
    const winner = settled(deployLocalDocker(options(firstDocker)));
    let loser: Promise<unknown> | undefined;
    try {
      // BASE must fail promptly, not hang waiting for a path it never reaches.
      expect(await Promise.race([inspecting.promise.then(() => true), winner.then(() => false)])).toBe(true);
      const contender = settled(deployLocalDocker(options(secondDocker))); loser = contender;
      // On r1 both preflights see an empty namespace; r2 refuses at the atomic claim.
      await Promise.race([secondCreating.promise, contender]);
      expect(readLocalRecord(root, NAME)).toBeUndefined();
      const prematureToken = await readFile(path.join(recordDirectory(root, NAME), "token"), "utf8").catch(() => undefined);
      releaseInspect.resolve();
      const first = await winner; expect(first.ok).toBe(true);
      const file = path.join(recordDirectory(root, NAME), "deployment.json");
      const before = await readFile(file, "utf8");
      const tokenFile = path.join(recordDirectory(root, NAME), "token");
      const token = await readFile(tokenFile, "utf8");
      releaseSecond.resolve();
      const second = await contender; expect(second.ok).toBe(false);
      expect(prematureToken).toBeUndefined();
      // The local lifecycle lock (emergency stop S3) may refuse the contender before its claim; either way it changes nothing.
      if (!second.ok) expect(String(second.error)).toMatch(/claim|new deployment|namespace|lifecycle busy/i);
      expect(loserCalls.filter(mutation)).toEqual([]);
      expect(await readFile(file, "utf8")).toBe(before); expect(await readFile(tokenFile, "utf8")).toBe(token);
      expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, revisions: [{ status: "live", source: "image" }] });
      expect(h.resources().container?.running).toBe(true); expect(h.resources().volume).toBeDefined();
      expect(await localDockerStatus({ projectRoot: root, name: NAME, docker: h.docker })).toMatchObject({ state: "running" });
      expect(h.calls.filter(({ args }) => imageMutations(args))).toEqual([]);
      expect(h.calls.filter(({ args }) => args[0] === "volume" && args[1] === "create")).toHaveLength(1);
    } finally {
      releaseInspect.resolve(); releaseSecond.resolve(); await winner; await loser;
    }
  });

  it("I11 refuses a preexisting same-owner volume without adopting or deleting it", async () => {
    const h = harness(); h.seedVolume();
    const before = h.resources().volume;
    await expect(deployLocalDocker(options(h.docker))).rejects.toThrow(/new deployment namespace|existing deployment resources/i);
    expect(h.calls.filter(({ args }) => mutation(args))).toEqual([]);
    expect(h.resources().volume).toBe(before); expect(readLocalRecord(root, NAME)).toBeUndefined();
  });

  it("I12 a stale claim blocks image and native recovery until explicit teardown", async () => {
    const h = harness();
    await mkdir(recordDirectory(root, NAME), { recursive: true });
    await writeFile(path.join(recordDirectory(root, NAME), "image-claim"), "", { flag: "wx" });
    const check = vi.spyOn(projects, "checkDeployProject");
    await expect(deployLocalDocker(options(h.docker))).rejects.toThrow(/claim.*teardown|teardown.*new name/i);
    await expect(deployLocalDocker({ projectPath: root, name: NAME, docker: h.docker })).rejects.toThrow(/claim.*teardown|teardown.*new name/i);
    expect(check).not.toHaveBeenCalled(); expect(h.calls).toEqual([]);
    await teardownLocalDocker({ projectRoot: root, name: NAME, docker: h.docker });
    await expect(deployLocalDocker(options(h.docker))).resolves.toMatchObject({ image: REF, revision: 1 });
  });

  it("I13 record loss cannot turn an image namespace into a new native or image deploy", async () => {
    const h = harness(); await deployLocalDocker(options(h.docker));
    await rm(path.join(recordDirectory(root, NAME), "deployment.json"));
    const tokenFile = path.join(recordDirectory(root, NAME), "token");
    const before = await readFile(tokenFile, "utf8"); h.calls.length = 0;
    await expect(deployLocalDocker(options(h.docker))).rejects.toThrow(/claim|new deployment/i);
    await expect(deployLocalDocker({ projectPath: root, name: NAME, docker: h.docker })).rejects.toThrow(/claim|teardown/i);
    expect(h.calls.filter(({ args }) => mutation(args))).toEqual([]);
    expect(await readFile(tokenFile, "utf8")).toBe(before); expect(h.resources().container?.running).toBe(true);
    expect(h.resources().volume).toBeDefined(); expect(h.exists()).toBe(true);
  });
});
