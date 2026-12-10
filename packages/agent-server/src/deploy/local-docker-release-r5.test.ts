// Release command round 5, the wording of two progress lines. (G) `--skip-release-command` on env set and unset with a recorded
// command says exactly "Release command: skipped (--skip-release-command; last run rN)" (no command text appended; round 6 names the
// last run). (H) A deploy
// given a release timeout alone (the recorded command reused with a new limit: nextRelease's `limitOnly`) says in ONE line that it
// reuses the recorded command with a new limit and where it runs, instead of "Running the release command ... (up to N s)"; a deploy
// with --release-command, and a plain redeploy repeating the record, keep their lines. Scripted Docker, as local-docker-release.test.ts.
import { readFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { runReleaseCommand, type ReleasePlan } from "./local-docker-release.js";
import { changeLocalDockerEnv, deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord } from "./local-record.js";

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
const optionOf = (args: readonly string[], name: string) => args[args.indexOf(name) + 1];
const changeEnv = (extra: Record<string, unknown>, log?: (line: string) => void) =>
  changeLocalDockerEnv({ projectPath: root, name: NAME, docker: docker.docker, healthTimeoutMs: 1, port: PORT, ...(log === undefined ? {} : { log }), ...extra } as never);
const releaseOfRevision = (revision: number) => docker.releases.find((item) => item.args.includes(`${NAMES.container(revision)}-release`));
const recordedRelease = () => {
  const record = readLocalRecord(root, NAME)! as unknown as Record<string, unknown>;
  return Object.hasOwn(record, "release") ? record.release as { command: string; timeoutS: number; recordedAt: string } : undefined;
};

const runningLines = (lines: readonly string[]) => lines.filter((line) => /release command/i.test(line) && !line.startsWith("| ") && !line.startsWith("The release command finished"));

describe("release command round 5: --skip-release-command line without the command", () => {
  it("env set and env unset with --skip-release-command and a recorded command say exactly `Release command: skipped (--skip-release-command; last run r1)`", async () => {
    await deploy({ releaseCommand: "node migrate.js", releaseTimeoutS: 60, env: { A: "1", B: "2" } });
    for (const extra of [{ set: { A: "2" } }, { unset: ["B"] }]) {
      const lines: string[] = [];
      await changeEnv({ ...extra, skipReleaseCommand: true }, (line) => lines.push(line));
      expect(docker.releases).toHaveLength(1);
      expect(runningLines(lines)).toEqual(["Release command: skipped (--skip-release-command; last run r1)"]);
      expect(lines.some((line) => line.includes("node migrate.js"))).toBe(false);
    }
  });

  it("--skip-release-command with no recorded command still prints no release line", async () => {
    await deploy({ env: { A: "1" } });
    const lines: string[] = [];
    await changeEnv({ set: { A: "2" }, skipReleaseCommand: true }, (line) => lines.push(line));
    expect(runningLines(lines)).toEqual([]);
  });
});

describe("release command round 5: a release timeout alone says it reuses the recorded command with a new limit", () => {
  it("a deploy given only --release-timeout logs one `Reusing the recorded release command (<cmd>) with a new limit of 9 s; running it in revision 2's image` line and no `Running the release command` line", async () => {
    await deploy({ releaseCommand: "node migrate.js", releaseTimeoutS: 60 });
    const lines: string[] = [];
    await deploy({ releaseTimeoutS: 9 }, (line) => lines.push(line));
    expect(docker.releases).toHaveLength(2);
    expect(lines.filter((line) => line.startsWith("Reusing the recorded release command (node migrate.js) with a new limit of 9 s"))).toEqual(["Reusing the recorded release command (node migrate.js) with a new limit of 9 s; running it in revision 2's image"]);
    expect(lines.filter((line) => line.startsWith("Running the release command"))).toEqual([]);
    expect(runningLines(lines)).toHaveLength(1);
    expect(recordedRelease()).toMatchObject({ command: "node migrate.js", timeoutS: 9 });
  });

  it("the limit-only line names the new limit and the revision of that deploy, not the recorded limit", async () => {
    await deploy({ releaseCommand: "node migrate.js", releaseTimeoutS: 60 });
    await deploy({});
    const lines: string[] = [];
    await deploy({ releaseTimeoutS: 120 }, (line) => lines.push(line));
    expect(lines.filter((line) => line.startsWith("Reusing"))).toEqual(["Reusing the recorded release command (node migrate.js) with a new limit of 120 s; running it in revision 3's image"]);
    expect(lines.some((line) => line.includes("(up to"))).toBe(false);
  });

  it("a deploy with --release-command still logs `Running the release command in revision <R>'s image (up to <T> s)`", async () => {
    const lines: string[] = [];
    await deploy({ releaseCommand: "node migrate.js", releaseTimeoutS: 45 }, (line) => lines.push(line));
    expect(lines.filter((line) => line.startsWith("Running the release command"))).toEqual(["Running the release command in revision 1's image (up to 45 s)"]);
    expect(lines.some((line) => line.startsWith("Reusing"))).toBe(false);
  });

  it("a plain redeploy repeating the recorded command with no new limit still logs `(<cmd>, recorded <date>)`", async () => {
    await deploy({ releaseCommand: "node migrate.js", releaseTimeoutS: 60 });
    const recorded = recordedRelease()!;
    const lines: string[] = [];
    await deploy({}, (line) => lines.push(line));
    expect(lines.filter((line) => line.startsWith("Running the recorded release command"))).toEqual([`Running the recorded release command (node migrate.js, recorded ${recorded.recordedAt.slice(0, 10)}) in revision 2's image (up to 60 s)`]);
    expect(lines.some((line) => line.startsWith("Reusing"))).toBe(false);
  });

  it("runReleaseCommand with a limitOnly plan logs the reusing line, not the running line, and still runs the command", async () => {
    const lines: string[] = [];
    const plan = { command: "node migrate.js", timeoutS: 9, container: `${NAMES.container(1)}-release`, image: NAMES.image(1), network: NAMES.network, revision: 1, live: null,
      env: {}, secrets: {}, memory: undefined, cpus: undefined, log: (line: string) => lines.push(line), recordedAt: "2026-01-02T03:04:05.000Z", limitOnly: true,
      keep: { root, name: NAME } } as ReleasePlan & { limitOnly: boolean };
    await runReleaseCommand(docker.docker, plan);
    expect(docker.releases).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith("Reusing the recorded release command (node migrate.js) with a new limit of 9 s"))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith("Running the release command"))).toEqual([]);
  });
});
