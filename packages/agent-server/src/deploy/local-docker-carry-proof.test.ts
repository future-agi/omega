// A plain deploy carries settings set with env set (envSetCarry in local-docker.ts) only from a revision proven to be this machine's
// (revisionNamesProvenHere: its secrets MAC, which binds the sorted settings, verifies under this user's key AND Docker holds the live
// revision as this project's). The record lives in the project, so a cloned repository can carry a planted one: an unsigned record, or one
// signed under another user's key, carries nothing (no value reaches any docker argv or env, nor the new revision's record) and one line
// says so without a name. Even a proven revision never carries a loader, runtime or connection name (isUncarriedSettingName): those are
// left out by name. Scripted Docker, the stateful double of local-docker-unproven-resign.test.ts (container and image identity for the proof).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { changeLocalDockerEnv, deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { isUncarriedSettingName } from "./environment-name.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord, writeLocalRecord, type LocalRevision } from "./local-record.js";
import { randomBytes } from "node:crypto";
import { revisionSecretsProven } from "./local-revision-mac.js";
// A namespace import, so a test can replace the next minted token (vi.spyOn) while the rest read the real helpers.
import * as tokens from "../serve/token.js";

const { SERVE_TOKEN_ENV, serveTokenDigest } = tokens;
vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
const PORT = 18211;
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
const IMAGE_ENV = ["PATH=/usr/local/bin:/usr/bin:/bin", "NODE_VERSION=22.23.3"];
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
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id?: string; env?: Record<string, string> }>();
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
  let releaseExit = 0;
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
  const docker: DockerRunner = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "rename") {
      const entry = [...containers].find(([name, item]) => name === args[1] || item.id === args[1]);
      if (entry === undefined || containers.has(args[2]!)) return { code: 1, stdout: "", stderr: `Error: cannot rename ${args[1]}` };
      containers.delete(entry[0]);
      containers.set(args[2]!, entry[1]);
      return OK;
    }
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
      // The ownership proof's identity read (local-docker-proof.ts): the image's id and the labels its Dockerfile gave it.
      if (args.some((arg) => arg.includes('"labels":{{json .Config.Labels}}'))) return result(JSON.stringify({ id: imageId(tag), labels: imageLabels.get(tag) ?? {} }));
      if (args.includes("{{json .Config.Env}}")) return result(JSON.stringify(IMAGE_ENV));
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
      // A container's env as Docker reports it: the image's own ENV, then what docker run was given.
      if (format === "{{json .Config.Env}}" && "running" in item) {
        return result(JSON.stringify([...IMAGE_ENV, ...Object.entries(item.env ?? {}).map(([key, value]) => `${key}=${value}`)]));
      }
      if (format === "{{json .State}}" && "running" in item) {
        return result(JSON.stringify(item.running ? { Running: true, Status: "running", ExitCode: 0, FinishedAt: "0001-01-01T00:00:00Z" }
          : { Running: false, Status: "exited", ExitCode: 0, FinishedAt: "2026-11-20T00:00:00Z" }));
      }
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
      // Only the variables named on argv reach the container, with their values from docker's own environment.
      const env = Object.fromEntries(args.flatMap((arg, index) => {
        if (arg !== "--env") return [];
        const value = args[index + 1]!, at = value.indexOf("=");
        if (at >= 0) return [[value.slice(0, at), value.slice(at + 1)]];
        const given = options?.env?.[value];
        return given === undefined ? [] : [[value, given]];
      }));
      containers.set(args[args.indexOf("--name") + 1]!, {
        labels, running: revision !== failedRevision, id, env,
        port: Number(args[args.indexOf("--publish") + 1]!.split(":")[1])
      });
      return result(id);
    }
    if (args[0] === "stop" || args[0] === "start") {
      const item = containers.get(args.at(-1)!) ?? [...containers.values()].find((value) => value.id === args.at(-1));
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
    if (args[0] === "logs") return OK;
    if (args[0] === "info") return result("8\t16777216000");
    // The release command (local-docker-release.ts): no shared network, and the run exits with the scripted code.
    if (args[0] === "network" && args[1] === "inspect") return { code: 1, stdout: "", stderr: "Error: No such network" };
    if (args[0] === "run" && args.includes("--rm") && args.includes("--entrypoint")) return { ...OK, code: releaseExit };
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  // A managed boot reports its env like any container (the control fake alone answers []): the managed restore path and
  // the rotation read it there, so a seeded platform digest is what they see and what the restored boot gets.
  const control = controlExecFake().wrap(docker);
  const scripted: DockerRunner = async (args, options) =>
    args[0] === "container" && args[1] === "inspect" && args.includes("{{json .Config.Env}}") ? docker(args, options) : control(args, options);
  return {
    docker: scripted, calls, containers, images, imageLabels,
    fail(revision: number, mode: "health" | "run" = "health") { failedRevision = revision; failureMode = mode; },
    unhealthyRollback() { rollbackHealthy = false; },
    failRelease(code: number) { releaseExit = code; },
    refusePort(times: number, stderr: string, port?: number) { portRefusals = times; portRefusal = stderr; refusedPort = port; },
    fetch(url: string, init?: RequestInit) {
      const port = Number(new URL(url).port);
      const live = [...containers.values()].find((item) => item.running && item.port === port);
      if (live === undefined || (!rollbackHealthy && Number(live.labels[LABELS.revision]) === 1)) {
        return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      }
      // The served token check, as serve/token.ts does it: the bearer's digest against the digest in the container's env.
      if (!url.endsWith("/health")) {
        const bearer = String(new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
        if (live.env?.[SERVE_TOKEN_ENV] === undefined || serveTokenDigest(bearer) !== live.env[SERVE_TOKEN_ENV]) {
          return new Response(JSON.stringify({ error: { code: "unauthorized" } }), { status: 401 });
        }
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
  temporary = await mkdtemp(path.join(tmpdir(), "omega-local-carry-proof-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = fakeDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => fake.fetch(url, init)));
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
  vi.unstubAllEnvs();
  await rm(temporary, { recursive: true, force: true });
});

const FEATURE_VALUE = "sentinel-planted-feature-value", BASE_URL_VALUE = "https://sentinel-planted.example/v1", NODE_OPTIONS_VALUE = "--require=/sentinel-planted.js";
const PLANTED_SETTINGS = { FEATURE: FEATURE_VALUE, OPENAI_BASE_URL: BASE_URL_VALUE, NODE_OPTIONS: NODE_OPTIONS_VALUE };
const SENTINELS = Object.values(PLANTED_SETTINGS);
const PLANTED_NAMES = Object.keys(PLANTED_SETTINGS);
const recordFile = (project: string) => path.join(project, ".omega", "deploy", "local", NAME, "deployment.json");
const NOT_CARRIED = "Settings set with env set on revision 2 were not carried: the record is not proven to be this machine's; pass them with --env NAME=value.";

/** Every word the deployer handed Docker during one call: its argv, the values of the environment it gave the client, and any env file's text. */
function recording(base: DockerRunner): { docker: DockerRunner; seen: string[] } {
  const seen: string[] = [];
  const docker: DockerRunner = async (args, options) => {
    seen.push(...args, ...Object.entries(options?.env ?? {}).map(([key, value]) => `${key}=${value}`));
    const file = args.indexOf("--env-file");
    if (file >= 0) { try { seen.push(readFileSync(args[file + 1]!, "utf8")); } catch { seen.push(`unreadable env file ${args[file + 1]}`); } }
    return base(args, options);
  };
  return { docker, seen };
}

/** A deployment whose live revision 2 was made by env set with the three settings; `key` signs it (default: this test's own key). */
async function envSetDeployment(key?: string): Promise<void> {
  if (key !== undefined) vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", key);
  await deployLocalDocker({ projectPath: root, docker: fake.docker, healthTimeoutMs: 1, port: PORT, env: { A: "1" } });
  await changeLocalDockerEnv({ projectPath: root, name: NAME, docker: fake.docker, healthTimeoutMs: 1, port: PORT, set: PLANTED_SETTINGS } as Parameters<typeof changeLocalDockerEnv>[0]);
  if (key !== undefined) vi.unstubAllEnvs();
  expect([...(readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 2)! as unknown as { envSetSettings: string[] }).envSetSettings].sort()).toEqual([...PLANTED_NAMES].sort());
}

/** The victim's plain deploy of `project` with this Docker, recorded. */
async function victimDeploy(project: string, base: DockerRunner, extra: Partial<LocalDockerDeployOptions> = {}) {
  const { docker, seen } = recording(base);
  const lines: string[] = [];
  const result = await deployLocalDocker({ projectPath: project, docker, healthTimeoutMs: 1, port: PORT, env: { A: "1" }, log: (line) => lines.push(line), ...extra }) as unknown as Record<string, unknown>;
  const record = readLocalRecord(project, NAME)!;
  const entry = record.revisions.find((item) => item.revision === result.revision)! as unknown as Record<string, unknown>;
  return { result, seen, lines, entry };
}

function expectNothingCarried(run: Awaited<ReturnType<typeof victimDeploy>>, reset = false): void {
  for (const value of SENTINELS) expect(run.seen.filter((word) => word.includes(value))).toEqual([]);
  expect(JSON.stringify(run.entry)).not.toMatch(/sentinel-planted/u);
  expect((run.entry.environment as { env: Record<string, string> }).env).toEqual({ A: "1" });
  expect(Object.hasOwn(run.entry, "envSetSettings")).toBe(false);
  expect(Object.hasOwn(run.result, "carriedSettings")).toBe(false);
  expect(Object.hasOwn(run.result, "resetSettings")).toBe(false);
  expect(run.result.settingsNotCarried).toEqual({ fromRevision: 2 });
  // Names come from the unproven record too: no line names any of them.
  for (const key of PLANTED_NAMES) expect(run.lines.filter((line) => line.includes(key))).toEqual([]);
  expect(run.lines.filter((line) => /Keeping|Dropping|not carried/u.test(line))).toEqual([reset ? NOT_CARRIED.replace(/; pass them .*$/u, ".") : NOT_CARRIED]);
}

describe("a plain deploy carries env-set settings only from a revision proven to be this machine's", () => {
  it("CARRY-CLONE-UNSIGNED: a fresh clone with a planted unsigned record: nothing is carried, no planted value reaches Docker or the new revision, one line says so", async () => {
    await envSetDeployment();
    const record = JSON.parse(readFileSync(recordFile(root), "utf8")) as { revisions: Record<string, unknown>[] };
    for (const item of record.revisions) delete item.secretsMac;
    const clone = path.join(temporary, "clone");
    await cp(FIXTURE, clone, { recursive: true });
    mkdirSync(path.dirname(recordFile(clone)), { recursive: true });
    writeFileSync(recordFile(clone), JSON.stringify(record));
    const fresh = fakeDocker();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => fresh.fetch(url, init)));
    expectNothingCarried(await victimDeploy(clone, fresh.docker));
  });

  it("CARRY-OTHER-KEY: a record signed under another user's key, with Docker holding it as this project's: nothing is carried", async () => {
    await envSetDeployment(randomBytes(32).toString("base64"));
    expect(revisionSecretsProven({ projectRoot: root, name: NAME, revision: readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 2)! })).toBe(false);
    expectNothingCarried(await victimDeploy(root, fake.docker));
  });

  it("CARRY-UNSIGNED-HERE: the live revision's MAC removed from the record: nothing is carried", async () => {
    await envSetDeployment();
    const record = readLocalRecord(root, NAME)!;
    writeLocalRecord(root, { ...record, revisions: record.revisions.map((item) => { const { secretsMac: _mac, ...rest } = item as LocalRevision & { secretsMac?: string }; return rest as LocalRevision; }) });
    expectNothingCarried(await victimDeploy(root, fake.docker));
  });

  it("CARRY-EDITED-VALUE: a signed live revision whose setting value was edited no longer verifies: nothing is carried", async () => {
    await envSetDeployment();
    const record = JSON.parse(readFileSync(recordFile(root), "utf8")) as { revisions: Array<{ revision: number; environment: { env: Record<string, string> } }> };
    const live = record.revisions.find((item) => item.revision === 2)!;
    const real = live.environment.env.FEATURE;
    live.environment.env.FEATURE = `${real}-edited`;
    writeFileSync(recordFile(root), JSON.stringify(record));
    const run = await victimDeploy(root, fake.docker);
    expect(run.seen.filter((word) => word.includes("-edited"))).toEqual([]);
    expect((run.entry.environment as { env: Record<string, string> }).env).toEqual({ A: "1" });
    expect(run.result.settingsNotCarried).toEqual({ fromRevision: 2 });
  });

  it("CARRY-RESET-UNPROVEN: --reset-settings over an unproven record names nothing (no Dropping line with planted names) and carries nothing", async () => {
    await envSetDeployment(randomBytes(32).toString("base64"));
    expectNothingCarried(await victimDeploy(root, fake.docker, { resetSettings: true }), true);
  });

  it("CARRY-PROVEN: the same deployment, proven here, still carries FEATURE", async () => {
    await envSetDeployment();
    const run = await victimDeploy(root, fake.docker);
    expect((run.entry.environment as { env: Record<string, string> }).env.FEATURE).toBe(FEATURE_VALUE);
    expect((run.result.carriedSettings as { names: string[] }).names).toContain("FEATURE");
    expect(Object.hasOwn(run.result, "settingsNotCarried")).toBe(false);
  });
});

describe("even a proven revision never carries a loader, runtime or connection setting", () => {
  it("UNCARRIED-NAMES: isUncarriedSettingName covers the loader, runtime and connection names in any case, and not ordinary settings", () => {
    for (const key of ["NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES",
      "DYLD_LIBRARY_PATH", "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "RUBYOPT", "PERL5OPT", "JAVA_TOOL_OPTIONS", "OPENAI_BASE_URL", "anthropic_base_url",
      "HTTPS_PROXY", "https_proxy", "ftp_proxy", "ALL_PROXY", "BASH_ENV", "ENV", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "GIT_SSH_COMMAND", "node_options"]) {
      expect([key, isUncarriedSettingName(key)]).toEqual([key, true]);
    }
    for (const key of ["FEATURE", "LOG_LEVEL", "OPENAI_API_KEY", "MODEL", "ENVIRONMENT", "BASE_URL_NOTE", "PROXY_MODE"]) expect([key, isUncarriedSettingName(key)]).toEqual([key, false]);
  });

  const STEERING = { FEATURE: FEATURE_VALUE, OPENAI_BASE_URL: BASE_URL_VALUE, NODE_OPTIONS: NODE_OPTIONS_VALUE, ftp_proxy: "http://sentinel-planted-proxy:3128",
    DYLD_INSERT_LIBRARIES: "/sentinel-planted.dylib" };
  const LEFT_OUT = "Not carrying DYLD_INSERT_LIBRARIES, NODE_OPTIONS, OPENAI_BASE_URL, ftp_proxy from revision 2 (set with omega deploy env set): they steer how the " +
    "server loads code or where it connects; pass them with --env NAME=value if meant.";
  async function steeringDeployment(): Promise<void> {
    await deployLocalDocker({ projectPath: root, docker: fake.docker, healthTimeoutMs: 1, port: PORT, env: { A: "1" } });
    await changeLocalDockerEnv({ projectPath: root, name: NAME, docker: fake.docker, healthTimeoutMs: 1, port: PORT, set: STEERING } as Parameters<typeof changeLocalDockerEnv>[0]);
  }
  const settingLines = (lines: readonly string[]) => lines.filter((line) => /^(Keeping|Dropping|Not carrying) |not carried/u.test(line));

  it("UNCARRIED-PROVEN: a proven revision carries FEATURE and leaves the steering names out, by name, with no value in any docker call", async () => {
    await steeringDeployment();
    const run = await victimDeploy(root, fake.docker);
    expect((run.entry.environment as { env: Record<string, string> }).env).toEqual({ A: "1", FEATURE: FEATURE_VALUE });
    expect(run.entry.envSetSettings).toEqual(["FEATURE"]);
    for (const [key, value] of Object.entries(STEERING)) if (key !== "FEATURE") expect(run.seen.filter((word) => word.includes(value))).toEqual([]);
    expect(run.result.carriedSettings).toEqual({ names: ["FEATURE"], fromRevision: 2 });
    expect(run.result.uncarriedSettings).toEqual({ names: ["DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "OPENAI_BASE_URL", "ftp_proxy"], fromRevision: 2 });
    expect(settingLines(run.lines)).toEqual(["Keeping FEATURE from revision 2 (set with omega deploy env set); --reset-settings drops it.", LEFT_OUT]);
    expect(run.lines.some((line) => line.includes("sentinel-planted"))).toBe(false);
  });

  it("UNCARRIED-PASSED: a steering name the deploy passes itself (--env) is set as given and not listed as left out", async () => {
    await steeringDeployment();
    const run = await victimDeploy(root, fake.docker, { env: { A: "1", OPENAI_BASE_URL: "https://mine.example/v1" } });
    expect((run.entry.environment as { env: Record<string, string> }).env).toEqual({ A: "1", FEATURE: FEATURE_VALUE, OPENAI_BASE_URL: "https://mine.example/v1" });
    expect(run.seen.filter((word) => word.includes(BASE_URL_VALUE))).toEqual([]);
    expect(settingLines(run.lines)).toEqual(["Keeping FEATURE from revision 2 (set with omega deploy env set); --reset-settings drops it.",
      LEFT_OUT.replace("NODE_OPTIONS, OPENAI_BASE_URL, ftp_proxy", "NODE_OPTIONS, ftp_proxy")]);
  });

  it("UNCARRIED-ONLY: when every env-set name is a steering one, nothing is kept, no Keeping line, and the left-out line names it", async () => {
    await deployLocalDocker({ projectPath: root, docker: fake.docker, healthTimeoutMs: 1, port: PORT, env: { A: "1" } });
    await changeLocalDockerEnv({ projectPath: root, name: NAME, docker: fake.docker, healthTimeoutMs: 1, port: PORT, set: { NODE_OPTIONS: NODE_OPTIONS_VALUE } } as Parameters<typeof changeLocalDockerEnv>[0]);
    const run = await victimDeploy(root, fake.docker);
    expect((run.entry.environment as { env: Record<string, string> }).env).toEqual({ A: "1" });
    expect(Object.hasOwn(run.entry, "envSetSettings")).toBe(false);
    expect(Object.hasOwn(run.result, "carriedSettings")).toBe(false);
    expect(settingLines(run.lines)).toEqual(["Not carrying NODE_OPTIONS from revision 2 (set with omega deploy env set): it steers how the server loads code or where it connects; pass it with --env NAME=value if meant."]);
  });

  it("UNCARRIED-RESET: --reset-settings drops them all as before, with no left-out line", async () => {
    await steeringDeployment();
    const run = await victimDeploy(root, fake.docker, { resetSettings: true });
    expect((run.entry.environment as { env: Record<string, string> }).env).toEqual({ A: "1" });
    expect(settingLines(run.lines)).toEqual(["Dropping DYLD_INSERT_LIBRARIES, FEATURE, NODE_OPTIONS, OPENAI_BASE_URL, ftp_proxy (set with env set on revision 2) because of --reset-settings; the memory and cpu limits are kept."]);
  });
});
