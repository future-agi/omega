// `omega deploy --local-docker --release-command`: a one-off command runs in the new revision's image after the build and before
// any candidate container starts; a failure stops the deploy and the live revision keeps serving. Scripted Docker and HTTP (the
// stateful double of local-docker-resources.test.ts); the deploy orchestration and the record are real.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import * as buildLog from "./local-docker-buildlog.js";
import { ReleaseCommandFailed } from "./local-docker-release.js";
import { changeLocalDockerEnv, deployLocalDocker, rollbackLocalDocker, scaleLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import * as localRecord from "./local-record.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, LocalDeployError, localNames, readLocalRecord, recordDirectory } from "./local-record.js";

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
      // The image's labels as built (its owner label included), as Docker reports them: a recorded release command re-runs only when the
      // live revision's Docker proof holds (recordedReleaseProvenHere).
      return result(JSON.stringify({ id: imageId(tag), labels: { ...imageLabels.get(tag), [LABELS.prefix]: PREFIX, [LABELS.name]: NAME },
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
        // `.Image` is the id of the image the container runs: its revision's image (the Docker proof compares them).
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
    docker: controlExecFake().wrap(docker), calls, containers, images, imageLabels,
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

/** The release run on top of the scripted Docker: its exit code and output, whether the deployment network exists, and a hang until `docker kill`. */
function releaseDocker(base: ReturnType<typeof fakeDocker>) {
  const order: string[][] = [];
  const releases: Array<{ args: string[]; env: Readonly<Record<string, string>> | undefined }> = [];
  const script = { code: 0, lines: [] as string[], hang: false, network: false };
  let wake: (() => void) | undefined;
  const docker: DockerRunner = async (args, options) => {
    order.push([...args]);
    if (args[0] === "network" && args[1] === "inspect") return script.network ? { ...OK, stdout: "net" } : { code: 1, stdout: "", stderr: "Error: No such network" };
    if (args[0] === "kill") { wake?.(); return OK; }
    if (args[0] === "run" && args.includes("--name") && args[args.indexOf("--name") + 1]!.endsWith("-release")) {
      releases.push({ args: [...args], env: options?.env });
      for (const line of script.lines) options?.onLine?.(line);
      if (script.hang) { await new Promise<void>((resolve) => { wake = resolve; }); return { code: 137, stdout: "", stderr: "" }; }
      return { ...OK, code: script.code };
    }
    return base.docker(args, options);
  };
  return { docker, order, releases, script };
}

let temporary: string;
let root: string;
let fake: ReturnType<typeof fakeDocker>;
let docker: ReturnType<typeof releaseDocker>;
async function freshProject(): Promise<void> {
  await rm(root, { recursive: true, force: true });
  await cp(FIXTURE, root, { recursive: true });
  fake = fakeDocker();
  docker = releaseDocker(fake);
}
beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-local-release-"));
  root = path.join(temporary, "project");
  await freshProject();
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

const deploy = (extra: Record<string, unknown> = {}, log?: (line: string) => void) =>
  deployLocalDocker({ projectPath: root, docker: docker.docker, healthTimeoutMs: 1, port: PORT, ...(log === undefined ? {} : { log }), ...extra } as LocalDockerDeployOptions);
const RELEASE = NAMES.container(1) + "-release";
const isCandidate = (revision: number) => (args: readonly string[]) => args[0] === "run" && args.includes("--detach") && args.includes(NAMES.container(revision));
const optionOf = (args: readonly string[], name: string) => args[args.indexOf(name) + 1];
/** Every docker call, with temporary paths replaced, so two deploys of the same project compare call by call. */
const normalized = (calls: readonly string[][]) => calls.map((args) => args.map((arg) => arg.startsWith(tmpdir()) ? "<tmp>" : arg));

describe("omega deploy --local-docker --release-command", () => {
  it("runs the command once in the new image with the deploy's settings by value, secrets by name, its limits, and no volume or port", async () => {
    await deploy({ releaseCommand: "node migrate.js", env: { WALK_COLOR: "blue" }, secrets: { DB_PASSWORD: "s3cret-value" }, memory: "512m", cpus: 0.5 });
    expect(docker.releases).toHaveLength(1);
    const { args, env } = docker.releases[0]!;
    expect(args).toEqual(["run", "--rm", "--name", RELEASE, "--memory", "512m", "--cpus", "0.5", "--env", "WALK_COLOR=blue", "--env", "DB_PASSWORD",
      "--workdir", "/srv/omega/app", "--entrypoint", "sh", NAMES.image(1), "-c", "exec 2>&1; node migrate.js"]);
    for (const flag of ["--volume", "--mount", "--publish", "--detach", "--network"]) expect(args).not.toContain(flag);
    expect(env).toMatchObject({ DB_PASSWORD: "s3cret-value" });
  });

  it("RELEASE-WORKDIR: runs the command in the project's directory in the image, so a project-relative path such as scripts/migrate.mjs resolves", async () => {
    await deploy({ releaseCommand: "node scripts/migrate.mjs" });
    expect(docker.releases).toHaveLength(1);
    const { args } = docker.releases[0]!;
    expect(optionOf(args, "--workdir")).toBe("/srv/omega/app");
    // The working directory is a docker run option: it comes before the image, and the command text is the one given.
    expect(args.indexOf("--workdir")).toBeLessThan(args.indexOf(NAMES.image(1)));
    expect(args.slice(-2)).toEqual(["-c", "exec 2>&1; node scripts/migrate.mjs"]);
  });

  it("joins the deployment network when it exists", async () => {
    docker.script.network = true;
    await deploy({ releaseCommand: "node migrate.js" });
    expect(docker.releases).toHaveLength(1);
    expect(optionOf(docker.releases[0]?.args ?? [], "--network")).toBe(NAMES.network);
  });

  it("runs after the image is built and before the candidate starts, and exit 0 continues the deploy", async () => {
    const deployed = await deploy({ releaseCommand: "true" });
    const at = docker.order.findIndex((args) => args.includes(RELEASE));
    expect(at).toBeGreaterThan(docker.order.findIndex((args) => args[0] === "build" && args.includes(NAMES.image(1))));
    expect(at).toBeLessThan(docker.order.findIndex(isCandidate(1)));
    expect(deployed).toMatchObject({ revision: 1, release: { exitCode: 0 } });
    expect((deployed as { release?: { seconds: number } }).release?.seconds).toBeGreaterThanOrEqual(0);
    expect(readLocalRecord(root, NAME)!.revisions.map((item) => [item.revision, item.status])).toEqual([[1, "live"]]);
  });

  it("a non-zero exit stops the deploy with the last 20 output lines, starts nothing, records the revision as failed, and the live revision keeps serving", async () => {
    await deploy();
    docker.script.code = 3;
    docker.script.lines = Array.from({ length: 25 }, (_, index) => `migration line ${index + 1}`);
    const mark = docker.order.length;
    const failure = await deploy({ releaseCommand: "node migrate.js" }).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalDeployError);
    expect((failure as LocalDeployError).message).toBe("Release command failed (exit 3) for revision 2; revision 1 keeps serving.");
    expect((failure as ReleaseCommandFailed).release).toEqual({ name: NAME, revision: 2, image: NAMES.image(2), exitCode: 3, timeoutS: 300, command: "node migrate.js", output: docker.script.lines.slice(-20), recorded: null, seconds: expect.any(Number) });
    const after = docker.order.slice(mark);
    expect(after.some(isCandidate(2))).toBe(false);
    expect(after.some((args) => args[0] === "stop")).toBe(false);
    expect(fake.containers.get(NAMES.container(1))?.running).toBe(true);
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(1);
    expect(record.revisions.map((item) => [item.revision, item.status, item.failure])).toEqual([[1, "live", undefined], [2, "failed", "release command exit 3"]]);
    expect(fake.images.has(NAMES.image(2))).toBe(true);
    // The failed revision's entry is signed like every entry a deploy writes (local-revision-mac.ts).
    const { revisionSecretsProven } = await import("./local-revision-mac.js");
    expect(record.revisions.map((item) => revisionSecretsProven({ projectRoot: root, name: NAME, revision: item }))).toEqual([true, true]);
  });

  it("a command past its timeout is killed and stops the deploy", async () => {
    docker.script.hang = true;
    const failure = await deploy({ releaseCommand: "sleep 999", releaseTimeoutS: 1 }).then(() => undefined, (error: unknown) => error);
    expect(docker.order).toContainEqual(["kill", RELEASE]);
    expect((failure as Error).message).toBe("Release command timed out after 1 s (it printed nothing) for revision 1; no earlier revision was serving.");
    expect(docker.order.some(isCandidate(1))).toBe(false);
    expect(readLocalRecord(root, NAME)!.revisions.map((item) => [item.revision, item.status, item.failure])).toEqual([[1, "failed", "release command timed out"]]);
    expect((failure as ReleaseCommandFailed).release).toMatchObject({ exitCode: null, timeoutS: 1 });
  }, 10_000);

  it("a command past its timeout that printed says only its limit in the failure line; its output is kept for the block below it", async () => {
    docker.script.hang = true;
    docker.script.lines = ["warming the cache"];
    const failure = await deploy({ releaseCommand: "sleep 999", releaseTimeoutS: 1 }).then(() => undefined, (error: unknown) => error);
    expect((failure as Error).message).toBe("Release command timed out after 1 s for revision 1; no earlier revision was serving.");
    expect((failure as ReleaseCommandFailed).release).toMatchObject({ exitCode: null, timeoutS: 1, output: ["warming the cache"] });
  }, 10_000);

  it("a deploy without the command makes the same docker calls as before", async () => {
    await deploy();
    const plain = normalized(docker.order);
    expect(plain.some((args) => args.some((arg) => arg.endsWith("-release")) || args[0] === "kill" || (args[0] === "network" && args[1] === "inspect"))).toBe(false);
    await freshProject();
    await deploy({ releaseCommand: "true" });
    expect(normalized(docker.order).filter((args) => !args.includes(RELEASE) && !(args[0] === "network" && args[1] === "inspect"))).toEqual(plain);
  });

  it("refuses a release timeout outside 1..3600, a timeout without a command, and an empty command before docker runs", async () => {
    for (const releaseTimeoutS of [0, 3601, 1.5, -1]) {
      await expect(deploy({ releaseCommand: "true", releaseTimeoutS })).rejects.toThrow("--release-timeout must be a whole number of seconds from 1 to 3600.");
    }
    await expect(deploy({ releaseTimeoutS: 60 })).rejects.toThrow("--release-timeout needs --release-command; no release command is recorded.");
    await expect(deploy({ releaseCommand: "  " })).rejects.toThrow("--release-command needs a command to run.");
    expect(docker.order).toEqual([]);
  });

  it("a secret value never reaches an argument, the progress or the failure; the output is streamed into the progress masked", async () => {
    docker.script.code = 1;
    docker.script.lines = ["connecting with s3cret-value", "refused"];
    const lines: string[] = [];
    const failure = await deploy({ releaseCommand: "node migrate.js", secrets: { DB_PASSWORD: "s3cret-value" } }, (line) => lines.push(line))
      .then(() => undefined, (error: unknown) => error) as ReleaseCommandFailed;
    expect(docker.order.flat().some((arg) => arg.includes("s3cret-value"))).toBe(false);
    expect(lines.some((line) => line.includes("s3cret-value"))).toBe(false);
    expect(lines.filter((line) => line.startsWith("| "))).toEqual(["| connecting with [redacted]", "| refused"]);
    expect(`${failure.message}\n${failure.release.output.join("\n")}`).not.toContain("s3cret-value");
    expect(failure.logs).toBeUndefined();
    expect(failure.release.output).toEqual(["connecting with [redacted]", "refused"]);
  });

  it("a release command's output is masked as a failed revision's is: the deploy's own values from 4 characters, longest first, then every known secret shape", async () => {
    // Synthetic values only: a shape the command prints on its own, and two short values, one starting the other.
    const SHAPED = `sk-${"fake".repeat(6)}`;
    docker.script.code = 1;
    docker.script.lines = [`key ${SHAPED}`, "pin ab12cd3 and s3cr6t", "refused"];
    const failure = await deploy({ releaseCommand: "node migrate.js", secrets: { PIN_PREFIX: "ab12", PIN: "ab12cd3", SHORT: "s3cr6t" } })
      .then(() => undefined, (error: unknown) => error) as ReleaseCommandFailed;
    expect(failure).toBeInstanceOf(ReleaseCommandFailed);
    expect(failure.release.output).toEqual(["key [redacted]", "pin [redacted] and [redacted]", "refused"]);
    const kept = readFileSync(path.join(recordDirectory(root, NAME), `release-r${failure.release.revision}.log`), "utf8");
    for (const text of [kept, failure.message]) for (const value of [SHAPED, "s3cr6t", "cd3"]) expect(text).not.toContain(value);
  });
});

describe("the release command's output streams into the progress as it runs", () => {
  const STREAM_CAP = 500;
  const capLine = `| … (more in omega deploy logs --local-docker --name ${NAME} --release)`;

  it("each line goes to the progress as it arrives, between the running and the finished lines, as `| <line>`", async () => {
    docker.script.lines = ["migrating", "warn: slow", "done"];
    const lines: string[] = [];
    // A line is streamed before docker returns: the progress has it while the command still runs.
    const seen: string[][] = [];
    const base = docker.docker;
    const watching: DockerRunner = async (args, options) => base(args, options?.onLine === undefined ? options
      : { ...options, onLine: (line) => { options.onLine!(line); seen.push([...lines]); } });
    await deployLocalDocker({ projectPath: root, docker: watching, healthTimeoutMs: 1, port: PORT, log: (line) => lines.push(line), releaseCommand: "sh migrate.sh" } as LocalDockerDeployOptions);
    const running = lines.findIndex((line) => line.startsWith("Running the release command in revision 1's image"));
    const finished = lines.findIndex((line) => line.startsWith("The release command finished in"));
    expect(running).toBeGreaterThanOrEqual(0);
    expect(lines.slice(running + 1, finished)).toEqual(["| migrating", "| warn: slow", "| done"]);
    expect(seen.map((progress) => progress.filter((line) => line.startsWith("| ")))).toEqual([["| migrating"], ["| migrating", "| warn: slow"], ["| migrating", "| warn: slow", "| done"]]);
  });

  it("the streamed line is the masked line the release log keeps, never the raw one", async () => {
    const SHAPED = `sk-${"fake".repeat(6)}`;
    docker.script.lines = ["using s3cr3t-walk-value", `key ${SHAPED}`, "ok"];
    const lines: string[] = [];
    await deploy({ releaseCommand: "node migrate.js", secrets: { DB_PASSWORD: "s3cr3t-walk-value" } }, (line) => lines.push(line));
    const streamed = lines.filter((line) => line.startsWith("| ")).map((line) => line.slice(2));
    expect(streamed).toEqual(["using [redacted]", "key [redacted]", "ok"]);
    const kept = readFileSync(path.join(recordDirectory(root, NAME), "release-r1.log"), "utf8").split("\n");
    expect(kept.slice(0, 3)).toEqual(streamed);
    expect(lines.join("\n")).not.toContain("s3cr3t-walk-value");
    expect(lines.join("\n")).not.toContain(SHAPED);
  });

  it(`streams at most ${STREAM_CAP} lines a run, then one line naming where the rest is; the release log keeps every line`, async () => {
    docker.script.lines = Array.from({ length: 800 }, (_, index) => String(index + 1));
    const lines: string[] = [];
    await deploy({ releaseCommand: "seq 1 800" }, (line) => lines.push(line));
    const streamed = lines.filter((line) => line.startsWith("| "));
    expect(streamed).toHaveLength(STREAM_CAP + 1);
    expect(streamed.slice(0, STREAM_CAP)).toEqual(docker.script.lines.slice(0, STREAM_CAP).map((line) => `| ${line}`));
    expect(streamed.at(-1)).toBe(capLine);
    const kept = readFileSync(path.join(recordDirectory(root, NAME), "release-r1.log"), "utf8").split("\n");
    expect(kept.slice(0, 800)).toEqual(docker.script.lines);
  });

  it("the cap is per run: the next run streams again from its first line", async () => {
    docker.script.lines = Array.from({ length: 600 }, (_, index) => String(index + 1));
    await deploy({ releaseCommand: "seq 1 600" }, () => undefined);
    docker.script.lines = ["second run"];
    const lines: string[] = [];
    await deploy({}, (line) => lines.push(line));
    expect(lines.filter((line) => line.startsWith("| "))).toEqual(["| second run"]);
  });

  it("a failure after streamed output says so on the error, so the caller does not repeat it; its last lines are still kept on it", async () => {
    docker.script.code = 3;
    docker.script.lines = ["using [redacted]"];
    const failure = await deploy({ releaseCommand: "exit 3" }, () => undefined).then(() => undefined, (error: unknown) => error) as ReleaseCommandFailed;
    expect(failure).toBeInstanceOf(ReleaseCommandFailed);
    expect(failure.release).toMatchObject({ exitCode: 3, output: ["using [redacted]"], streamed: true });
  });

  it("without a progress log (--json) nothing is streamed and the error says the output was not shown", async () => {
    docker.script.code = 3;
    docker.script.lines = ["one", "two"];
    const failure = await deploy({ releaseCommand: "exit 3" }).then(() => undefined, (error: unknown) => error) as ReleaseCommandFailed;
    expect(failure).toBeInstanceOf(ReleaseCommandFailed);
    expect(Object.hasOwn(failure.release, "streamed")).toBe(false);
    expect(failure.release.output).toEqual(["one", "two"]);
  });

  it("a failure that printed nothing is not told as streamed", async () => {
    docker.script.code = 3;
    docker.script.lines = [];
    const failure = await deploy({ releaseCommand: "exit 3" }, () => undefined).then(() => undefined, (error: unknown) => error) as ReleaseCommandFailed;
    expect(Object.hasOwn(failure.release, "streamed")).toBe(false);
  });

  it("env set streams the recorded command's output too", async () => {
    await deploy({ releaseCommand: "node migrate.js", env: { A: "1" } });
    docker.script.lines = ["migrating again"];
    const lines: string[] = [];
    await changeEnv({ set: { A: "2" } }, (line) => lines.push(line));
    const running = lines.findIndex((line) => line.startsWith("This re-runs the release command: node migrate.js"));
    expect(running).toBeGreaterThanOrEqual(0);
    expect(lines[running + 1]).toBe("| migrating again");
  });
});

/** A module export looked up at call time, so the tests-only commit fails by assertion, not at collection. */
function exported<T>(module: object, name: string): T {
  const fn = Object.hasOwn(module, name) ? (module as Record<string, unknown>)[name] : undefined;
  expect(fn, `${name} export`).toBeTypeOf("function");
  return fn as T;
}
const recordFile = () => path.join(recordDirectory(root, NAME), "deployment.json");
const changeEnv = (extra: Record<string, unknown>, log?: (line: string) => void) =>
  changeLocalDockerEnv({ projectPath: root, name: NAME, docker: docker.docker, healthTimeoutMs: 1, port: PORT, ...(log === undefined ? {} : { log }), ...extra } as never);
const scale = (extra: Record<string, unknown>) => scaleLocalDocker({ projectPath: root, name: NAME, docker: docker.docker, healthTimeoutMs: 1, port: PORT, ...extra } as never);
const releaseOfRevision = (revision: number) => docker.releases.find((item) => item.args.includes(`${NAMES.container(revision)}-release`));
const recordedRelease = () => {
  const record = readLocalRecord(root, NAME)! as unknown as Record<string, unknown>;
  return Object.hasOwn(record, "release") ? record.release as { command: string; timeoutS: number; recordedAt: string } : undefined;
};

describe("a local deployment remembers its release command", () => {
  it("a redeploy without the flag runs the recorded command again and says when it was recorded", async () => {
    await deploy({ releaseCommand: "node migrate.js", releaseTimeoutS: 60 });
    const recorded = recordedRelease();
    expect(recorded).toMatchObject({ command: "node migrate.js", timeoutS: 60 });
    expect(Number.isFinite(Date.parse(recorded!.recordedAt))).toBe(true);
    const lines: string[] = [];
    await deploy({}, (line) => lines.push(line));
    expect(docker.releases).toHaveLength(2);
    expect(releaseOfRevision(2)?.args.slice(-4)).toEqual(["sh", NAMES.image(2), "-c", "exec 2>&1; node migrate.js"]);
    expect(lines.filter((line) => line.startsWith("Running"))).toEqual([`Running the recorded release command (node migrate.js, recorded ${recorded!.recordedAt.slice(0, 10)}) in revision 2's image (up to 60 s)`]);
    expect(recordedRelease()).toEqual(recorded);
  });

  it("--no-release-command clears it, and the next deploy runs none", async () => {
    await deploy({ releaseCommand: "node migrate.js" });
    await deploy({ releaseCommand: null });
    expect(docker.releases).toHaveLength(1);
    expect(recordedRelease()).toBeUndefined();
    expect(readFileSync(recordFile(), "utf8")).not.toContain('"release"');
    await deploy();
    expect(docker.releases).toHaveLength(1);
  });

  it("env set runs it in the new revision's image with the new environment, before the candidate starts; scale does not run it", async () => {
    await deploy({ releaseCommand: "node migrate.js", env: { A: "1" }, secrets: { S: "s3cret-value" } });
    await changeEnv({ set: { A: "2" }, secrets: { S: "s3cret-value" } });
    const env = releaseOfRevision(2);
    expect(env?.args).toEqual(expect.arrayContaining(["--env", "A=2", "--env", "S", NAMES.image(2)]));
    expect(env?.args).not.toContain("A=1");
    expect(env?.env).toMatchObject({ S: "s3cret-value" });
    const at = docker.order.findIndex((args) => args.includes(`${NAMES.container(2)}-release`));
    expect(at).toBeGreaterThan(docker.order.findIndex((args) => args[0] === "build" && args.includes(NAMES.image(2))));
    expect(at).toBeLessThan(docker.order.findIndex(isCandidate(2)));
    await scale({ memory: "512m", secrets: { S: "s3cret-value" } });
    expect(releaseOfRevision(3)).toBeUndefined();
    expect(recordedRelease()).toMatchObject({ command: "node migrate.js" });
  });

  it("env set and env unset say in ONE line that they run the recorded command because the environment changed", async () => {
    await deploy({ releaseCommand: "node migrate.js --all-the-tables-and-then-some-more-words-past-sixty-chars", env: { A: "1", B: "2" } });
    for (const extra of [{ set: { A: "2" } }, { unset: ["B"] }]) {
      const lines: string[] = [];
      await changeEnv(extra, (line) => lines.push(line));
      const running = lines.filter((line) => /release command/i.test(line) && !line.startsWith("The release command finished"));
      expect(running).toEqual(["This re-runs the release command: node migrate.js --all-the-tables-and-then-some-more-words-pa…"]);
    }
  });

  it("env unset runs it too", async () => {
    await deploy({ releaseCommand: "node migrate.js", env: { A: "1", B: "2" } });
    await changeEnv({ unset: ["B"] });
    expect(releaseOfRevision(2)?.args).toEqual(expect.arrayContaining(["--env", "A=1"]));
    expect(releaseOfRevision(2)?.args).not.toContain("B=2");
  });

  it("a rollback does not run it and keeps it recorded", async () => {
    await deploy({ releaseCommand: "node migrate.js" });
    await deploy();
    expect(docker.releases).toHaveLength(2);
    await rollbackLocalDocker({ projectPath: root, name: NAME, revision: 1, docker: docker.docker, healthTimeoutMs: 1, port: PORT });
    // The rollback records a new revision (3) serving revision 1's image.
    expect(readLocalRecord(root, NAME)!.current).toBe(3);
    expect(docker.releases).toHaveLength(2);
    expect(recordedRelease()).toMatchObject({ command: "node migrate.js" });
  });

  it("a failing release command stops env set before the candidate, records the revision as failed, and the live revision keeps serving", async () => {
    await deploy({ releaseCommand: "node migrate.js", env: { A: "1" } });
    const recorded = recordedRelease();
    docker.script.code = 2;
    const mark = docker.order.length;
    await expect(changeEnv({ set: { A: "2" } })).rejects.toThrow("Release command failed (exit 2, it printed nothing) for revision 2; revision 1 keeps serving.");
    expect(docker.order.slice(mark).some(isCandidate(2))).toBe(false);
    expect(docker.order.slice(mark).some((args) => args[0] === "stop")).toBe(false);
    expect(fake.containers.get(NAMES.container(1))?.running).toBe(true);
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(1);
    expect(record.revisions.map((item) => [item.revision, item.status, item.failure])).toEqual([[1, "live", undefined], [2, "failed", "release command exit 2"]]);
    expect(recordedRelease()).toEqual(recorded);
  });

  it("keeps each run's output, exit code, revision and time beside the build logs, with secrets redacted; the newest is read by default", async () => {
    docker.script.lines = ["connecting with s3cret-value", "migrated 3 tables"];
    await deploy({ releaseCommand: "node migrate.js", secrets: { DB_PASSWORD: "s3cret-value" } });
    const read = exported<(options: { projectRoot: string; name: string; revision?: number }) => { revision: number; exitCode: number | null; timedOut: boolean; at: string; lines: string[] }>(buildLog, "readLocalReleaseLog");
    const first = read({ projectRoot: root, name: NAME });
    expect(first).toMatchObject({ revision: 1, exitCode: 0, timedOut: false, lines: ["connecting with [redacted]", "migrated 3 tables"] });
    expect(Number.isFinite(Date.parse(first.at))).toBe(true);
    expect(readFileSync(path.join(recordDirectory(root, NAME), "release-r1.log"), "utf8")).not.toContain("s3cret-value");
    docker.script.code = 4;
    docker.script.lines = ["schema is behind"];
    await expect(deploy({ secrets: { DB_PASSWORD: "s3cret-value" } })).rejects.toThrow("Release command failed (exit 4)");
    expect(read({ projectRoot: root, name: NAME })).toMatchObject({ revision: 2, exitCode: 4, timedOut: false, lines: ["schema is behind"] });
    expect(read({ projectRoot: root, name: NAME, revision: 1 })).toMatchObject({ revision: 1, exitCode: 0 });
    expect(() => read({ projectRoot: root, name: NAME, revision: 3 })).toThrow("No release command has run for revision 3 of serve-fixture here.");
  });

  it("an inherited or getter record field is ignored, and a malformed one is refused before docker runs", async () => {
    const recordRelease = exported<(record: unknown) => unknown>(localRecord, "recordRelease");
    const valid = { command: "node migrate.js", timeoutS: 60, recordedAt: "2026-11-01T00:00:00.000Z" };
    expect(recordRelease({ release: valid })).toEqual(valid);
    expect(recordRelease(Object.create({ release: valid }))).toBeUndefined();
    expect(recordRelease(Object.defineProperty({}, "release", { get: () => valid, enumerable: true }))).toBeUndefined();
    expect(() => recordRelease({ release: Object.create(valid) })).toThrow("Invalid release command in the local deployment record.");
    await deploy();
    const record = JSON.parse(readFileSync(recordFile(), "utf8")) as Record<string, unknown>;
    writeFileSync(recordFile(), JSON.stringify(record).replace(/^\{/, `{"__proto__":{"release":${JSON.stringify(valid)}},`));
    await deploy();
    expect(docker.releases).toHaveLength(0);
    for (const release of [{ ...valid, command: "" }, { ...valid, command: "x".repeat(4097) }, { ...valid, timeoutS: 0 }, { ...valid, timeoutS: 3601 }, { ...valid, recordedAt: "never" }, "node migrate.js"]) {
      expect(() => recordRelease({ release })).toThrow("Invalid release command in the local deployment record.");
      writeFileSync(recordFile(), JSON.stringify({ ...record, release }));
      const mark = docker.order.length;
      await expect(deploy()).rejects.toThrow("Invalid release command in the local deployment record.");
      expect(docker.order.slice(mark).some((args) => args[0] === "run" || args[0] === "stop")).toBe(false);
    }
  });

  it("refuses a command longer than 4096 characters, and clearing it together with a command", async () => {
    await expect(deploy({ releaseCommand: "x".repeat(4097) })).rejects.toThrow("--release-command is longer than 4096 characters.");
    await expect(deploy({ releaseCommand: null, releaseTimeoutS: 60 })).rejects.toThrow("--release-timeout needs --release-command.");
    expect(docker.order).toEqual([]);
  });

  it("a deployment that never set one writes no release field and makes no release call", async () => {
    await deploy({ env: { A: "1" } });
    await deploy({ env: { A: "1" }, memory: "256m" });
    await changeEnv({ set: { A: "2" } });
    await scale({ cpus: 1 });
    await rollbackLocalDocker({ projectPath: root, name: NAME, revision: 1, docker: docker.docker, healthTimeoutMs: 1, port: PORT });
    expect(readFileSync(recordFile(), "utf8")).not.toContain('"release"');
    expect(docker.order.some((args) => args.some((arg) => arg.endsWith("-release")) || (args[0] === "network" && args[1] === "inspect"))).toBe(false);
  });
});

describe("the release command's lines say the current truth", () => {
  it("--no-release-command says which command it cleared and that none ran, and the record names the revision that cleared it", async () => {
    await deploy({ releaseCommand: "node migrate.js" });
    const lines: string[] = [];
    await deploy({ releaseCommand: null }, (line) => lines.push(line));
    expect(lines).toContain("Cleared the recorded release command (was: node migrate.js); none ran.");
    expect(JSON.parse(readFileSync(recordFile(), "utf8")).releaseCleared).toEqual({ revision: 2 });
    await deploy({ releaseCommand: "node migrate.js" });
    expect(JSON.parse(readFileSync(recordFile(), "utf8")).releaseCleared).toBeUndefined();
  });

  it("the cleared command line masks the deploy's own secret values before it cuts the command, and the skipped line names no command", async () => {
    const value = "sentinel-release-value-5d1c";
    // Past the 60-character cut, so an unmasked value would be split by it and match no shape.
    const command = `node migrate.js --verbose --database main --password ${value}`;
    await deploy({ releaseCommand: command, secrets: { DB_PASSWORD: value }, env: { A: "1" } });
    const skipped: string[] = [];
    await changeEnv({ set: { A: "2" }, secrets: { DB_PASSWORD: value }, skipReleaseCommand: true }, (line) => skipped.push(line));
    const skipLine = skipped.find((line) => line.startsWith("Release command: skipped (--skip-release-command"));
    expect(skipLine).toBeDefined();
    const cleared: string[] = [];
    await deploy({ releaseCommand: null, secrets: { DB_PASSWORD: value } }, (line) => cleared.push(line));
    const clearLine = cleared.find((line) => line.startsWith("Cleared the recorded release command"));
    expect(clearLine).toBeDefined();
    // The skip line names no command at all (the reference page: "without the command text"), so no part of the value can reach it.
    expect(skipLine!).not.toContain(value.slice(0, 7));
    expect(skipLine!).not.toContain("migrate.js");
    // Cut unmasked, the cleared line would end in the value's first characters ("--password sentine…"); masked first, it ends in the mask.
    expect(clearLine!).not.toContain(value.slice(0, 7));
    expect(clearLine!).toContain("--password [redact");
  });

  it("--no-release-command with none recorded says nothing and writes no cleared field", async () => {
    await deploy();
    const lines: string[] = [];
    await deploy({ releaseCommand: null }, (line) => lines.push(line));
    expect(lines.some((line) => line.startsWith("Cleared the recorded release command"))).toBe(false);
    expect(readFileSync(recordFile(), "utf8")).not.toContain("releaseCleared");
  });

  it("a deploy's own failing command reports the recorded command it left unchanged, or that none is recorded", async () => {
    await deploy({ releaseCommand: "node migrate.js" });
    docker.script.code = 3;
    const own = await deploy({ releaseCommand: "node check.js" }).then(() => undefined, (error: unknown) => error);
    expect((own as ReleaseCommandFailed).release.recorded).toBe("node migrate.js");
    const repeated = await deploy().then(() => undefined, (error: unknown) => error);
    expect((repeated as ReleaseCommandFailed).release.recorded).toBeUndefined();
    await freshProject();
    docker.script.code = 3;
    const first = await deploy({ releaseCommand: "node check.js" }).then(() => undefined, (error: unknown) => error);
    expect((first as ReleaseCommandFailed).release.recorded).toBeNull();
  });

  it("a timed-out run keeps how long it ran and its limit, for the failure and logs --release", async () => {
    docker.script.hang = true;
    const failure = await deploy({ releaseCommand: "sleep 999", releaseTimeoutS: 1 }).then(() => undefined, (error: unknown) => error);
    expect(typeof (failure as ReleaseCommandFailed).release.seconds).toBe("number");
    const read = exported<(options: { projectRoot: string; name: string }) => Record<string, unknown>>(buildLog, "readLocalReleaseLog");
    expect(read({ projectRoot: root, name: NAME })).toMatchObject({ revision: 1, exitCode: null, timedOut: true, timeoutS: 1, lines: [] });
    expect(typeof read({ projectRoot: root, name: NAME }).seconds).toBe("number");
  }, 10_000);

  it("scale does not run the recorded command and says so; env set still runs it", async () => {
    await deploy({ releaseCommand: "node migrate.js" });
    const lines: string[] = [];
    await scale({ memory: "512m", log: (line: string) => lines.push(line) });
    expect(releaseOfRevision(2)).toBeUndefined();
    expect(lines).toContain("Release command not run (scale changes only limits).");
    expect(recordedRelease()).toMatchObject({ command: "node migrate.js" });
    await changeEnv({ set: { A: "2" } });
    expect(releaseOfRevision(3)).toBeDefined();
  });

  it("a rollback says it did not run the recorded command", async () => {
    await deploy({ releaseCommand: "node migrate.js" });
    await deploy();
    const lines: string[] = [];
    await rollbackLocalDocker({ projectPath: root, name: NAME, revision: 1, docker: docker.docker, healthTimeoutMs: 1, port: PORT, log: (line) => lines.push(line) });
    expect(lines).toContain("Release command not run on rollback.");
    expect(docker.releases).toHaveLength(2);
    // The rollback is a new revision (3), made after revision 1, recorded as a rollback to it.
    const back = readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 3)!;
    expect(back).toMatchObject({ imageOf: 1, change: "rollback" });
    expect(Date.parse(back.createdAt)).toBeGreaterThanOrEqual(Date.parse(readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 1)!.createdAt));
  });
});

describe("a kept release run says which command ran, so status names a run only beside that command", () => {
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  type Run = { revision: number; exitCode: number | null; commandSha256?: string };
  const keptFile = (revision: number) => path.join(recordDirectory(root, NAME), `release-r${revision}.log`);
  const writeKept = (revision: number, run: Record<string, unknown>) =>
    writeFileSync(keptFile(revision), `migrating\n${JSON.stringify({ release: { revision, exitCode: 0, timedOut: false, at: "2026-11-20T08:31:00.000Z", ...run } })}\n`, { mode: 0o600 });

  it("the kept log's trailer holds the sha-256 of the command that ran, not its text, and reading the log returns it", async () => {
    await deploy({ releaseCommand: "node migrate.js --tables 3" });
    const trailer = JSON.parse(readFileSync(keptFile(1), "utf8").trimEnd().split("\n").at(-1)!) as { release: Record<string, unknown> };
    expect(Object.hasOwn(trailer.release, "commandSha256")).toBe(true);
    expect(trailer.release.commandSha256).toBe(sha256("node migrate.js --tables 3"));
    expect(readFileSync(keptFile(1), "utf8")).not.toContain("node migrate.js --tables 3");
    const read = exported<(options: { projectRoot: string; name: string }) => Run>(buildLog, "readLocalReleaseLog");
    expect(read({ projectRoot: root, name: NAME })).toMatchObject({ revision: 1, exitCode: 0, commandSha256: sha256("node migrate.js --tables 3") });
  });

  it("reads the command's sha-256 as own data only: an old log without it, a malformed value or one nested under __proto__ is unknown", async () => {
    await deploy({ releaseCommand: "node migrate.js" });
    const read = exported<(options: { projectRoot: string; name: string; revision?: number }) => Run>(buildLog, "readLocalReleaseLog");
    writeKept(2, {});
    writeKept(3, { commandSha256: "not-a-sha" });
    writeFileSync(keptFile(4), `${JSON.stringify({ release: { revision: 4, exitCode: 0, timedOut: false, at: "2026-11-20T08:31:00.000Z" } }).slice(0, -2)},"__proto__":{"commandSha256":"${sha256("node migrate.js")}"}}}\n`, { mode: 0o600 });
    for (const revision of [2, 3, 4]) {
      const run = read({ projectRoot: root, name: NAME, revision });
      expect(run.revision).toBe(revision);
      expect(Object.hasOwn(run, "commandSha256")).toBe(false);
    }
  });

  it("the last run of a command is its newest kept run; a run of another command is skipped, and a newer run of unknown command means none is known", async () => {
    await deploy({ releaseCommand: "node migrate.js" });
    docker.script.code = 3;
    await expect(deploy({ releaseCommand: "exit 3" })).rejects.toThrow("Release command failed (exit 3, it printed nothing)");
    const lastRunOf = exported<(options: { projectRoot: string; name: string; command: string }) => Run | undefined>(buildLog, "readLastReleaseRunOf");
    expect(lastRunOf({ projectRoot: root, name: NAME, command: "node migrate.js" })).toMatchObject({ revision: 1, exitCode: 0 });
    expect(lastRunOf({ projectRoot: root, name: NAME, command: "exit 3" })).toMatchObject({ revision: 2, exitCode: 3 });
    expect(lastRunOf({ projectRoot: root, name: NAME, command: "node other.js" })).toBeUndefined();
    writeKept(3, {});
    expect(lastRunOf({ projectRoot: root, name: NAME, command: "node migrate.js" })).toBeUndefined();
  });
});

describe("release command round 4: one running line, the env rerun notice, --skip-release-command, a timeout alone", () => {
  const runningLines = (lines: readonly string[]) => lines.filter((line) => /release command/i.test(line) && !line.startsWith("| ") && !line.startsWith("The release command finished"));

  it("each deploy prints one line that the release command runs, given now or repeated from the record", async () => {
    const first: string[] = [], again: string[] = [];
    await deploy({ releaseCommand: "node migrate.js" }, (line) => first.push(line));
    expect(runningLines(first).filter((line) => line.startsWith("Running"))).toEqual(["Running the release command in revision 1's image (up to 300 s)"]);
    await deploy({}, (line) => again.push(line));
    expect(runningLines(again).filter((line) => line.startsWith("Running"))).toHaveLength(1);
    expect(again.filter((line) => line.includes("Running the recorded release command"))).toHaveLength(1);
  });

  it("a failure whose command printed nothing says so in its failure line, as `deploy logs --release` does, for a timeout and for an exit", async () => {
    docker.script.code = 3;
    const exit = await deploy({ releaseCommand: "exit 3" }).then(() => undefined, (error: unknown) => error) as ReleaseCommandFailed;
    expect(exit.message).toBe("Release command failed (exit 3, it printed nothing) for revision 1; no earlier revision was serving.");
    docker.script.code = 0; docker.script.hang = true;
    const timeout = await deploy({ releaseCommand: "sleep 999", releaseTimeoutS: 1 }).then(() => undefined, (error: unknown) => error) as ReleaseCommandFailed;
    expect(timeout.message).toBe("Release command timed out after 1 s (it printed nothing) for revision 2; no earlier revision was serving.");
    expect(exit.release.command).toBe("exit 3");
    expect(timeout.release.command).toBe("sleep 999");
  }, 10_000);

  it("a failed repeated run carries the recorded command it ran", async () => {
    await deploy({ releaseCommand: "node migrate.js", releaseTimeoutS: 60 });
    docker.script.code = 2;
    const failure = await deploy({}).then(() => undefined, (error: unknown) => error) as ReleaseCommandFailed;
    expect(failure.release).toMatchObject({ command: "node migrate.js", timeoutS: 60, exitCode: 2 });
  });

  it("env set and env unset with a recorded command say in one line `This re-runs the release command: <cmd 60>`", async () => {
    await deploy({ releaseCommand: "node migrate.js", env: { A: "1", B: "2" } });
    for (const extra of [{ set: { A: "2" } }, { unset: ["B"] }]) {
      const lines: string[] = [];
      await changeEnv(extra, (line) => lines.push(line));
      expect(runningLines(lines)).toEqual(["This re-runs the release command: node migrate.js"]);
    }
  });

  it("--skip-release-command on env set and unset runs nothing for that change, says so, and keeps the record's command as it was", async () => {
    await deploy({ releaseCommand: "node migrate.js", releaseTimeoutS: 60, env: { A: "1", B: "2" } });
    const recorded = recordedRelease();
    for (const [index, extra] of [{ set: { A: "2" } }, { unset: ["B"] }].entries()) {
      const lines: string[] = [];
      await changeEnv({ ...extra, skipReleaseCommand: true }, (line) => lines.push(line));
      expect(docker.releases).toHaveLength(1);
      expect(runningLines(lines)).toEqual(["Release command: skipped (--skip-release-command; last run r1)"]);
      expect(readLocalRecord(root, NAME)!.current).toBe(index + 2);
      expect(recordedRelease()).toEqual(recorded);
    }
    await changeEnv({ set: { A: "3" } });
    expect(docker.releases).toHaveLength(2);
  });

  it("--skip-release-command with no recorded command changes nothing and prints no release line", async () => {
    await deploy({ env: { A: "1" } });
    const lines: string[] = [];
    await changeEnv({ set: { A: "2" }, skipReleaseCommand: true }, (line) => lines.push(line));
    expect(docker.releases).toHaveLength(0);
    expect(runningLines(lines)).toEqual([]);
  });

  it("--release-timeout alone runs the recorded command with that limit and records it", async () => {
    await deploy({ releaseCommand: "node migrate.js", releaseTimeoutS: 60 });
    const first = recordedRelease();
    const lines: string[] = [];
    await deploy({ releaseTimeoutS: 9 }, (line) => lines.push(line));
    expect(docker.releases).toHaveLength(2);
    expect(releaseOfRevision(2)?.args.slice(-4)).toEqual(["sh", NAMES.image(2), "-c", "exec 2>&1; node migrate.js"]);
    expect(lines.filter((line) => line.startsWith("Reusing"))).toEqual(["Reusing the recorded release command (node migrate.js) with a new limit of 9 s; running it in revision 2's image"]);
    expect(recordedRelease()).toMatchObject({ command: "node migrate.js", timeoutS: 9 });
    expect(first).toMatchObject({ timeoutS: 60 });
    await deploy({});
    expect(recordedRelease()).toMatchObject({ command: "node migrate.js", timeoutS: 9 });
  });

  it("--release-timeout alone with no recorded command, or after one was cleared, is refused before any run, naming that none is recorded", async () => {
    await expect(deploy({ releaseTimeoutS: 9 })).rejects.toThrow("--release-timeout needs --release-command; no release command is recorded.");
    expect(docker.order.some((args) => args[0] === "run" || args[0] === "stop" || args[0] === "build")).toBe(false);
    await deploy({ releaseCommand: "node migrate.js" });
    await deploy({ releaseCommand: null });
    await expect(deploy({ releaseTimeoutS: 9 })).rejects.toThrow("--release-timeout needs --release-command; no release command is recorded.");
    expect(docker.releases).toHaveLength(1);
  });

  it("a failed --release-timeout alone leaves the recorded command and its old limit as they were", async () => {
    await deploy({ releaseCommand: "node migrate.js", releaseTimeoutS: 60 });
    const first = recordedRelease();
    docker.script.code = 3;
    await expect(deploy({ releaseTimeoutS: 9 })).rejects.toThrow("Release command failed (exit 3");
    expect(recordedRelease()).toEqual(first);
  });
});
