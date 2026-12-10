// Round 6 review findings, RED first. (1) Settings given to a scale with --env are settings set by hand, as env set's are: the scale's
// revision records them as envSetSettings (with the live revision's), so a later plain deploy keeps them rather than silently dropping
// them. (5) The "Running the recorded release command (<cmd>, recorded <date>)" and "Reusing the recorded release command (<cmd>)" lines
// show a recorded command's control characters (C0, DEL, C1) as \uXXXX, escaped before the 60-character cut, so each stays one bounded
// line. Scripted Docker, the harness of local-docker-r6-settings.test.ts.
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
import { changeLocalDockerEnv, deployLocalDocker, rollbackLocalDocker, scaleLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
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
      // The ownership proof's identity read: the image's id and the labels its Dockerfile gave it (a plain deploy carries env-set settings only when it holds).
      if (args.some((arg) => arg.includes('"labels":{{json .Config.Labels}}'))) return result(JSON.stringify({ id: imageId(tag), labels: imageLabels.get(tag) ?? {} }));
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
        // `.Image` (the ownership proof's read, local-docker-proof.ts) is the id of the image the container runs: its revision's image.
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
  temporary = await mkdtemp(path.join(tmpdir(), "omega-local-r6-settings-"));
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
const changeEnv = (extra: Record<string, unknown>, log?: (line: string) => void) =>
  changeLocalDockerEnv({ projectPath: root, name: NAME, docker: docker.docker, healthTimeoutMs: 1, port: PORT, ...(log === undefined ? {} : { log }), ...extra } as never);
const scale = (extra: Record<string, unknown>) => scaleLocalDocker({ projectPath: root, name: NAME, docker: docker.docker, healthTimeoutMs: 1, port: PORT, ...extra } as never);
const rollback = (revision: number) => rollbackLocalDocker({ projectPath: root, name: NAME, docker: docker.docker, healthTimeoutMs: 1, port: PORT, revision } as never);
/** The settings `docker run` gave revision n's container (`--env NAME=value`; a bare `--env NAME` is a secret or the token). */
const containerEnv = (revision: number): Record<string, string> => {
  const run = fake.calls.find((args) => args[0] === "run" && args.includes("--detach") && args[args.indexOf("--name") + 1] === NAMES.container(revision))!;
  return Object.fromEntries(run.flatMap((arg, index) => run[index - 1] === "--env" && arg.includes("=") ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]] : []));
};
const revisionOf = (revision: number) => readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === revision)! as unknown as Record<string, unknown>;
const KEEPING = "Keeping FEATURE, LOG_LEVEL from revision 2 (set with omega deploy env set); --reset-settings drops them.";
const settingLines = (lines: readonly string[]) => lines.filter((line) => /^(Keeping|Dropping) /u.test(line) || /--reset-settings/u.test(line));

describe("review (1): settings a scale is given with --env are kept by the next plain deploy", () => {
  it("scale --env FOO=1: the scale's revision records FOO as set by hand, and a plain deploy keeps it and says so", async () => {
    await deploy({ env: { A: "1" } });
    await scale({ memory: "512m", env: { FOO: "1" } });
    expect(containerEnv(2)).toMatchObject({ A: "1", FOO: "1" });
    expect(revisionOf(2).envSetSettings).toEqual(["FOO"]);
    const lines: string[] = [];
    await deploy({ env: { A: "1" } }, (line) => lines.push(line));
    expect(containerEnv(3)).toMatchObject({ A: "1", FOO: "1" });
    expect((revisionOf(3).environment as { env: unknown }).env).toEqual({ A: "1", FOO: "1" });
    expect(revisionOf(3).envSetSettings).toEqual(["FOO"]);
    expect(settingLines(lines)).toEqual(["Keeping FOO from revision 2 (set with omega deploy env set); --reset-settings drops it."]);
  });

  it("a scale's --env joins the live revision's env-set names, sorted; a scale without --env keeps them as before", async () => {
    await deploy({ env: { A: "1" } });
    await changeEnv({ set: { ZED: "z", FEATURE: "on" } });
    await scale({ cpus: 1, env: { BETA: "b" } });
    expect(revisionOf(3).envSetSettings).toEqual(["BETA", "FEATURE", "ZED"]);
    await scale({ memory: "512m" });
    expect(revisionOf(4).envSetSettings).toEqual(["BETA", "FEATURE", "ZED"]);
  });
});

const planOf = (extra: Partial<ReleasePlan>, lines: string[]): ReleasePlan => ({ command: "node migrate.js", timeoutS: 9, container: `${NAMES.container(1)}-release`, image: NAMES.image(1),
  network: NAMES.network, revision: 1, live: null, env: {}, secrets: {}, memory: undefined, cpus: undefined, log: (line: string) => lines.push(line), keep: { root, name: NAME }, ...extra });
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

describe("review (5): a recorded release command's control characters are shown escaped on its progress line", () => {
  const command = 'echo a\nprintf "\u001b[31m"';
  for (const [label, extra] of [["Running the recorded", { recordedAt: "2026-11-25T01:02:03.000Z" }], ["Reusing the recorded", { recordedAt: "2026-11-25T01:02:03.000Z", limitOnly: true as const }]] as const) {
    it(`${label} release command (...): one line, \\u000a and \\u001b, no raw control character`, async () => {
      const lines: string[] = [];
      await runReleaseCommand(docker.docker, planOf({ command, ...extra }, lines));
      const shown = lines.filter((line) => line.startsWith(label));
      expect(shown).toHaveLength(1);
      expect(shown[0]).toContain('(echo a\\u000aprintf "\\u001b[31m"');
      expect(CONTROL.test(shown[0]!)).toBe(false);
      // The command itself runs unchanged.
      expect(docker.releases[0]!.args.at(-1)).toBe(`exec 2>&1; ${command}`);
    });
  }

  it("escapes before the 60-character cut, so a long command with controls stays bounded", async () => {
    const lines: string[] = [];
    await runReleaseCommand(docker.docker, planOf({ command: "\u0007".repeat(40), recordedAt: "2026-11-25T01:02:03.000Z" }, lines));
    const line = lines.find((item) => item.startsWith("Running the recorded"))!;
    expect(line).toContain(`(${"\\u0007".repeat(10)}…, recorded 2026-11-25)`);
    expect(CONTROL.test(line)).toBe(false);
  });
});
