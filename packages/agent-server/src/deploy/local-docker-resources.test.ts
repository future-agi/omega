// --memory and --cpus for local Docker (Compose deploy.resources / Fly vm size): limits per revision, kept by redeploys
// and rollbacks. Same scripted Docker as local-docker-rollback.test.ts; the deploy orchestration and the record are real.
// (rollback header follows) serve a recorded revision's image again, through the ordinary local deploy
// path, without a bundle or a build. Scripted Docker and HTTP only (the stateful double of local-docker-drain-timeout.test.ts,
// plus image labels read from the built Dockerfile); the deploy orchestration and the record persistence are real.
import { chmodSync, existsSync, lstatSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import * as localDocker from "./local-docker.js";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { controlCredentialFileOf, DEFAULT_RESOURCE_PREFIX, LABELS, LocalDeployError, localNames, readLocalRecord } from "./local-record.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
const PORT = 18097;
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

/** Stateful version of the existing scripted Docker seam, including create-if-absent volumes. */
function fakeDocker(runtimeContract = RUNTIME_CONTRACT) {
  const calls: string[][] = [];
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id?: string }>();
  const volumes = new Map<string, { labels: Labels; runs: string[]; createdAt?: string }>();
  const images = new Set<string>();
  // A built image's labels, read from the Dockerfile's LABEL instruction as Docker would.
  const imageLabels = new Map<string, Labels>();
  const imageIds = new Map<string, string>();
  let identity = 0;
  const imageId = (tag: string) => {
    if (!imageIds.has(tag)) imageIds.set(tag, `sha256:${String(++identity).padStart(64, "0")}`);
    return imageIds.get(tag)!;
  };
  let failedRevision: number | undefined;
  let failureMode: "health" | "run" = "health";
  let rollbackHealthy = true;
  let portRefusals = 0;
  let portRefusal = "";
  let refusedPort: number | undefined;
  const publishedPort = (args: readonly string[]) => args[0] === "start" ? containers.get(args.at(-1)!)?.port : Number(args[args.indexOf("--publish") + 1]!.split(":")[1]);
  const matches = (name: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6);
    return labels[filter.slice(6, at)] === filter.slice(at + 1);
  });
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    if (args[0] === "network" && args[1] === "ls") return OK;
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.at(-1) === DEFAULT_RUNTIME_IMAGE) {
        return result(JSON.stringify([{ Id: "sha256:runtime", Config: { Labels: {
          [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: runtimeContract
        }, Env: ["NODE_VERSION=22.23.3"] } }]));
      }
      const tag = [...images].find((item) => imageId(item) === args.at(-1) || item === args.at(-1));
      if (tag === undefined) return { code: 1, stdout: "", stderr: `Error: No such image: ${args.at(-1)}` };
      if (args.includes("{{json .Config.Labels}}")) return result(JSON.stringify(imageLabels.get(tag) ?? {}));
      return result(JSON.stringify({ id: imageId(tag), labels: { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME },
        tags: tag.endsWith(":<none>") ? [] : [tag] }));
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result([...images].map((image) => format === "{{.Tag}}" ? image.split(":")[1]!
        : format === "{{.ID}}" ? imageId(image) : image).join("\n"));
    }
    if (args[0] === "build") {
      const tag = args[args.indexOf("--tag") + 1]!;
      images.add(tag);
      const line = readFileSync(path.join(args.at(-1)!, "Dockerfile"), "utf8").split("\n").find((item) => item.startsWith("LABEL ")) ?? "";
      imageLabels.set(tag, Object.fromEntries([...line.matchAll(/([a-z0-9.-]+)=("(?:[^"\\]|\\.)*")/g)].map((match) => [match[1]!, JSON.parse(match[2]!) as string])));
      return OK;
    }
    if (args[0] === "container" && args[1] === "ls") {
      const publish = args.find((arg) => arg.startsWith("publish="));
      if (publish !== undefined) return result([...containers].filter(([, item]) => item.running && item.port === Number(publish.slice(8))).map(([name]) => name).join("\n"));
      return result([...containers].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if (args[0] === "volume" && args[1] === "ls") {
      return result([...volumes].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if ((args[0] === "container" || args[0] === "volume") && args[1] === "inspect") {
      const name = args.at(-1)!;
      const item = args[0] === "container" ? containers.get(name) ?? [...containers.values()].find((value) => value.id === name) : volumes.get(name);
      if (item === undefined) return { code: 1, stdout: "", stderr: `No such ${args[0]}: ${name}` };
      const format = args[args.indexOf("--format") + 1]!;
      if (format.includes(".Id") && "running" in item) {
        item.id ??= String(++identity).padStart(64, "0");
        // `.Image` is the id of the image the container runs: its revision's image.
        return result(JSON.stringify({ id: item.id, labels: item.labels, ...(format.includes(".Image") ? { image: imageId(NAMES.image(Number(item.labels[LABELS.revision]))) } : {}) }));
      }
      if (format.includes(".CreatedAt") && "runs" in item) {
        item.createdAt ??= `created-${++identity}`;
        return result(JSON.stringify({ createdAt: item.createdAt, labels: item.labels }));
      }
      if (format.includes("Labels")) return result(JSON.stringify(item.labels));
      const running = containers.get(name)?.running === true;
      if (format.includes(".State.Status")) return result(running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${running} 0` : String(running));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      // Docker never relabels an existing volume on `volume create`.
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), runs: [] });
      return result(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return result(JSON.stringify(SBOM));
    // Docker's own refusal while the host port is taken, for a run or the restart of a stopped revision.
    if (((args[0] === "run" && args.includes("--detach")) || args[0] === "start") && portRefusals > 0 && (refusedPort === undefined || publishedPort(args) === refusedPort)) {
      portRefusals -= 1;
      return { code: 125, stdout: "", stderr: portRefusal };
    }
    if (args[0] === "run" && args.includes("--detach")) {
      const labels = labelsFrom(args);
      const revision = Number(labels[LABELS.revision]);
      if (revision === failedRevision && failureMode === "run") return { code: 1, stdout: "", stderr: "scripted docker run failure" };
      const id = String(++identity).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, {
        labels, running: revision !== failedRevision, id,
        port: Number(args[args.indexOf("--publish") + 1]!.split(":")[1])
      });
      return result(id);
    }
    if (args[0] === "stop" || args[0] === "start") {
      const item = containers.get(args.at(-1)!);
      if (item !== undefined) item.running = args[0] === "start";
      return OK;
    }
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) {
        for (const [name, item] of containers) if (name === ref || item.id === ref) containers.delete(name);
      }
      return OK;
    }
    if (args[0] === "volume" && args[1] === "rm") { for (const name of args.slice(2)) volumes.delete(name); return OK; }
    if (args[0] === "image" && args[1] === "rm") {
      for (const ref of args.slice(2)) {
        for (const tag of images) if (tag === ref || imageId(tag) === ref) images.delete(tag);
      }
      return OK;
    }
    if (args[0] === "image" && args[1] === "prune") return OK;
    if (args[0] === "info") return result("8\t16777216000");
    if (args[0] === "logs") return OK;
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  return {
    docker: loopbackGateFake(controlExecFake().wrap(docker)), calls, containers, images, imageLabels,
    fail(revision: number, mode: "health" | "run" = "health") { failedRevision = revision; failureMode = mode; },
    unhealthyRollback() { rollbackHealthy = false; },
    refusePort(times: number, stderr: string, port?: number) { portRefusals = times; portRefusal = stderr; refusedPort = port; },
    fetch(url: string) {
      const port = Number(new URL(url).port);
      const live = [...containers.values()].find((item) => item.running && item.port === port);
      if (live === undefined || (!rollbackHealthy && Number(live.labels[LABELS.revision]) === 1)) {
        return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      }
      return new Response(JSON.stringify(url.endsWith("/health")
        ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: Number(live.labels[LABELS.revision]) } }
        : { entries: [{ id: "greet", status: "ready", loadError: null }] }), { status: 200 });
    }
  };
}

let temporary: string;
let root: string;
let fake: ReturnType<typeof fakeDocker>;
beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-local-rollback-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = fakeDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockReset();
  vi.mocked(waitForHealth).mockImplementation(async (base, options = {}) => {
    const response = await fetch(`${base}/health`);
    const body = await response.json();
    if (response.status !== 200 || (options.revision !== undefined && body.deployment?.revision !== options.revision)) {
      throw new Error("scripted revision is not healthy at requested endpoint");
    }
    return body;
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});

type RollbackOptions = LocalDockerDeployOptions & { readonly revision: number };
/** The new export, looked up at call time so the tests-only commit fails by assertion, not at collection. */
function rollback(options: Partial<RollbackOptions> & { readonly revision: number }): Promise<Record<string, unknown>> {
  const fn = Object.hasOwn(localDocker, "rollbackLocalDocker") ? (localDocker as Record<string, unknown>).rollbackLocalDocker : undefined;
  expect(fn, "rollbackLocalDocker export").toBeTypeOf("function");
  return (fn as (options: RollbackOptions) => Promise<Record<string, unknown>>)({
    projectPath: root, name: NAME, docker: fake.docker, healthTimeoutMs: 1, ...options });
}
const deploy = (extra: Partial<LocalDockerDeployOptions> = {}) =>
  deployLocalDocker({ projectPath: root, docker: fake.docker, healthTimeoutMs: 1, port: PORT, ...extra });
const managed = (port: number) => ({ port,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });
const runsOf = (revision: number) => fake.calls.filter((args) => args[0] === "run" && args.includes("--detach") && args.includes(NAMES.container(revision)));
const optionOf = (args: readonly string[], name: string) => args[args.indexOf(name) + 1];
const since = (mark: number) => fake.calls.slice(mark);
/** What a rollback refusal may run before it refuses: the read-only inspection of the target's image (labels and owner), nothing else. */
const onlyTargetImageInspected = (mark: number) => expect(since(mark).map((args) => args.slice(0, 2).join(" "))).toEqual(["image inspect"]);
/**
 * The scripted Docker as this machine's own deployment: the identity inspection the ownership proof (local-docker-proof.ts) reads
 * answers the image's built labels, owner included, as Docker does. The plain fake answers only the repository labels (no owner), so
 * a deployment driven by it is unproven. A scale or env change serves the live revision's image only when it is proven
 * (refuseUnprovenReuse), so the scale and changeEnv helpers below default to this runner.
 */
const ownedDocker = (): DockerRunner => async (args, options) => {
  const answer = await fake.docker(args, options);
  if (args[0] !== "image" || args[1] !== "inspect" || !args.some((arg) => arg.includes('"labels":{{json .Config.Labels}}')) || answer.code !== 0) return answer;
  const labels = fake.imageLabels.get(args.at(-1)!);
  return labels === undefined ? answer : { ...answer, stdout: JSON.stringify({ id: (JSON.parse(answer.stdout) as { id: string }).id, labels }) };
};
/** What a scale or env change refusal may run before it refuses: the read-only proof that the live revision is this machine's own
 * (its container and image identity) and the inspection of its image's labels, nothing else. */
const onlyLiveProofInspected = (mark: number, times = 1) => expect(since(mark).map((args) => args.slice(0, 2).join(" ")))
  .toEqual(Array.from({ length: times }, () => ["container inspect", "image inspect", "image inspect"]).flat());
const statuses = () => readLocalRecord(root, NAME)!.revisions.map((item) => [item.revision, item.status]);

const runOf = (revision: number) => runsOf(revision)[0]!;
describe("omega deploy --local-docker --memory and --cpus", () => {
  it("runArgs adds --memory and --cpus only when planned", async () => {
    const { runArgs } = await import("./local-docker.js");
    const plan = { container: "c", image: "i", port: 1, volume: "v", prefix: "omega", name: "n", revision: 1, env: {}, secrets: [] };
    const plain = runArgs(plan);
    expect(plain).not.toContain("--memory"); expect(plain).not.toContain("--cpus");
    const limited = runArgs({ ...plan, memory: "512m", cpus: 1.5 } as typeof plan);
    expect(optionOf(limited, "--memory")).toBe("512m"); expect(optionOf(limited, "--cpus")).toBe("1.5");
    // Only the two flags are added: everything else is byte-identical.
    expect(limited.filter((arg, index) => !(["--memory", "--cpus"].includes(arg) || ["--memory", "--cpus"].includes(limited[index - 1]!)))).toEqual(plain);
  });

  it("a deploy passes the limits to docker run and records them on the revision", async () => {
    await deploy({ memory: "512m", cpus: 0.5 } as Partial<LocalDockerDeployOptions>);
    expect(optionOf(runOf(1), "--memory")).toBe("512m"); expect(optionOf(runOf(1), "--cpus")).toBe("0.5");
    expect(readLocalRecord(root, NAME)!.revisions[0]).toMatchObject({ revision: 1, resources: { memory: "512m", cpus: 0.5 } });
  });

  it("without the flags the docker run arguments carry no limit and the record has no resources", async () => {
    await deploy();
    expect(runOf(1)).not.toContain("--memory"); expect(runOf(1)).not.toContain("--cpus");
    expect(Object.hasOwn(readLocalRecord(root, NAME)!.revisions[0]!, "resources")).toBe(false);
  });

  it("a later redeploy keeps the recorded limits, and a new value replaces them", async () => {
    await deploy({ memory: "1g", cpus: 2 } as Partial<LocalDockerDeployOptions>);
    await deploy();
    expect(optionOf(runOf(2), "--memory")).toBe("1g"); expect(optionOf(runOf(2), "--cpus")).toBe("2");
    expect(readLocalRecord(root, NAME)!.revisions.at(-1)).toMatchObject({ revision: 2, resources: { memory: "1g", cpus: 2 } });
    await deploy({ memory: "256m" } as Partial<LocalDockerDeployOptions>);
    expect(optionOf(runOf(3), "--memory")).toBe("256m"); expect(optionOf(runOf(3), "--cpus")).toBe("2");
  });

  it("a rollback reuses the limits recorded on the revision it serves", async () => {
    await deploy({ memory: "512m" } as Partial<LocalDockerDeployOptions>);
    await deploy({ memory: "2g", cpus: 4 } as Partial<LocalDockerDeployOptions>);
    await rollback({ revision: 1, port: PORT });
    const last = fake.calls.filter((args) => args[0] === "run" && args.includes("--detach")).at(-1)!;
    // The rollback is a new revision (3) serving revision 1's image with revision 1's limits.
    expect(last).toContain(NAMES.container(3));
    expect(optionOf(last, "--memory")).toBe("512m"); expect(last).not.toContain("--cpus");
  });

  it("a revision that never went live does not change the deployment's limits", async () => {
    await deploy({ memory: "1g" } as Partial<LocalDockerDeployOptions>);
    fake.fail(2);
    await expect(deploy({ memory: "64m" } as Partial<LocalDockerDeployOptions>)).rejects.toThrow("Revision 1 is serving again.");
    await deploy();
    expect(optionOf(runOf(3), "--memory")).toBe("1g");
  });

  it("an invalid --memory or --cpus is refused before docker runs", async () => {
    for (const memory of ["", "0", "0m", "-1g", "512", "1.5g", "12 m", "1gb", "m", "9".repeat(30) + "m", "512m;rm", 512 as unknown as string]) {
      await expect(deploy({ memory } as Partial<LocalDockerDeployOptions>)).rejects.toThrow(LocalDeployError);
      await expect(deploy({ memory } as Partial<LocalDockerDeployOptions>)).rejects.toThrow("--memory must be");
    }
    for (const cpus of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1001, "1" as unknown as number]) {
      await expect(deploy({ cpus } as Partial<LocalDockerDeployOptions>)).rejects.toThrow("--cpus must be");
    }
    expect(fake.calls).toEqual([]);
    expect(readLocalRecord(root, NAME)).toBeUndefined();
  });

  it("accepts the sizes docker accepts: a whole number with b, k, m or g", async () => {
    for (const memory of ["6m", "512m", "2g", "100000k", "4194304b", "1G", "64M"]) {
      const before = fake.calls.length;
      await deploy({ memory } as Partial<LocalDockerDeployOptions>);
      expect(optionOf(fake.calls.slice(before).find((args) => args[0] === "run" && args.includes("--detach"))!, "--memory")).toBe(memory);
    }
  });

  it("--image-uri and a rollback refuse the limits before docker runs", async () => {
    await expect(deployLocalDocker({ projectPath: root, docker: fake.docker, name: NAME, memory: "1g",
      imageUri: `acme/app@sha256:${"a".repeat(64)}` } as LocalDockerDeployOptions)).rejects.toThrow("--image-uri cannot use memory");
    await expect(deployLocalDocker({ projectPath: root, docker: fake.docker, name: NAME, cpus: 1,
      imageUri: `acme/app@sha256:${"a".repeat(64)}` } as LocalDockerDeployOptions)).rejects.toThrow("--image-uri cannot use cpus");
    expect(fake.calls).toEqual([]);
    await deploy(); await deploy();
    await expect(rollback({ revision: 1, memory: "1g" } as never)).rejects.toThrow("A rollback cannot use memory");
    await expect(rollback({ revision: 1, cpus: 1 } as never)).rejects.toThrow("A rollback cannot use cpus");
  });

  it("a corrupt recorded limit fails closed on the next redeploy", async () => {
    const { writeLocalRecord } = await import("./local-record.js");
    await deploy({ memory: "1g" } as Partial<LocalDockerDeployOptions>);
    const record = readLocalRecord(root, NAME)!;
    writeLocalRecord(root, { ...record, revisions: record.revisions.map((item) => ({ ...item, resources: { memory: "lots" } })) } as never);
    await expect(deploy()).rejects.toThrow("Invalid resource limits in the local deployment record.");
  });
});

/** scaleLocalDocker and localDockerSizes, looked up at call time so the tests-only commit fails by assertion, not at collection. */
function exported<T>(name: string): T {
  const fn = Object.hasOwn(localDocker, name) ? (localDocker as Record<string, unknown>)[name] : undefined;
  expect(fn, `${name} export`).toBeTypeOf("function");
  return fn as T;
}
const scale = (options: Record<string, unknown>) =>
  exported<(options: Record<string, unknown>) => Promise<Record<string, unknown>>>("scaleLocalDocker")({ projectPath: root, name: NAME, docker: ownedDocker(), healthTimeoutMs: 1, ...options });
const sizes = (options: Record<string, unknown> = {}) =>
  exported<(options: Record<string, unknown>) => Promise<Record<string, unknown>>>("localDockerSizes")({ projectRoot: root, name: NAME, docker: fake.docker, ...options });
const builds = () => fake.calls.filter((args) => args[0] === "build");
/** The Dockerfile of each build, read while its context exists (the deployer removes the context after the build). */
const dockerfiles: string[] = [];
const dockerfileOf = (args: readonly string[]) => dockerfiles[builds().indexOf(args as string[])]!;
function recordDockerfiles(): void {
  const inner = fake.docker;
  fake.docker = (async (args: readonly string[], options?: unknown) => {
    if (args[0] === "build") dockerfiles.push(readFileSync(path.join(args.at(-1)!, "Dockerfile"), "utf8"));
    return (inner as (args: readonly string[], options?: unknown) => Promise<DockerResult>)(args, options);
  }) as DockerRunner;
}

describe("omega deploy scale and sizes --local-docker", () => {
  it("SCALE-LOCAL-RESOURCES-NEW-REVISION: a new revision from the live image, relabelled, with the new limits recorded", async () => {
    dockerfiles.length = 0;
    recordDockerfiles();
    await deploy({ memory: "512m", cpus: 1 } as Partial<LocalDockerDeployOptions>);
    const live = readLocalRecord(root, NAME)!.revisions[0]!;
    // A project change after the deploy is not picked up: scale serves the live revision's image, nothing is bundled.
    writeFileSync(path.join(root, "entries", "greet.ts"), "export const changed = true;\n");
    const mark = fake.calls.length, built = builds().length;
    const done = await scale({ memory: "1g", port: PORT });
    expect(done).toMatchObject({ name: NAME, revision: 2, previousRevision: 1 });
    const relabel = builds().slice(built);
    expect(relabel).toHaveLength(1);
    expect(dockerfileOf(relabel[0]!).split("\n")[0]).toBe(`FROM ${live.image}`);
    expect(fake.imageLabels.get(NAMES.image(2))).toMatchObject({ [LABELS.revision]: "2", [LABELS.bundle]: live.bundleSha256, [LABELS.name]: NAME, [LABELS.prefix]: PREFIX });
    expect(optionOf(runOf(2), "--memory")).toBe("1g"); expect(optionOf(runOf(2), "--cpus")).toBe("1");
    expect(since(mark).some((args) => args[0] === "stop" && args.at(-1) === NAMES.container(1))).toBe(true);
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(2);
    expect(record.revisions.find((item) => item.revision === 2)).toMatchObject({ status: "live", image: NAMES.image(2), bundleSha256: live.bundleSha256,
      contentSha256: live.contentSha256, resources: { memory: "1g", cpus: 1 } });
    expect(record.revisions.find((item) => item.revision === 1)).toMatchObject({ status: "replaced", resources: { memory: "512m", cpus: 1 } });
    // Both revisions keep labels that match their records: a rollback either way passes the image check.
    // Each rollback records a new revision: r3 serves r1's image, r4 r2's.
    await rollback({ revision: 1, port: PORT });
    expect(readLocalRecord(root, NAME)!.current).toBe(3);
    await rollback({ revision: 2, port: PORT });
    expect(readLocalRecord(root, NAME)!.current).toBe(4);
    expect(optionOf(fake.calls.filter((args) => args[0] === "run" && args.includes("--detach")).at(-1)!, "--memory")).toBe("1g");
  });

  it("refuses before Docker runs: no deployment, no limit given, an invalid limit, or build-only options", async () => {
    await expect(scale({ memory: "1g" })).rejects.toThrow("has no live revision to scale");
    await deploy();
    const mark = fake.calls.length;
    await expect(scale({})).rejects.toThrow("needs --memory or --cpus");
    await expect(scale({ memory: "lots" })).rejects.toThrow("--memory must be");
    await expect(scale({ cpus: 0 })).rejects.toThrow("--cpus must be");
    for (const key of ["runtimeImage", "rebuildRuntime", "drainTimeoutS", "imageUri"]) {
      await expect(scale({ memory: "1g", [key]: key === "drainTimeoutS" ? 5 : key === "rebuildRuntime" ? true : "x" })).rejects.toThrow(`A scale cannot use ${key}`);
    }
    expect(since(mark)).toEqual([]);
    expect(readLocalRecord(root, NAME)!.current).toBe(1);
  });

  it("a scaled revision that fails health restores the live revision and keeps its limits", async () => {
    await deploy({ memory: "512m" } as Partial<LocalDockerDeployOptions>);
    fake.fail(2);
    await expect(scale({ memory: "64m", port: PORT })).rejects.toThrow("Revision 1 is serving again.");
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(1);
    expect(record.revisions.find((item) => item.revision === 2)).toMatchObject({ status: "failed" });
    expect(fake.containers.get(NAMES.container(1))?.running).toBe(true);
  });

  it("SIZES-LOCAL: the Docker host's CPUs and memory, and the live revision's limits", async () => {
    expect(await sizes()).toEqual({ host: { cpus: 8, memoryBytes: 16777216000 }, deployment: null });
    await deploy({ memory: "512m", cpus: 0.5 } as Partial<LocalDockerDeployOptions>);
    expect(await sizes()).toEqual({ host: { cpus: 8, memoryBytes: 16777216000 }, deployment: { name: NAME, revision: 1, memory: "512m", cpus: 0.5 } });
    await deploy({ memory: "1g" } as Partial<LocalDockerDeployOptions>);
    expect(await sizes()).toMatchObject({ deployment: { revision: 2, memory: "1g", cpus: 0.5 } });
    expect(fake.calls.filter((args) => args[0] === "info")).toEqual([["info", "--format", "{{.NCPU}}\t{{.MemTotal}}"], ["info", "--format", "{{.NCPU}}\t{{.MemTotal}}"], ["info", "--format", "{{.NCPU}}\t{{.MemTotal}}"]]);
  });
});

/** changeLocalDockerEnv, looked up at call time so the tests-only commit fails by assertion, not at collection. */
const changeEnv = (options: Record<string, unknown>) =>
  exported<(options: Record<string, unknown>) => Promise<Record<string, unknown>>>("changeLocalDockerEnv")({ projectPath: root, name: NAME, docker: ownedDocker(), healthTimeoutMs: 1, port: PORT, ...options });
const SECRET_VALUE = "very-secret-value-42";

describe("omega deploy env set and unset --local-docker", () => {
  it("ENV-LOCAL-SET-NEW-REVISION serves a new revision from the live image with the change applied, and the old one stays rollback-able", async () => {
    dockerfiles.length = 0;
    recordDockerfiles();
    await deploy({ env: { A: "1", B: "2" }, secrets: { S: SECRET_VALUE } });
    const live = readLocalRecord(root, NAME)!.revisions[0]!;
    const built = builds().length;
    const done = await changeEnv({ set: { A: "9", C: "3" }, secrets: { S: SECRET_VALUE } });
    expect(done).toMatchObject({ name: NAME, revision: 2, previousRevision: 1 });
    // Nothing is rebuilt: one relabel FROM the live revision's image.
    expect(builds().slice(built)).toHaveLength(1);
    expect(dockerfileOf(builds().slice(built)[0]!).split("\n")[0]).toBe(`FROM ${live.image}`);
    const run = runOf(2);
    expect(run).toEqual(expect.arrayContaining(["A=9", "B=2", "C=3"]));
    expect(run).not.toContain("A=1");
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(2);
    expect(record.revisions.find((item) => item.revision === 2)).toMatchObject({ status: "live", bundleSha256: live.bundleSha256,
      environment: { env: { A: "9", B: "2", C: "3" }, secrets: ["S"] } });
    expect(record.revisions.find((item) => item.revision === 1)).toMatchObject({ status: "replaced", environment: { env: { A: "1", B: "2" }, secrets: ["S"] } });
    await rollback({ revision: 1, port: PORT, secrets: { S: SECRET_VALUE } });
    // The rollback records a new revision (3) serving revision 1's image.
    expect(readLocalRecord(root, NAME)!.current).toBe(3);
  });

  it("ENV-LOCAL-SET-RECORDS-NEW-ENV records exactly the new environment: the live settings with the change, and the re-supplied secret names", async () => {
    await deploy({ env: { A: "1", B: "2" }, secrets: { S: SECRET_VALUE } });
    await changeEnv({ set: { C: "3" }, unset: ["A"], secrets: { S: SECRET_VALUE } });
    expect(readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 2)!.environment).toEqual({ env: { B: "2", C: "3" }, secrets: ["S"] });
    await changeEnv({ set: { D: "4" }, secrets: { S: SECRET_VALUE } });
    expect(readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 3)!.environment).toEqual({ env: { B: "2", C: "3", D: "4" }, secrets: ["S"] });
  });

  it("ENV-LOCAL-UNSET drops a setting from the new revision and keeps the rest", async () => {
    await deploy({ env: { A: "1", B: "2" } });
    await changeEnv({ unset: ["B"] });
    expect(runOf(2)).toContain("A=1");
    expect(runOf(2).some((arg) => arg.startsWith("B="))).toBe(false);
    expect(readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 2)).toMatchObject({ environment: { env: { A: "1" }, secrets: [] } });
  });

  it("ENV-LOCAL-SECRET-NOT-ON-ARGV puts no secret value in any docker argument", async () => {
    await deploy({ env: { A: "1" }, secrets: { S: SECRET_VALUE } });
    await changeEnv({ set: { A: "2" }, secrets: { S: SECRET_VALUE } });
    expect(JSON.stringify(fake.calls)).not.toContain(SECRET_VALUE);
    expect(runOf(2)).toContain("S");
    expect(readFileSync(path.join(root, ".omega", "deploy", "local", NAME, "deployment.json"), "utf8")).not.toContain(SECRET_VALUE);
  });

  it("ENV-LOCAL-SECRET-MUST-BE-RESUPPLIED refuses before Docker runs, naming the missing secret and never a value", async () => {
    await deploy({ env: { A: "1" }, secrets: { S: SECRET_VALUE, T: "other-secret" } });
    const mark = fake.calls.length;
    const error = await changeEnv({ set: { A: "2" }, secrets: { S: SECRET_VALUE } }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalDeployError);
    expect((error as Error).message).toContain("T");
    expect((error as Error).message).not.toContain(SECRET_VALUE);
    onlyLiveProofInspected(mark);
    // A recorded secret name cannot be set with a value; it must come from --secret.
    await expect(changeEnv({ set: { S: "plain" }, secrets: { S: SECRET_VALUE, T: "other-secret" } })).rejects.toThrow("supply it with --secret S, never as NAME=value");
    onlyLiveProofInspected(mark, 2);
  });

  it("ENV-LOCAL-NOT-RECORDED-REFUSED refuses a live revision deployed before environments were recorded", async () => {
    const { writeLocalRecord } = await import("./local-record.js");
    await deploy({ env: { A: "1" } });
    const record = readLocalRecord(root, NAME)!;
    // Signed here, as a revision written by this machine before environments were recorded: the refusal is about the missing environment, not the proof.
    const { withSecretsMac } = await import("./local-revision-mac.js");
    writeLocalRecord(root, { ...record, revisions: record.revisions.map(({ environment: _gone, ...item }) => withSecretsMac(item as never, root, NAME)) } as never);
    const mark = fake.calls.length;
    await expect(changeEnv({ set: { A: "2" } })).rejects.toThrow("redeploy once with omega deploy --local-docker, then env set works");
    onlyLiveProofInspected(mark);
  });

  it("ENV-LOCAL-RESERVED-REFUSED refuses the deployment's own variables before Docker runs", async () => {
    await deploy();
    const mark = fake.calls.length;
    for (const name of ["OMEGA_SERVE_TOKEN", "OMEGA_REVISION_CONTROL_DIGEST"]) {
      await expect(changeEnv({ set: { [name]: "x" } })).rejects.toThrow(/reserved|set by the deployment itself/i);
      await expect(changeEnv({ unset: [name] })).rejects.toThrow(/reserved|set by the deployment itself/i);
      await expect(changeEnv({ secrets: { [name]: "x" }, set: { A: "1" } })).rejects.toThrow(/reserved|set by the deployment itself/i);
    }
    expect(since(mark)).toEqual([]);
  });

  it("refuses a change with nothing to change, no deployment, and a stopped deployment before Docker runs", async () => {
    await expect(changeEnv({ set: { A: "1" } })).rejects.toThrow("has no live revision");
    await deploy({ env: { A: "1" } });
    await expect(changeEnv({})).rejects.toThrow(/nothing to change|set or unset/i);
  });
});

describe("omega deploy scale --local-docker keeps the recorded environment", () => {
  it("SCALE-KEEPS-RECORDED-ENV serves the new revision with the live settings and secret names, recorded as such", async () => {
    await deploy({ env: { A: "1", B: "2" }, secrets: { S: SECRET_VALUE } });
    await scale({ memory: "1g", port: PORT, secrets: { S: SECRET_VALUE } });
    expect(runOf(2)).toEqual(expect.arrayContaining(["A=1", "B=2", "S"]));
    expect(JSON.stringify(fake.calls)).not.toContain(SECRET_VALUE);
    expect(readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 2)!.environment).toEqual({ env: { A: "1", B: "2" }, secrets: ["S"] });
  });
  it("SCALE-REFUSES-MISSING-SECRETS refuses before Docker runs, naming the secret and never a value", async () => {
    await deploy({ env: { A: "1" }, secrets: { S: SECRET_VALUE, T: "other-secret" } });
    const mark = fake.calls.length;
    const error = await scale({ memory: "1g", secrets: { S: SECRET_VALUE } }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalDeployError);
    expect((error as Error).message).toContain("T");
    expect((error as Error).message).not.toContain(SECRET_VALUE);
    onlyLiveProofInspected(mark);
  });
});

const recordFileOf = () => path.join(root, ".omega", "deploy", "local", NAME, "deployment.json");
const stripEnvironment = async (revision: number) => {
  const { writeLocalRecord } = await import("./local-record.js");
  const record = readLocalRecord(root, NAME)!;
  const { withSecretsMac } = await import("./local-revision-mac.js");
  // Re-signed as this machine would have signed a revision written before environments were recorded (its MAC binds the record as written).
  writeLocalRecord(root, { ...record, revisions: record.revisions.map((item) => (item.revision === revision ? withSecretsMac((({ environment: _gone, ...rest }) => rest)(item) as never, root, NAME) : item)) } as never);
};
const envOfRevision = (revision: number) => readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === revision)!.environment;

describe("a rollback serves the chosen revision's recorded environment", () => {
  it("ROLLBACK-KEEPS-CHOSEN-ENV serves n with n's recorded settings and secret names, and n's record keeps its environment exactly", async () => {
    await deploy({ env: { A: "1", B: "2" }, secrets: { S: SECRET_VALUE } });
    await deploy({ env: { C: "3" } });
    const before = envOfRevision(1);
    await rollback({ revision: 1, port: PORT, secrets: { S: SECRET_VALUE } });
    const run = runsOf(1).at(-1)!;
    expect(run).toEqual(expect.arrayContaining(["A=1", "B=2", "S"]));
    expect(run.some((arg) => arg.startsWith("C="))).toBe(false);
    expect(JSON.stringify(fake.calls)).not.toContain(SECRET_VALUE);
    expect(envOfRevision(1)).toEqual(before);
    expect(before).toEqual({ env: { A: "1", B: "2" }, secrets: ["S"] });
  });
  it("ROLLBACK-REFUSES-MISSING-SECRETS refuses after only its image is inspected, naming only the missing names", async () => {
    await deploy({ env: { A: "1" }, secrets: { S: SECRET_VALUE, T: "other-secret" } });
    await deploy({});
    const mark = fake.calls.length;
    const error = await rollback({ revision: 1, port: PORT, secrets: { S: SECRET_VALUE } }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalDeployError);
    expect((error as Error).message).toContain("T");
    expect((error as Error).message).not.toContain("S,");
    expect((error as Error).message).not.toContain(SECRET_VALUE);
    onlyTargetImageInspected(mark);
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
  });
  it("ROLLBACK-NEVER-OVERWRITES-RECORDED-ENV serves n with its recorded settings and keeps n's record exactly", async () => {
    await deploy({ env: { A: "1" } });
    await deploy({ env: { B: "2" } });
    await rollback({ revision: 1, port: PORT });
    // The rollback's new revision (3) runs revision 1's settings.
    expect(runsOf(3).at(-1)!.some((arg) => arg.startsWith("B="))).toBe(false);
    expect(runsOf(3).at(-1)).toContain("A=1");
    expect(envOfRevision(1)).toEqual({ env: { A: "1" }, secrets: [] });
  });
  it("ROLLBACK-UNRECORDED-WARNS rolls back a revision with no recorded environment as before, with one warning line", async () => {
    await deploy({ env: { A: "1" } });
    await deploy({ env: { B: "2" } });
    await stripEnvironment(1);
    const lines: string[] = [];
    await rollback({ revision: 1, port: PORT, env: { Z: "9" }, log: (line: string) => lines.push(line) });
    expect(runsOf(3).at(-1)).toContain("Z=9");
    expect(lines.filter((line) => line.includes("settings were not recorded"))).toHaveLength(1);
  });
});

describe("a rollback says what it serves, and the record is never looser than 0600", () => {
  it("ROLLBACK-ENV-REFUSED-WHEN-RECORDED refuses --env for a revision whose settings are recorded, after only its image is inspected, and names the way to change them", async () => {
    await deploy({ env: { A: "1" } });
    await deploy({ env: { B: "2" } });
    const mark = fake.calls.length;
    await expect(rollback({ revision: 1, port: PORT, env: { Z: "9" } })).rejects.toThrow("omega deploy env set --local-docker");
    onlyTargetImageInspected(mark);
  });
  it("ENV-RECORD-DISJOINT refuses a recorded environment that names one variable as both a setting and a secret", async () => {
    await deploy({ env: { A: "1" }, secrets: { S: SECRET_VALUE } });
    await deploy({ env: { B: "2" } });
    const { writeLocalRecord } = await import("./local-record.js");
    const record = readLocalRecord(root, NAME)!;
    writeLocalRecord(root, { ...record, revisions: record.revisions.map((item) => (item.revision === 1 ? { ...item, environment: { env: { A: "1", S: "x" }, secrets: ["S"] } } : item)) } as never);
    await expect(rollback({ revision: 1, port: PORT, secrets: { S: SECRET_VALUE } })).rejects.toThrow("recorded environment of revision 1 is malformed");
  });
  it("RECORD-TMP-NEVER-LOOSER replaces a stale temporary file instead of writing through it (a symlink there never receives the record)", async () => {
    await deploy({ env: { A: "1" } });
    const victim = path.join(root, "victim.txt");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, `${recordFileOf()}.tmp`);
    await changeEnv({ set: { A: "2" } });
    expect(readFileSync(victim, "utf8")).toBe("untouched");
    expect(lstatSync(recordFileOf()).isFile()).toBe(true);
    expect(statSync(recordFileOf()).mode & 0o777).toBe(0o600);
  });
});

describe("omega deploy scale --local-docker environment checks", () => {
  it("SCALE-SETTING-SECRET-CLASH-REFUSED refuses a name that is both a setting and a secret, before Docker, like env set", async () => {
    await deploy({ env: { A: "1" }, secrets: { S: SECRET_VALUE } });
    const mark = fake.calls.length;
    await expect(scale({ memory: "1g", port: PORT, secrets: { S: SECRET_VALUE, A: "x" } })).rejects.toThrow("A is both a setting and a secret; unset it first or drop --secret A.");
    onlyLiveProofInspected(mark);
  });
  it("SCALE-UNRECORDED-WARNS prints one line for a revision with no recorded environment, and still scales", async () => {
    await deploy({ env: { A: "1" } });
    await stripEnvironment(1);
    const lines: string[] = [];
    await scale({ memory: "1g", port: PORT, log: (line: string) => lines.push(line) });
    expect(lines.filter((line) => line === "revision 1 recorded no environment (deployed before this version); the new revision runs with only the settings given now")).toHaveLength(1);
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
  });
});

describe("omega deploy env set and unset --local-docker hygiene", () => {
  it("ENV-SET-UNSET-SAME-NAME-REFUSED refuses a name in both set and unset before Docker runs", async () => {
    await deploy({ env: { A: "1" } });
    const mark = fake.calls.length;
    await expect(changeEnv({ set: { A: "2" }, unset: ["A"] })).rejects.toThrow(/A.*both set and unset/);
    expect(since(mark)).toEqual([]);
  });
  it("ENV-UNSET-UNKNOWN-REFUSED refuses an unset of a name that is neither a recorded setting nor a recorded secret, naming it", async () => {
    await deploy({ env: { A: "1" }, secrets: { S: SECRET_VALUE } });
    const mark = fake.calls.length;
    await expect(changeEnv({ unset: ["NOPE"], secrets: { S: SECRET_VALUE } })).rejects.toThrow("NOPE");
    onlyLiveProofInspected(mark);
    await changeEnv({ unset: ["S"] });
    expect(envOfRevision(2)).toEqual({ env: { A: "1" }, secrets: [] });
  });
  it("ENV-RECORD-NAMES-VALIDATED refuses a recorded name that is not a valid name, so env list never prints it", async () => {
    const { localDockerEnv } = await import("./local-docker-env.js");
    await deploy({ env: { A: "1" } });
    const file = recordFileOf(), record = JSON.parse(readFileSync(file, "utf8"));
    record.revisions[0].environment = { env: { "A\u001b[31m": "1" }, secrets: [] };
    writeFileSync(file, JSON.stringify(record));
    await expect(localDockerEnv({ projectRoot: root, name: NAME })).rejects.toThrow(/malformed/);
    record.revisions[0].environment = { env: {}, secrets: ["bad\nname"] };
    writeFileSync(file, JSON.stringify(record));
    await expect(localDockerEnv({ projectRoot: root, name: NAME })).rejects.toThrow(/malformed/);
  });
  it("ENV-SET-MANAGED-KEEPS-AUTHORITY keeps record.managed and a control credential for the new revision", async () => {
    await deploy(managed(PORT));
    await changeEnv({ set: { A: "2" }, ...managed(PORT + 1) });
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(2);
    expect(record.managed).toBeDefined();
    expect(record.managed!.receipt.runtime.revision).toBe(2);
    expect(existsSync(controlCredentialFileOf(root, NAME, 2))).toBe(true);
    expect(envOfRevision(2)).toMatchObject({ env: { A: "2" } });
  });
  it("RECORD-FILE-0600 writes the record 0600 even when a stale temporary file with looser rights is in the way", async () => {
    await deploy({ env: { A: "1" } });
    expect(statSync(recordFileOf()).mode & 0o777).toBe(0o600);
    writeFileSync(`${recordFileOf()}.tmp`, "stale");
    chmodSync(`${recordFileOf()}.tmp`, 0o644);
    await changeEnv({ set: { A: "2" } });
    expect(statSync(recordFileOf()).mode & 0o777).toBe(0o600);
  });
});

describe("a rollback names the limits it serves when they differ from the live revision's", () => {
  const rolledBack = async (revision: number) => {
    const lines: string[] = [];
    const done = await rollback({ revision, port: PORT, log: (line: string) => lines.push(line) });
    return { done, progress: lines.filter((line) => line.startsWith(`Rolling back to revision ${revision}:`) || line.startsWith(`Rolling forward to revision ${revision}:`)) };
  };
  it("ROLLBACK-LIMITS-MEMORY-DROPPED names the memory limit the target serves and the one the live revision had", async () => {
    await deploy();
    await scale({ memory: "768m", port: PORT });
    const { done, progress } = await rolledBack(1);
    expect(progress).toEqual([`Rolling back to revision 1: revision 3 serves its recorded image ${NAMES.image(1)} and its recorded limits (memory: no limit, was 768m on r2)`]);
    expect(done.limitChanges).toEqual([{ limit: "memory", serves: null, was: "768m", wasRevision: 2 }]);
    expect(done.limits).toEqual({ memory: null, cpus: null });
    // The rollback still serves revision 1's own limits: none.
    expect(runsOf(3).at(-1)).not.toContain("--memory");
  });
  it("ROLLBACK-LIMITS-CPUS names a cpus change, and both limits when both differ", async () => {
    await deploy({ cpus: 1 } as Partial<LocalDockerDeployOptions>);
    await scale({ cpus: 1.5, port: PORT });
    const first = await rolledBack(1);
    expect(first.progress).toEqual([`Rolling back to revision 1: revision 3 serves its recorded image ${NAMES.image(1)} and its recorded limits (cpus: 1, was 1.5 on r2)`]);
    expect(first.done.limitChanges).toEqual([{ limit: "cpus", serves: 1, was: 1.5, wasRevision: 2 }]);
    await deploy({ memory: "512m", cpus: 2 } as Partial<LocalDockerDeployOptions>);
    const second = await rolledBack(1);
    expect(second.progress).toEqual([`Rolling back to revision 1: revision 5 serves its recorded image ${NAMES.image(1)} and its recorded limits (memory: no limit, was 512m on r4; cpus: 1, was 2 on r4)`]);
    expect(second.done.limitChanges).toEqual([{ limit: "memory", serves: null, was: "512m", wasRevision: 4 }, { limit: "cpus", serves: 1, was: 2, wasRevision: 4 }]);
  });
  it("ROLLBACK-LIMITS-EQUAL keeps the progress line unchanged and reports no change when the limits are the same", async () => {
    await deploy({ memory: "512m" } as Partial<LocalDockerDeployOptions>);
    await deploy();
    const { done, progress } = await rolledBack(1);
    expect(progress).toEqual([`Rolling back to revision 1: revision 3 serves its recorded image ${NAMES.image(1)}`]);
    expect(Object.hasOwn(done, "limitChanges")).toBe(false);
  });
});

describe("a scale reports the limits it serves and the ones it changed", () => {
  it("SCALE-LIMITS-BEFORE-AFTER names each limit the scale changed, with the live revision's value, and the full set the new revision serves", async () => {
    await deploy();
    const first = await scale({ memory: "768m", port: PORT });
    expect(first.limits).toEqual({ memory: "768m", cpus: null });
    expect(first.limitChanges).toEqual([{ limit: "memory", serves: "768m", was: null, wasRevision: 1 }]);
    const second = await scale({ cpus: 1.5, port: PORT });
    expect(second.limits).toEqual({ memory: "768m", cpus: 1.5 });
    expect(second.limitChanges).toEqual([{ limit: "cpus", serves: 1.5, was: null, wasRevision: 2 }]);
    // A scale to the limit already served changes nothing: no change is reported, and the set is still named.
    const same = await scale({ cpus: 1.5, port: PORT });
    expect(same.limits).toEqual({ memory: "768m", cpus: 1.5 });
    expect(Object.hasOwn(same, "limitChanges")).toBe(false);
  });
});

// A refusal for secrets that must be supplied again names the missing names, says why, and prints one command that supplies
// every recorded secret; --secret NAME reads a value from the environment, so the command carries names and never a value.
describe("a refusal for missing secrets prints the exact command to run", () => {
  const SUPPLIED_VALUE = "supplied-secret-value-7";
  const neverAValue = (message: string) => { for (const value of [SECRET_VALUE, SUPPLIED_VALUE, "other-secret"]) expect(message).not.toContain(value); };
  it("ROLLBACK-SECRETS-COMMAND names the two missing secrets, not the supplied one, and prints the rollback that supplies all three", async () => {
    await deploy({ env: { A: "1" }, secrets: { DB_PASSWORD: SECRET_VALUE, API_KEY: "other-secret", SUPPLIED_ONE: SUPPLIED_VALUE } });
    await deploy({});
    const mark = fake.calls.length;
    const error = await rollback({ revision: 1, port: PORT, secrets: { SUPPLIED_ONE: SUPPLIED_VALUE } }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalDeployError);
    expect((error as Error).message).toBe([
      `Revision 1 of ${NAME} needs its secrets again. Received SUPPLIED_ONE; still missing API_KEY, DB_PASSWORD (no kept value).`,
      "Export API_KEY and DB_PASSWORD in this shell first, then run:",
      `  omega deploy rollback 1 --local-docker --name ${NAME} --secret API_KEY --secret DB_PASSWORD --secret SUPPLIED_ONE`].join("\n"));
    neverAValue((error as Error).message);
    onlyTargetImageInspected(mark);
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
  });
  it("ROLLBACK-SECRETS-COMMAND-PREFIX names a non-default prefix in the command", async () => {
    await deploy({ prefix: "rbs-alt", secrets: { S: SECRET_VALUE } });
    await deploy({ prefix: "rbs-alt" });
    const mark = fake.calls.length;
    const error = await rollback({ revision: 1, port: PORT, prefix: "rbs-alt" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalDeployError);
    expect((error as Error).message).toBe([
      `Revision 1 of ${NAME} needs its secrets again. Received none; still missing S (no kept value).`,
      "Export S in this shell first, then run:",
      `  omega deploy rollback 1 --local-docker --name ${NAME} --prefix rbs-alt --secret S`].join("\n"));
    neverAValue((error as Error).message);
    onlyTargetImageInspected(mark);
  });
  it("SCALE-SECRETS-COMMAND prints the scale, with its limits, that supplies every recorded secret", async () => {
    await deploy({ env: { A: "1" }, secrets: { S: SECRET_VALUE, T: "other-secret" } });
    const mark = fake.calls.length;
    const error = await scale({ memory: "1g", cpus: 0.5, secrets: { S: SECRET_VALUE } }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalDeployError);
    expect((error as Error).message).toBe([
      `Scaling ${NAME} starts a new revision, which needs its secrets again. Received S; still missing T (no kept value).`,
      "Export T in this shell first, then run:",
      `  omega deploy scale --local-docker --name ${NAME} --memory 1g --cpus 0.5 --secret S --secret T`].join("\n"));
    neverAValue((error as Error).message);
    onlyLiveProofInspected(mark);
  });
  it("ENV-SECRETS-COMMAND prints the env set or unset that supplies every secret that stays", async () => {
    await deploy({ env: { A: "1", B: "two words" }, secrets: { S: SECRET_VALUE, T: "other-secret", U: SUPPLIED_VALUE } });
    const mark = fake.calls.length;
    const set = await changeEnv({ set: { A: "it's 2" }, secrets: { S: SECRET_VALUE } }).catch((caught: unknown) => caught);
    expect(set).toBeInstanceOf(LocalDeployError);
    expect((set as Error).message).toBe([
      `Changing the settings of ${NAME} starts a new revision, which needs its secrets again. Received S; still missing T, U (no kept value).`,
      "Export T and U in this shell first, then run:",
      `  omega deploy env set --local-docker --name ${NAME} 'A=it'\\''s 2' --secret S --secret T --secret U`].join("\n"));
    // An unset secret is dropped, so it is neither missing nor in the command. An env unset's --secret NAME drops NAME (round 11), so its
    // command names no --secret: the secrets that stay are read from the environment the export line sets.
    const unset = await changeEnv({ unset: ["B", "U"] }).catch((caught: unknown) => caught);
    expect((unset as Error).message).toBe([
      `Changing the settings of ${NAME} starts a new revision, which needs its secrets again. Received none; still missing S, T (no kept value).`,
      "Export S and T in this shell first, then run:",
      `  omega deploy env unset --local-docker --name ${NAME} B U`].join("\n"));
    for (const error of [set, unset]) neverAValue((error as Error).message);
    onlyLiveProofInspected(mark, 2);
  });
});

// The refusal's headline separates the recorded secrets this invocation supplied from the ones still missing.
describe("a refusal for missing secrets says which were received and which are still missing", () => {
  it("ROLLBACK-SECRETS-RECEIVED-MISSING: one of two supplied, the headline names it as received and the other as missing", async () => {
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE, API_KEY: "other-secret" } });
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE, API_KEY: "other-secret" } , env: { B: "2" } });
    const mark = fake.calls.length;
    const error = await rollback({ revision: 1, port: PORT, secrets: { DB_PASSWORD: SECRET_VALUE } }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalDeployError);
    expect((error as Error).message.split("\n")).toEqual([
      `Revision 1 of ${NAME} needs its secrets again. Received DB_PASSWORD; still missing API_KEY (no kept value).`,
      "Export API_KEY in this shell first, then run:",
      `  omega deploy rollback 1 --local-docker --name ${NAME} --secret API_KEY --secret DB_PASSWORD`]);
    for (const value of [SECRET_VALUE, "other-secret"]) expect((error as Error).message).not.toContain(value);
    onlyTargetImageInspected(mark);
  });
});

// A redeploy or env change whose new revision records fewer secret names than the live revision says so before it starts,
// by name only (from the record), and goes on: scripts keep working. The result lists the dropped names.
describe("a new revision that records fewer secrets than the live one warns before it starts", () => {
  const warningsOf = (lines: readonly string[]) => lines.filter((line) => line.startsWith("Warning:"));
  /**
   * The warning prints the names and the --secret command only when this Docker host proves the record is this machine's (the live
   * container and image both carry this project's owner label). The scripted image inspection answers the repository labels without
   * the owner, so this wraps it to answer what a built image carries: its Dockerfile labels, which hold the owner. Container
   * labels already come from the `docker run` arguments, owner included.
   */
  const ownedHere = (): DockerRunner => async (args, options) => {
    const answer = await fake.docker(args, options);
    if (args[0] !== "image" || args[1] !== "inspect" || !args.some((arg) => arg.includes('"labels":{{json .Config.Labels}}')) || answer.code !== 0) return answer;
    const labels = fake.imageLabels.get(args.at(-1)!);
    return labels === undefined ? answer : { ...answer, stdout: JSON.stringify({ id: (JSON.parse(answer.stdout) as { id: string }).id, labels }) };
  };
  it("DEPLOY-DROPPED-SECRET-WARNS names the dropped secret, both revisions and the flag that keeps it; the deploy goes on", async () => {
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE, API_KEY: "other-secret" } });
    const lines: string[] = [];
    const done = await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE }, docker: ownedHere(), log: (line) => { lines.push(line); } }) as unknown as Record<string, unknown>;
    expect(done).toMatchObject({ revision: 2, previousRevision: 1 });
    expect(done.droppedSecrets).toEqual(["API_KEY"]);
    const warning = "Warning: API_KEY was a secret of revision 1 and is not passed now; revision 2 will run without it. Pass --secret API_KEY to keep it.";
    expect(warningsOf(lines)).toEqual([warning]);
    // Before it starts: before the new revision's image is built, so before anything stops or runs.
    const building = lines.findIndex((line) => line.startsWith("Building "));
    expect(building).toBeGreaterThan(-1);
    expect(lines.indexOf(warning)).toBeLessThan(building);
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
    expect(readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 2)!.environment).toEqual({ env: {}, secrets: ["DB_PASSWORD"] });
    for (const value of [SECRET_VALUE, "other-secret"]) expect(`${lines.join("\n")}\n${JSON.stringify(done)}`).not.toContain(value);
  });
  it("DEPLOY-DROPPED-SECRETS-PLURAL names every dropped secret in one warning", async () => {
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE, API_KEY: "other-secret" } });
    const lines: string[] = [];
    const done = await deploy({ docker: ownedHere(), log: (line) => { lines.push(line); } }) as unknown as Record<string, unknown>;
    expect(done.droppedSecrets).toEqual(["API_KEY", "DB_PASSWORD"]);
    expect(warningsOf(lines)).toEqual(["Warning: API_KEY and DB_PASSWORD were secrets of revision 1 and are not passed now; revision 2 will run without them. " +
      "Pass --secret API_KEY --secret DB_PASSWORD to keep them."]);
  });
  it("DEPLOY-DROPPED-SECRET-WITHHELD: a record this host does not prove is its own (its image lacks the owner label) withholds the names and the --secret command", async () => {
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE, API_KEY: "other-secret" } });
    const lines: string[] = [];
    // The plain scripted Docker answers the image's repository labels without the owner: the live image is not proven this project's.
    const done = await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE }, log: (line) => { lines.push(line); } }) as unknown as Record<string, unknown>;
    expect(done).toMatchObject({ revision: 2, previousRevision: 1 });
    // Unproven, the result lists no names either: a caller would print them.
    expect(Object.hasOwn(done, "droppedSecrets")).toBe(false);
    const warning = "Warning: 1 recorded secret of revision 1 is not passed now; revision 2 will run without it. " +
      "Their names are withheld: revision 1 is not proven to be written on this machine. Pass --secret NAME for each one to keep.";
    expect(warningsOf(lines)).toEqual([warning]);
    const [line] = warningsOf(lines);
    expect(line).not.toContain("API_KEY");
    expect(line).not.toContain("--secret API_KEY");
    // The deploy goes on, and the warning is still before anything is built.
    expect(lines.indexOf(warning)).toBeLessThan(lines.findIndex((item) => item.startsWith("Building ")));
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
    expect(lines.join("\n")).not.toContain("--secret API_KEY");
    for (const value of [SECRET_VALUE, "other-secret"]) expect(`${lines.join("\n")}\n${JSON.stringify(done)}`).not.toContain(value);
    // The warning asked Docker (a read-only inspection of the live container) before deciding what to print.
    expect(fake.calls.filter((args) => args[0] === "container" && args[1] === "inspect" && args.some((arg) => arg.includes("{{json .Config.Labels}}"))).length).toBeGreaterThan(0);
  });
  it("DEPLOY-KEPT-SECRETS-NO-WARNING: every recorded secret passed again (or one more) prints no warning and lists nothing", async () => {
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE } });
    const lines: string[] = [];
    const done = await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE, API_KEY: "other-secret" }, log: (line) => { lines.push(line); } }) as unknown as Record<string, unknown>;
    expect(done).toMatchObject({ revision: 2 });
    expect(warningsOf(lines)).toEqual([]);
    expect(Object.hasOwn(done, "droppedSecrets")).toBe(false);
  });
  it("DEPLOY-DROPPED-SECRET-UNSIGNED: a live revision Docker proves this project's but whose secrets MAC does not verify withholds the names", async () => {
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE, API_KEY: "other-secret" } });
    const { writeLocalRecord } = await import("./local-record.js");
    // The record now names a secret this machine never wrote for revision 1 (as a cloned record could): its MAC no longer verifies.
    const record = readLocalRecord(root, NAME)!;
    writeLocalRecord(root, { ...record, revisions: record.revisions.map((item) => item.revision === 1
      ? { ...item, environment: { env: {}, secrets: ["API_KEY", "DB_PASSWORD", "PLANTED_CLOUD_KEY"] } } : item) } as never);
    const lines: string[] = [];
    const done = await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE }, docker: ownedHere(), log: (line) => { lines.push(line); } }) as unknown as Record<string, unknown>;
    expect(done).toMatchObject({ revision: 2, previousRevision: 1 });
    expect(Object.hasOwn(done, "droppedSecrets")).toBe(false);
    expect(warningsOf(lines)).toEqual(["Warning: 2 recorded secrets of revision 1 are not passed now; revision 2 will run without them. " +
      "Their names are withheld: revision 1 is not proven to be written on this machine. Pass --secret NAME for each one to keep."]);
    for (const name of ["API_KEY", "PLANTED_CLOUD_KEY"]) expect(lines.join("\n")).not.toContain(name);
  });
  it("ENV-UNSET-SECRET-WITHHELD: env unset of a secret of a revision this host does not prove withholds the name, and the result lists none", async () => {
    await deploy({ env: { A: "1" }, secrets: { S: SECRET_VALUE, T: "other-secret" } });
    const lines: string[] = [];
    // The plain scripted Docker (its image answers no owner label): revision 1 is not proven this machine's. An env change of an
    // unproven live revision is now refused outright (refuseUnprovenReuse), before any warning, name or new revision.
    const error = await changeEnv({ unset: ["T"], secrets: { S: SECRET_VALUE }, docker: fake.docker, log: (line: string) => { lines.push(line); } })
      .then(() => undefined, (caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(localDocker.LiveRevisionUnproven);
    expect((error as InstanceType<typeof localDocker.LiveRevisionUnproven>).revision).toBe(1);
    for (const text of ["T", SECRET_VALUE, "other-secret"]) expect((error as Error).message.split(/\W+/)).not.toContain(text);
    expect(warningsOf(lines)).toEqual([]);
    expect(lines.join("\n")).not.toContain("T was a secret");
    expect(readLocalRecord(root, NAME)!.current).toBe(1);
  });
  it("ENV-UNSET-SECRET-WARNS: env unset of a secret says the new revision runs without it; the result lists it", async () => {
    await deploy({ env: { A: "1" }, secrets: { S: SECRET_VALUE, T: "other-secret" } });
    const lines: string[] = [];
    const done = await changeEnv({ unset: ["T"], secrets: { S: SECRET_VALUE }, docker: ownedHere(), log: (line: string) => { lines.push(line); } });
    expect(done).toMatchObject({ revision: 2, previousRevision: 1, droppedSecrets: ["T"] });
    expect(warningsOf(lines)).toEqual(["Warning: T was a secret of revision 1 and is unset now; revision 2 will run without it."]);
    const set = await changeEnv({ set: { A: "2" }, secrets: { S: SECRET_VALUE }, log: (line: string) => { lines.push(line); } });
    expect(Object.hasOwn(set, "droppedSecrets")).toBe(false);
    expect(warningsOf(lines)).toHaveLength(1);
  });
});

// Each revision entry a deploy writes carries a secrets MAC (local-revision-mac.ts) made with the per-user key, and a revision whose
// MAC does not verify is UNPROVEN: its recorded names are never asked for, listed or printed. A record a cloned repository carries can
// name a non-live revision this machine never wrote; the first genuine deploy keeps it, and a genuine live revision then makes the Docker
// proof hold, so the Docker proof alone cannot vouch for it.
describe("recorded secret names are acted on only for a revision this machine signed", () => {
  const PLANTED = "PLANTED_CLOUD_KEY";
  const PLANTED_VALUE = "sentinel-planted-cloud-key-value";
  const entryOf = (revision: number) => readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === revision)!;
  const provenHere = async (revision: number) => (await import("./local-revision-mac.js")).revisionSecretsProven({ projectRoot: root, name: NAME, revision: entryOf(revision) });
  const rewrite = async (change: (item: Record<string, unknown>) => Record<string, unknown>, revision: number) => {
    const { writeLocalRecord } = await import("./local-record.js");
    const record = readLocalRecord(root, NAME)!;
    writeLocalRecord(root, { ...record, revisions: record.revisions.map((item) => item.revision === revision ? change({ ...item }) : item) } as never);
  };
  const failure = async (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a refusal"); }, (caught: unknown) => caught as Error);

  it("REVISION-MAC-WRITTEN: every entry a deploy, rollback, scale and env change writes carries a MAC that verifies", async () => {
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE } });
    await deploy({});
    expect(entryOf(1).secretsMac).toMatch(/^[0-9a-f]{64}$/);
    await rollback({ revision: 1, port: PORT, secrets: { DB_PASSWORD: SECRET_VALUE } });
    await scale({ memory: "1g", port: PORT, secrets: { DB_PASSWORD: SECRET_VALUE } });
    await changeEnv({ set: { A: "1" }, secrets: { DB_PASSWORD: SECRET_VALUE } });
    for (const revision of [1, 2, 3, 4]) expect(await provenHere(revision), `r${revision}`).toBe(true);
    expect(readFileSync(recordFileOf(), "utf8")).not.toContain(SECRET_VALUE);
  });

  it("REVISION-MAC-PLANTED: a planted unsigned non-live revision kept by a genuine deploy is refused on rollback without naming its secrets", async () => {
    const { writeLocalRecord } = await import("./local-record.js");
    const { LocalSecretsNeededError } = await import("./local-docker-secrets.js");
    const { createHash } = await import("node:crypto");
    const { realpathSync } = await import("node:fs");
    const bundle = "d".repeat(64);
    // The clone's record: nothing live, and a replaced r1 that names a secret of the host. Docker even holds an r1 image with every label.
    writeLocalRecord(root, { schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: PORT, volume: NAMES.volume, studio: false, current: null,
      revisions: [{ revision: 1, image: NAMES.image(1), container: NAMES.container(1), createdAt: "2026-01-01T00:00:00.000Z", status: "replaced",
        bundleSha256: bundle, contentSha256: bundle, environment: { env: {}, secrets: [PLANTED] } }] } as never);
    fake.images.add(NAMES.image(1));
    fake.imageLabels.set(NAMES.image(1), { [LABELS.bundle]: bundle, [LABELS.revision]: "1", [LABELS.name]: NAME, [LABELS.prefix]: PREFIX,
      [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex") });
    await deploy({});
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
    expect(await provenHere(2)).toBe(true);
    expect(await provenHere(1)).toBe(false);
    // Supplied by the caller itself (--secret PLANTED typed by the user) the name is the caller's own choice: that rollback is not refused
    // for secrets. Only the unsupplied case is the attack: the CLI never fills an unproven revision's names from the environment.
    for (const secrets of [{} as Record<string, string>]) {
      const mark = fake.calls.length;
      const error = await failure(rollback({ revision: 1, port: PORT, secrets }));
      // An unsigned target is now refused outright, whatever its secret names (LiveRevisionUnproven, not a request for secrets).
      expect(error).toBeInstanceOf(localDocker.LiveRevisionUnproven);
      expect(error).not.toBeInstanceOf(LocalSecretsNeededError);
      const refusal = error as InstanceType<typeof localDocker.LiveRevisionUnproven>;
      expect(refusal.revision).toBe(1);
      // The record's name is never listed (and never a value).
      expect(refusal.message).not.toContain(PLANTED);
      expect(refusal.message).not.toContain(PLANTED_VALUE);
      expect(refusal.message).toContain("cannot be verified as written on this machine");
      onlyTargetImageInspected(mark);
      expect(JSON.stringify(fake.calls)).not.toContain(PLANTED_VALUE);
    }
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
    const own = await rollback({ revision: 1, port: PORT, secrets: { [PLANTED]: PLANTED_VALUE } }).then(() => undefined, (error: unknown) => error);
    expect(own).not.toBeInstanceOf(LocalSecretsNeededError);
    // Even with every secret supplied by the caller, an unsigned revision's recorded settings never run.
    expect(own).toBeInstanceOf(localDocker.LiveRevisionUnproven);
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
  });

  it("REVISION-MAC-EDITED: a signed revision that gained a name afterwards is unproven for rollback, scale and env set", async () => {
    const { LocalSecretsNeededError } = await import("./local-docker-secrets.js");
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE } });
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE } });
    const plant = (item: Record<string, unknown>) => ({ ...item, environment: { env: {}, secrets: ["DB_PASSWORD", PLANTED] } });
    await rewrite(plant, 1);
    await rewrite(plant, 2);
    const refusals = [
      [await failure(rollback({ revision: 1, port: PORT, secrets: { DB_PASSWORD: SECRET_VALUE } })), 1],
      [await failure(scale({ memory: "1g", port: PORT, secrets: { DB_PASSWORD: SECRET_VALUE } })), 2],
      [await failure(changeEnv({ set: { A: "1" }, secrets: { DB_PASSWORD: SECRET_VALUE } })), 2]
    ] as const;
    for (const [error, revision] of refusals) {
      // An edited (unproven) entry is now refused outright before any secret is asked for (LiveRevisionUnproven).
      expect(error).toBeInstanceOf(localDocker.LiveRevisionUnproven);
      expect(error).not.toBeInstanceOf(LocalSecretsNeededError);
      const refusal = error as InstanceType<typeof localDocker.LiveRevisionUnproven>;
      expect(refusal.revision).toBe(revision);
      expect(refusal.message).not.toContain(PLANTED);
      expect(refusal.message).not.toContain(SECRET_VALUE);
    }
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
  });

  it("REVISION-MAC-PROVEN-REFUSAL: a proven refusal carries its revision and is not marked unproven", async () => {
    const { LocalSecretsNeededError } = await import("./local-docker-secrets.js");
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE } });
    for (const [error, revision] of [[await failure(scale({ memory: "1g", port: PORT })), 1], [await failure(changeEnv({ set: { A: "1" } })), 1]] as const) {
      expect(error).toBeInstanceOf(LocalSecretsNeededError);
      expect((error as InstanceType<typeof LocalSecretsNeededError>).invocation.recordNotProven).toBeUndefined();
      expect((error as InstanceType<typeof LocalSecretsNeededError>).revision).toBe(revision);
      expect(error.message).toContain("still missing DB_PASSWORD");
    }
  });

  it("ROLLBACK-OWNER-LABEL: a target image without this project's owner label is refused before its secrets are asked for", async () => {
    const { LocalSecretsNeededError } = await import("./local-docker-secrets.js");
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE } });
    await deploy({});
    const { [LABELS.owner]: _owner, ...labels } = fake.imageLabels.get(NAMES.image(1))!;
    fake.imageLabels.set(NAMES.image(1), labels);
    const mark = fake.calls.length;
    const error = await failure(rollback({ revision: 1, port: PORT }));
    expect(error).toBeInstanceOf(LocalDeployError);
    expect(error).not.toBeInstanceOf(LocalSecretsNeededError);
    expect(error.message).toContain("owner label");
    expect(error.message).not.toContain("DB_PASSWORD");
    onlyTargetImageInspected(mark);
    // Another project's owner is refused the same way.
    fake.imageLabels.set(NAMES.image(1), { ...labels, [LABELS.owner]: "0".repeat(64) });
    expect(await failure(rollback({ revision: 1, port: PORT }))).not.toBeInstanceOf(LocalSecretsNeededError);
  });

  it("ROLLBACK-FOREIGN-IMAGE-NAME: a record naming an image outside the deployment's own is refused before Docker or secrets", async () => {
    const { LocalSecretsNeededError } = await import("./local-docker-secrets.js");
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE } });
    await deploy({});
    await rewrite((item) => ({ ...item, image: "attacker/thing:latest" }), 1);
    const mark = fake.calls.length;
    const error = await failure(rollback({ revision: 1, port: PORT }));
    expect(error).toBeInstanceOf(LocalDeployError);
    expect(error).not.toBeInstanceOf(LocalSecretsNeededError);
    expect(error.message).toContain("is not this deployment's");
    expect(error.message).not.toContain("DB_PASSWORD");
    expect(since(mark)).toEqual([]);
  });

  it("ROTATE-UNPROVEN: serving the live revision again (rotate-token) never lists the names of an unproven live revision", async () => {
    await deploy({ secrets: { DB_PASSWORD: SECRET_VALUE } });
    await rewrite((item) => ({ ...item, environment: { env: {}, secrets: ["DB_PASSWORD", PLANTED] } }), 1);
    const error = await failure(localDocker.rollbackLocked({ projectPath: root, name: NAME, revision: 1, docker: fake.docker, healthTimeoutMs: 1, port: PORT,
      secrets: { DB_PASSWORD: SECRET_VALUE } }, root, NAME, true));
    expect(error).toBeInstanceOf(LocalDeployError);
    expect(error.message).toContain("cannot be verified as written on this machine");
    expect(error.message).not.toContain(PLANTED);
    expect(error.message).not.toContain(SECRET_VALUE);
    // That it is never re-signed when served again is in local-docker-rotate-token.test.ts (ROTATE-TOKEN-NEVER-SIGNS-UNPROVEN).
  });
});
