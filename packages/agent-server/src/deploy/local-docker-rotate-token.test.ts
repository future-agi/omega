// `omega deploy rotate-token --local-docker`: a new access token, served by a NEW container of the live revision (a
// container's env, which holds the token's digest, cannot change in place). Scripted Docker and HTTP only: the stateful
// double of local-docker-rollback.test.ts, plus container env, `docker rename`, and a served-token check that compares
// the bearer's digest with the digest in the serving container's env. The deploy orchestration and record are real.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord, tokenFileOf } from "./local-record.js";
// A namespace import, so a test can replace the next minted token (vi.spyOn) while the rest read the real helpers.
import * as tokens from "../serve/token.js";

const { SERVE_TOKEN_ENV, serveTokenDigest } = tokens;
vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
const PORT = 18193;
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
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id?: string; image?: string; env?: Record<string, string> }>();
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
      if (args.includes("{{json .Config.Env}}")) return result(JSON.stringify(IMAGE_ENV));
      // The built image's own labels (owner among them), as revisionNamesProvenHere reads them.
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
        return result(JSON.stringify({ id: item.id, image: item.image, labels: item.labels }));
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
        // The id of the image it was run from, as Docker reports it in .Image.
        image: (() => { const tag = args.find((arg) => images.has(arg)); return tag === undefined ? undefined : imageId(tag); })(),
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
          return new Response(JSON.stringify({ error: { code: bearer === "" ? "unauthorized" : "invalid_token" } }), { status: 401 });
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
  temporary = await mkdtemp(path.join(tmpdir(), "omega-local-rotate-"));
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
  await rm(temporary, { recursive: true, force: true });
});

type RotateOptions = { projectPath: string; name: string; prefix?: string; docker?: DockerRunner; healthTimeoutMs?: number; portReleaseMs?: number; log?: (line: string) => void };
/** The new module, imported at call time so the tests-only commit fails by assertion, not at collection. */
async function rotate(options: Partial<RotateOptions> = {}): Promise<Record<string, unknown>> {
  const specifier = "./local-docker-rotate-token.js";
  const module: Record<string, unknown> = await import(/* @vite-ignore */ specifier).catch(() => ({}));
  const fn = Object.hasOwn(module, "rotateLocalDockerToken") ? module.rotateLocalDockerToken : undefined;
  expect(fn, "rotateLocalDockerToken export").toBeTypeOf("function");
  return (fn as (options: RotateOptions) => Promise<Record<string, unknown>>)({
    projectPath: root, name: NAME, docker: fake.docker, healthTimeoutMs: 1, portReleaseMs: 1, ...options });
}
const deploy = (extra: Partial<LocalDockerDeployOptions> = {}) =>
  deployLocalDocker({ projectPath: root, docker: fake.docker, healthTimeoutMs: 1, port: PORT, ...extra });
const managed = (port: number) => ({ port,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });
const tokenFile = () => tokenFileOf(root, NAME);
const recordFile = () => path.join(path.dirname(tokenFile()), "deployment.json");
const token = () => readFileSync(tokenFile(), "utf8").trim();
const since = (mark: number) => fake.calls.slice(mark);
/** The served project's answer to a bearer token, through the serving container's env digest. */
const served = async (bearer: string) => (await fetch(`http://127.0.0.1:${PORT}/studio/v1/entries`, { headers: { authorization: `Bearer ${bearer}` } })).status;
const live = () => fake.containers.get(NAMES.container(1));

describe("omega deploy rotate-token --local-docker", () => {
  it("ROTATE-LOCAL-OLD-TOKEN-REFUSED: a new container of the live revision serves the new token and refuses the old one", async () => {
    await deploy({ env: { GREETING: "hello" }, secrets: { ROTATE_SECRET: "rotate-secret-value" }, drainTimeoutS: 20 });
    const old = token(), before = live()!, mark = fake.calls.length;
    expect(await served(old)).toBe(200);
    const result = await rotate();
    const next = token();
    expect(next).not.toBe(old);
    expect(next).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(statSync(tokenFile()).mode & 0o777).toBe(0o600);
    expect(await served(next)).toBe(200);
    expect(await served(old)).toBe(401);
    expect(result).toMatchObject({ name: NAME, revision: 1, url: `http://127.0.0.1:${PORT}`, container: NAMES.container(1), tokenFile: tokenFile(), managed: false });
    // A new container (a fresh docker run of the recorded image), not a restart: no build, the old one removed by id.
    expect(since(mark).filter((args) => args[0] === "build" || args[0] === "restart")).toEqual([]);
    const runs = since(mark).filter((args) => args[0] === "run" && args.includes("--detach"));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain(NAMES.image(1));
    expect(live()!.id).not.toBe(before.id);
    expect([...fake.containers.values()].some((item) => item.id === before.id)).toBe(false);
    expect(since(mark)).toContainEqual(["rm", "--force", before.id!]);
    // The old container drained with its own window, then moved aside by id before the new one took its name.
    expect(since(mark)).toContainEqual(["stop", "--time", "20", NAMES.container(1)]);
    expect(since(mark).find((args) => args[0] === "rename")?.[1]).toBe(before.id);
    // The live container's settings and secrets carry over; the image's own env is not pinned; values never on argv.
    expect(live()!.env).toMatchObject({ GREETING: "hello", ROTATE_SECRET: "rotate-secret-value" });
    expect(Object.hasOwn(live()!.env!, "NODE_VERSION")).toBe(false);
    expect(runs[0]!.join(" ")).not.toContain("rotate-secret-value");
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(1);
    expect(record.revisions.map((item) => [item.revision, item.status])).toEqual([[1, "live"]]);
    expect(record.revisions[0]).toMatchObject({ drainTimeoutS: 20 });
  });

  it("ROTATE-TOKEN-KEEPS-ENV serves the live revision's recorded settings and secret names, and records them unchanged", async () => {
    await deploy({ env: { GREETING: "hello" }, secrets: { ROTATE_SECRET: "rotate-secret-value" } });
    const before = readLocalRecord(root, NAME)!.revisions[0]!.environment, mark = fake.calls.length;
    await rotate();
    expect(before).toEqual({ env: { GREETING: "hello" }, secrets: ["ROTATE_SECRET"] });
    expect(readLocalRecord(root, NAME)!.revisions[0]!.environment).toEqual(before);
    const run = since(mark).find((args) => args[0] === "run" && args.includes("--detach"))!;
    expect(run).toContain("GREETING=hello");
    expect(run).toContain("ROTATE_SECRET");
    expect(run).not.toContain("GREETING");
    expect(run.join(" ")).not.toContain("rotate-secret-value");
  });

  it("ROTATE-TOKEN-NEVER-SIGNS-UNPROVEN: an edited live entry (its names no longer match its MAC) is served again but left unsigned", async () => {
    const { revisionSecretsProven } = await import("./local-revision-mac.js");
    await deploy({ env: { GREETING: "hello" }, secrets: { ROTATE_SECRET: "rotate-secret-value" } });
    expect(revisionSecretsProven({ projectRoot: root, name: NAME, revision: readLocalRecord(root, NAME)!.revisions[0]! })).toBe(true);
    // The record now calls a setting key of the live container a secret: names the container holds, but not the ones this machine signed.
    const raw = JSON.parse(readFileSync(recordFile(), "utf8"));
    raw.revisions[0].environment = { env: {}, secrets: ["GREETING", "ROTATE_SECRET"] };
    writeFileSync(recordFile(), `${JSON.stringify(raw, null, 2)}\n`);
    // Changed expectation: rotate-token now requires the live entry's secrets MAC whatever its secret-name count, so the edited
    // entry is refused (it was served again and re-recorded without its MAC); nothing is run and the record is left as edited.
    const edited = readFileSync(recordFile(), "utf8"), oldToken = token(), mark = fake.calls.length;
    await expect(rotate()).rejects.toThrow(`Revision 1 of ${NAME} cannot be verified as written on this machine`);
    expect(since(mark).filter((args) => args[0] === "run" || args[0] === "stop" || args[0] === "rm")).toEqual([]);
    expect(token()).toBe(oldToken);
    expect(readFileSync(recordFile(), "utf8")).toBe(edited);
    const entry = readLocalRecord(root, NAME)!.revisions[0]!;
    expect(entry.environment?.secrets).toEqual(["GREETING", "ROTATE_SECRET"]);
    expect(revisionSecretsProven({ projectRoot: root, name: NAME, revision: entry })).toBe(false);
  });

  it("ROTATE-TOKEN-NOT-A-ROLLBACK: the live revision it serves again is not marked as rolled back to, and an earlier rollback's marks stay as they were", async () => {
    await deploy();
    await rotate();
    expect(Object.keys(readLocalRecord(root, NAME)!.revisions[0]!).filter((key) => key.startsWith("rolledBack"))).toEqual([]);
    // A record whose live revision an earlier rollback made live again (from r4) keeps saying so, with that rollback's time.
    const file = JSON.parse(readFileSync(recordFile(), "utf8")) as { revisions: Record<string, unknown>[] };
    Object.assign(file.revisions[0]!, { rolledBackAt: "2026-11-01T00:00:00.000Z", rolledBackFrom: 4 });
    writeFileSync(recordFile(), JSON.stringify(file, null, 2));
    await rotate();
    expect(readLocalRecord(root, NAME)!.revisions[0]).toMatchObject({ rolledBackAt: "2026-11-01T00:00:00.000Z", rolledBackFrom: 4 });
  });

  it("ROTATE-LOCAL-NEVER-PRINTS-VALUE: neither token reaches the result, the log or a Docker argument list", async () => {
    await deploy();
    const old = token(), lines: string[] = [], mark = fake.calls.length;
    const result = await rotate({ log: (line) => lines.push(line) });
    const next = token();
    expect(lines.length).toBeGreaterThan(0);
    const outputs = [JSON.stringify(result), ...lines, ...since(mark).map((args) => args.join(" "))].join("\n");
    for (const value of [old, next, serveTokenDigest(next)]) expect(outputs).not.toContain(value);
    expect(result.tokenFile).toBe(tokenFile());
  });

  it("ROTATE-LOCAL-FAILURE-KEEPS-OLD: a new container that does not become healthy leaves the old token and container serving", async () => {
    await deploy();
    const old = token(), before = live()!;
    fake.fail(1);
    await expect(rotate()).rejects.toThrow(`Revision 1 of ${NAME} did not become healthy`);
    expect(token()).toBe(old);
    expect(statSync(tokenFile()).mode & 0o777).toBe(0o600);
    expect(live()).toMatchObject({ id: before.id, running: true });
    expect(await served(old)).toBe(200);
    expect(fake.containers.size).toBe(1);
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(1);
    expect(record.revisions.map((item) => [item.revision, item.status])).toEqual([[1, "live"]]);
    // A docker run that fails outright keeps the old one too.
    fake.fail(1, "run");
    await expect(rotate()).rejects.toThrow();
    expect(token()).toBe(old);
    expect(live()).toMatchObject({ id: before.id, running: true });
    expect(fake.containers.size).toBe(1);
    expect(await served(old)).toBe(200);
  });

  it("ROTATE-LOCAL-MANAGED: a managed deployment rotates through its restore path, and a failure keeps the old token serving", async () => {
    await deploy(managed(PORT));
    const old = token(), before = readLocalRecord(root, NAME)!.managed!.containerId;
    const result = await rotate();
    expect(result).toMatchObject({ revision: 1, managed: true });
    const next = token(), record = readLocalRecord(root, NAME)!;
    expect(next).not.toBe(old);
    expect(record.current).toBe(1);
    expect(record.managed!.containerId).not.toBe(before);
    expect(record.managed!.receipt.runtime.revision).toBe(1);
    expect(await served(next)).toBe(200);
    expect(await served(old)).toBe(401);
    expect([...fake.containers.values()].some((item) => item.id === before)).toBe(false);
    // A replacement that does not come up: the old token file is back and the served project accepts it again.
    const kept = readLocalRecord(root, NAME)!.managed!.containerId;
    let boots = 0;
    const healthy = vi.mocked(waitForHealth).getMockImplementation()!;
    vi.mocked(waitForHealth).mockImplementation(async (base, options) => {
      if (++boots <= 2) throw new Error("scripted: the new-token boots (the restore path tries two) do not become healthy");
      return healthy(base, options);
    });
    await expect(rotate()).rejects.toThrow("Revision 1 is serving again with the old token.");
    expect(token()).toBe(next);
    expect(await served(next)).toBe(200);
    expect(readLocalRecord(root, NAME)!.current).toBe(1);
    expect(readLocalRecord(root, NAME)!.managed!.containerId).not.toBe(kept);
  });

  it("ROTATE-LOCAL-REFUSALS: nothing live, another prefix, a stopped deployment or no token file are refused before Docker runs", async () => {
    await expect(rotate()).rejects.toThrow(`${NAME} has no live revision`);
    expect(fake.calls).toEqual([]);
    await deploy();
    const mark = fake.calls.length, saved = readFileSync(recordFile(), "utf8");
    await expect(rotate({ prefix: "other" })).rejects.toThrow(`pass --prefix ${PREFIX}`);
    writeFileSync(recordFile(), JSON.stringify({ ...JSON.parse(saved), stopped: { requestedAt: "2026-11-20T00:00:00.000Z", by: "test" } }));
    await expect(rotate()).rejects.toThrow("is stopped");
    writeFileSync(recordFile(), saved);
    writeFileSync(tokenFile(), "not a token\n", { mode: 0o600 });
    await expect(rotate()).rejects.toThrow("no readable access token");
    expect(readFileSync(tokenFile(), "utf8")).toBe("not a token\n");
    expect(since(mark).filter((args) => ["stop", "rm", "run", "start", "rename"].includes(args[0]!))).toEqual([]);
  });
});

// Follow-up to the GAP16 platform digest: the platform credential digest is independent of the serve token, so a rotation
// carries it to the new container unchanged. A new token whose digest would equal it is refused before anything changes
// (the server would not start with the two equal). RED-* rows fail on fc912fa5 (the unmanaged rotation drops the digest;
// neither path refuses an equal one); CONTROL-* rows hold there. A deploy refuses the name as a setting or a secret, so the
// fixtures seed it straight into the scripted container's env, as a container started with it reports it.
// The platform token digest (OMEGA_SERVE_PLATFORM_TOKEN_DIGEST) is kept and refused in the same way.
describe.each(["OMEGA_PLATFORM_CREDENTIAL_DIGEST", "OMEGA_SERVE_PLATFORM_TOKEN_DIGEST"])("omega deploy rotate-token --local-docker keeps %s", (PLATFORM_ENV) => {
  const EQUAL = `The new access token's digest equals ${PLATFORM_ENV}; the token was not rotated and nothing was changed. Run the command again.`;
  // Digests of short words and a token of the Studio form (43 base64url characters), built at run time.
  const PLATFORM_DIGEST = serveTokenDigest("platform");
  const NEXT = "rotate-fixture".padEnd(43, "x");
  const byId = (id: string) => [...fake.containers.values()].find((item) => item.id === id);
  const managedLive = () => byId(readLocalRecord(root, NAME)!.managed!.containerId);
  const changes = (mark: number) => since(mark).filter((args) => ["stop", "rm", "run", "start", "rename"].includes(args[0]!));
  /** One rotation whose new token is NEXT: undefined when it went through, else the refusal's message. */
  async function rotateToNext(): Promise<string | undefined> {
    const mint = vi.spyOn(tokens, "mintServeToken").mockReturnValueOnce(NEXT);
    try {
      return await rotate().then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error));
    } finally { mint.mockRestore(); }
  }

  it("RED-ROTATE-PLATFORM-KEPT: an unmanaged rotation carries the platform digest to the new container, by name only", async () => {
    await deploy({ env: { GREETING: "hello" } });
    live()!.env![PLATFORM_ENV] = PLATFORM_DIGEST;
    const mark = fake.calls.length;
    await rotate();
    const next = token();
    expect(await served(next)).toBe(200);
    expect(live()!.env).toMatchObject({ GREETING: "hello", [PLATFORM_ENV]: PLATFORM_DIGEST });
    const runs = since(mark).filter((args) => args[0] === "run" && args.includes("--detach"));
    expect(runs).toHaveLength(1);
    // Like a secret: the name on argv, the value through docker's own environment.
    expect(runs[0]!.filter((arg, index) => runs[0]![index - 1] === "--env" && arg.startsWith(PLATFORM_ENV))).toEqual([PLATFORM_ENV]);
    expect(runs[0]!.join(" ")).not.toContain(PLATFORM_DIGEST);
  });

  it("RED-ROTATE-PLATFORM-EQUAL-REFUSED: an unmanaged rotation whose new token's digest equals the platform digest changes nothing", async () => {
    await deploy();
    const old = token(), before = live()!, hex = serveTokenDigest(NEXT).slice("sha256:".length);
    for (const [label, value] of [["as written", serveTokenDigest(NEXT)], ["upper case, padded", ` sha256:${hex.toUpperCase()} `]] as const) {
      before.env![PLATFORM_ENV] = value;
      const mark = fake.calls.length;
      const message = await rotateToNext();
      expect(message, label).toBe(EQUAL);
      expect(message!.toLowerCase()).not.toContain(hex);
      expect(changes(mark)).toEqual([]);
      expect(token()).toBe(old);
      expect(live()).toMatchObject({ id: before.id, running: true });
      expect(await served(old)).toBe(200);
    }
  });

  it("RED-ROTATE-MANAGED-PLATFORM-EQUAL-REFUSED: a managed rotation whose new token's digest equals the platform digest changes nothing", async () => {
    await deploy(managed(PORT));
    const old = token(), before = readLocalRecord(root, NAME)!.managed!.containerId;
    managedLive()!.env![PLATFORM_ENV] = serveTokenDigest(NEXT);
    const mark = fake.calls.length;
    expect(await rotateToNext()).toBe(EQUAL);
    expect(changes(mark)).toEqual([]);
    expect(token()).toBe(old);
    expect(readLocalRecord(root, NAME)!.managed!.containerId).toBe(before);
    expect(readLocalRecord(root, NAME)!.pendingBootstrap).toBeUndefined();
    expect(byId(before)).toMatchObject({ running: true });
    expect(await served(old)).toBe(200);
  });

  it("CONTROL-ROTATE-MANAGED-PLATFORM-KEPT: a managed rotation keeps the platform digest through its restore path", async () => {
    await deploy(managed(PORT));
    managedLive()!.env![PLATFORM_ENV] = PLATFORM_DIGEST;
    await rotate();
    expect(await served(token())).toBe(200);
    expect(managedLive()!.env![PLATFORM_ENV]).toBe(PLATFORM_DIGEST);
  });

  it("CONTROL-ROTATE-NO-PLATFORM: without a platform digest a rotation sets none, as before; a distinct one is not refused", async () => {
    await deploy({ env: { GREETING: "hello" } });
    const mark = fake.calls.length;
    await rotate();
    expect(await served(token())).toBe(200);
    expect(Object.hasOwn(live()!.env!, PLATFORM_ENV)).toBe(false);
    expect(since(mark).filter((args) => args[0] === "run").flat()).not.toContain(PLATFORM_ENV);
    // A different new token passes the equality check: the minted token's digest is not the platform digest.
    live()!.env![PLATFORM_ENV] = PLATFORM_DIGEST;
    expect(await rotateToNext()).toBeUndefined();
    expect(token()).toBe(NEXT);
  });
});
