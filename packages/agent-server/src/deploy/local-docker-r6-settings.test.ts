// Round 6, settings set with `omega deploy env set --local-docker` carry forward. A plain redeploy kept the live revision's limits
// (--memory/--cpus) but silently dropped settings set with env set (FEATURE=on, LOG_LEVEL=debug). Now the revision env set makes records
// those names (envSetSettings), a scale keeps them, a plain deploy keeps their values (container env and recorded environment) and says so
// by name, a setting the deploy passes itself wins key by key, and resetSettings drops them and says so. A deployment with no env-set
// settings sees no line and no change. Scripted Docker, as local-docker-release-r5.test.ts.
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

describe("round 6: settings set with env set carry forward on a plain deploy", () => {
  it("(a) env set FEATURE=on LOG_LEVEL=debug, then a plain deploy: both are still set on the new revision, and one line names them (never a value)", async () => {
    await deploy({ env: { A: "1" } });
    await changeEnv({ set: { FEATURE: "on", LOG_LEVEL: "debug" } });
    expect(revisionOf(2).envSetSettings).toEqual(["FEATURE", "LOG_LEVEL"]);
    const lines: string[] = [];
    const result = await deploy({ env: { A: "1" } }, (line) => lines.push(line)) as unknown as Record<string, unknown>;
    expect(result.revision).toBe(3);
    expect(containerEnv(3)).toMatchObject({ A: "1", FEATURE: "on", LOG_LEVEL: "debug" });
    expect((revisionOf(3).environment as { env: unknown }).env).toEqual({ A: "1", FEATURE: "on", LOG_LEVEL: "debug" });
    expect(revisionOf(3).envSetSettings).toEqual(["FEATURE", "LOG_LEVEL"]);
    expect(settingLines(lines)).toEqual([KEEPING]);
    expect(lines.some((line) => line.includes("debug") || line.includes("=on"))).toBe(false);
    expect(result.carriedSettings).toEqual({ names: ["FEATURE", "LOG_LEVEL"], fromRevision: 2 });
    // The next plain deploy keeps them again, from revision 3.
    const again: string[] = [];
    await deploy({ env: { A: "1" } }, (line) => again.push(line));
    expect(containerEnv(4)).toMatchObject({ FEATURE: "on", LOG_LEVEL: "debug" });
    expect(settingLines(again)).toEqual([KEEPING.replace("revision 2", "revision 3")]);
  });

  it("(b) resetSettings drops them explicitly and says so; the next deploy then has nothing to keep", async () => {
    await deploy({ env: { A: "1" } });
    await changeEnv({ set: { FEATURE: "on", LOG_LEVEL: "debug" } });
    const lines: string[] = [];
    const result = await deploy({ env: { A: "1" }, resetSettings: true }, (line) => lines.push(line)) as unknown as Record<string, unknown>;
    expect(containerEnv(3)).toEqual(expect.not.objectContaining({ FEATURE: expect.anything() }));
    expect(Object.keys(containerEnv(3))).not.toContain("LOG_LEVEL");
    expect((revisionOf(3).environment as { env: unknown }).env).toEqual({ A: "1" });
    expect(Object.hasOwn(revisionOf(3), "envSetSettings")).toBe(false);
    expect(settingLines(lines)).toEqual(["Dropping FEATURE, LOG_LEVEL (set with env set on revision 2) because of --reset-settings; the memory and cpu limits are kept."]);
    expect(result.resetSettings).toEqual({ names: ["FEATURE", "LOG_LEVEL"], fromRevision: 2 });
    expect(Object.hasOwn(result, "carriedSettings")).toBe(false);
    const after: string[] = [];
    await deploy({ env: { A: "1" } }, (line) => after.push(line));
    expect(settingLines(after)).toEqual([]);
    expect(Object.keys(containerEnv(4))).not.toContain("FEATURE");
  });

  it("(c) a deployment with no env-set settings: no line, the same environment, no new field; resetSettings with nothing to drop is harmless", async () => {
    await deploy({ env: { A: "1" } });
    const lines: string[] = [];
    const result = await deploy({ env: { A: "1" } }, (line) => lines.push(line)) as unknown as Record<string, unknown>;
    expect(settingLines(lines)).toEqual([]);
    expect((revisionOf(2).environment as { env: unknown }).env).toEqual({ A: "1" });
    expect(Object.hasOwn(revisionOf(2), "envSetSettings")).toBe(false);
    expect(Object.hasOwn(result, "carriedSettings") || Object.hasOwn(result, "resetSettings")).toBe(false);
    const reset: string[] = [];
    await deploy({ env: { A: "1" }, resetSettings: true }, (line) => reset.push(line));
    expect(reset.filter((line) => line.startsWith("Dropping") || line.startsWith("Keeping"))).toEqual([]);
    expect((revisionOf(3).environment as { env: unknown }).env).toEqual({ A: "1" });
  });

  it("(c) a value this deploy passes itself (project map or --env) wins over the carried one, key by key, and is no longer kept as env set", async () => {
    await deploy({ env: { A: "1" } });
    await changeEnv({ set: { FEATURE: "on", LOG_LEVEL: "debug" } });
    const lines: string[] = [];
    const result = await deploy({ env: { A: "1", LOG_LEVEL: "info" } }, (line) => lines.push(line)) as unknown as Record<string, unknown>;
    expect(containerEnv(3)).toMatchObject({ A: "1", FEATURE: "on", LOG_LEVEL: "info" });
    expect((revisionOf(3).environment as { env: unknown }).env).toEqual({ A: "1", FEATURE: "on", LOG_LEVEL: "info" });
    expect(revisionOf(3).envSetSettings).toEqual(["FEATURE"]);
    expect(settingLines(lines)).toEqual(["Keeping FEATURE from revision 2 (set with omega deploy env set); --reset-settings drops it."]);
    expect(result.carriedSettings).toEqual({ names: ["FEATURE"], fromRevision: 2 });
  });

  it.each([{}, { managed: true }])("settingDefaults come after everything that is given: env, a secret and a setting kept from env set (%j)", async ({ managed = false }: { managed?: boolean }) => {
    const settingDefaults = { SWITCH: "0" };
    const next = async (extra: Record<string, unknown> = {}) => {
      const expectedAdmissionGeneration = readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0;
      return (await deploy({ env: { A: "1" }, settingDefaults, ...extra, ...(managed ? { managedRevision: { expectedAdmissionGeneration } } : {}) })).revision;
    };
    const settingsOf = (revision: number) => (revisionOf(revision).environment as { env: unknown }).env;
    let revision = await next();
    expect(containerEnv(revision)).toMatchObject({ A: "1", SWITCH: "0" });
    expect(settingsOf(revision)).toEqual({ A: "1", SWITCH: "0" });
    expect(Object.hasOwn(revisionOf(revision), "envSetSettings")).toBe(false);
    expect(settingsOf(await next({ env: { SWITCH: "1" } }))).toEqual({ SWITCH: "1" });
    revision = await next({ secrets: { SWITCH: "synthetic-secret-1" } });
    expect(settingsOf(revision)).toEqual({ A: "1" });
    // Not a setting of the deployment: without the default the next deploy has none.
    expect(settingsOf(await next({ settingDefaults: {} }))).toEqual({ A: "1" });
    if (managed) return;
    await changeEnv({ set: { SWITCH: "1" } });
    revision = await next();
    expect(settingsOf(revision)).toEqual({ A: "1", SWITCH: "1" });
    expect(revisionOf(revision).envSetSettings).toEqual(["SWITCH"]);
    expect(settingsOf(await next({ resetSettings: true }))).toEqual({ A: "1", SWITCH: "0" });
    await expect(next({ settingDefaults: { OMEGA_DEPLOY_NAME: "x" } })).rejects.toThrow("set by the deployment itself");
  });

  it("env unset removes a name from the record, a scale keeps the names, and a rollback serves its revision's own record", async () => {
    await deploy({ env: { A: "1" } });
    await changeEnv({ set: { FEATURE: "on", LOG_LEVEL: "debug" } });
    await changeEnv({ unset: ["LOG_LEVEL"] });
    expect(revisionOf(3).envSetSettings).toEqual(["FEATURE"]);
    await scale({ memory: "512m" });
    expect(revisionOf(4).envSetSettings).toEqual(["FEATURE"]);
    await rollback(1);
    const lines: string[] = [];
    await deploy({ env: { A: "1" } }, (line) => lines.push(line));
    expect(settingLines(lines)).toEqual([]);
    expect(Object.keys(containerEnv(5))).not.toContain("FEATURE");
  });

  it("a revision recorded before this field carries nothing; a malformed field fails closed before anything is built, and resetSettings gets past it", async () => {
    await deploy({ env: { A: "1" } });
    await changeEnv({ set: { FEATURE: "on" } });
    const file = path.join(root, ".omega", "deploy", "local", NAME, "deployment.json");
    const { writeFileSync } = await import("node:fs");
    const edit = (change: (revision: Record<string, unknown>) => void) => {
      const record = JSON.parse(readFileSync(file, "utf8")) as { revisions: Record<string, unknown>[]; generation?: number };
      change(record.revisions.find((item) => item.revision === 2)!);
      writeFileSync(file, JSON.stringify(record));
    };
    edit((revision) => { delete revision.envSetSettings; });
    const older: string[] = [];
    await deploy({ env: { A: "1" } }, (line) => older.push(line));
    expect(settingLines(older)).toEqual([]);
    expect(Object.keys(containerEnv(3))).not.toContain("FEATURE");
    await changeEnv({ set: { FEATURE: "on" } });
    const record = JSON.parse(readFileSync(file, "utf8")) as { revisions: Record<string, unknown>[] };
    record.revisions.find((item) => item.revision === 4)!.envSetSettings = ["FEATURE", "not a name\u001b[2J"];
    writeFileSync(file, JSON.stringify(record));
    const builds = () => fake.calls.filter((args) => args[0] === "build").length, before = builds();
    await expect(deploy({ env: { A: "1" } })).rejects.toThrow(/settings set with env set .*revision 4.* --reset-settings/u);
    expect(builds()).toBe(before);
    const reset: string[] = [];
    await deploy({ env: { A: "1" }, resetSettings: true }, (line) => reset.push(line));
    expect(Object.keys(containerEnv(5))).not.toContain("FEATURE");
  });

  it("a managed deploy (the CLI's default) keeps them too: the candidate's container and its recorded environment", async () => {
    const managed = () => ({ managedRevision: { expectedAdmissionGeneration: (readLocalRecord(root, NAME) as unknown as { managed?: { receipt: { committedAdmissionGeneration: number } } } | undefined)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });
    // This scripted Docker has no front network, so the env set's record is written as env set writes it (a same-port managed redeploy
    // without a front replaces the revision in place here).
    await deploy({ env: { A: "1", FEATURE: "on" }, ...managed() });
    const file = path.join(root, ".omega", "deploy", "local", NAME, "deployment.json");
    const { writeFileSync } = await import("node:fs");
    const record = JSON.parse(readFileSync(file, "utf8")) as { revisions: Record<string, unknown>[] };
    record.revisions[0]!.envSetSettings = ["FEATURE"];
    writeFileSync(file, JSON.stringify(record));
    const lines: string[] = [];
    await deploy({ env: { A: "1" }, ...managed() }, (line) => lines.push(line));
    expect(containerEnv(2)).toMatchObject({ A: "1", FEATURE: "on" });
    expect((revisionOf(2).environment as { env: unknown }).env).toEqual({ A: "1", FEATURE: "on" });
    expect(revisionOf(2).envSetSettings).toEqual(["FEATURE"]);
    expect(settingLines(lines)).toEqual(["Keeping FEATURE from revision 1 (set with omega deploy env set); --reset-settings drops it."]);
  });

  it("resetSettings is refused by a rollback, a scale and an env change: it is for a plain deploy", async () => {
    await deploy({ env: { A: "1" } });
    await changeEnv({ set: { FEATURE: "on" } });
    await expect(scale({ memory: "512m", resetSettings: true })).rejects.toThrow(/resetSettings/u);
    await expect(changeEnv({ set: { B: "2" }, resetSettings: true })).rejects.toThrow(/resetSettings/u);
    await expect(rollbackLocalDocker({ projectPath: root, name: NAME, docker: docker.docker, healthTimeoutMs: 1, port: PORT, revision: 1, resetSettings: true } as never)).rejects.toThrow(/resetSettings/u);
  });
});
