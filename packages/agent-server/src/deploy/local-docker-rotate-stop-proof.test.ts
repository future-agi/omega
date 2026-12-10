// B2P12-1: a managed rotate-token stops record.managed.containerId only once it is proven this deployment's live boot (a full id
// whose container carries this deployment's managed, prefix, name, owner and revision labels). A planted id naming any other
// container (a short id, or the full id of a container without this project's owner label) is refused with fixed text and never
// stopped. The scripted Docker double is local-docker-rotate-token.test.ts's, copied verbatim.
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
import { deployLocalDocker, LiveRevisionUnproven, type LocalDockerDeployOptions } from "./local-docker.js";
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


describe("omega deploy rotate-token --local-docker stops only a proven managed boot", () => {
  const STRANGER = "e".repeat(64);
  /** Plants a containerId into the record's managed entry, as a copied or edited record could carry it. */
  function plant(containerId: string): void {
    const file = recordFile();
    const raw = JSON.parse(readFileSync(file, "utf8")) as { managed: { containerId: string } };
    raw.managed.containerId = containerId;
    writeFileSync(file, JSON.stringify(raw));
    expect(readLocalRecord(root, NAME)!.managed!.containerId).toBe(containerId);
  }
  async function refused(): Promise<unknown> {
    return rotate().then(() => undefined, (error: unknown) => error);
  }
  const stops = (mark: number) => since(mark).filter((args) => ["stop", "rm", "kill", "rename", "run", "start"].includes(args[0]!));

  it("RED-ROTATE-STOP-SHORT-ID: a planted short id is never handed to docker stop", async () => {
    await deploy(managed(PORT));
    const old = token();
    fake.containers.set("user-db", { labels: {}, running: true, port: 5432, id: STRANGER });
    plant(STRANGER.slice(0, 12));
    const mark = fake.calls.length;
    const error = await refused();
    expect(error).toBeInstanceOf(LiveRevisionUnproven);
    expect(String((error as Error).message)).not.toContain(STRANGER.slice(0, 12));
    expect(stops(mark)).toEqual([]);
    expect(fake.containers.get("user-db")!.running).toBe(true);
    expect(token()).toBe(old);
  });

  it("RED-ROTATE-STOP-FOREIGN-FULL-ID: the full id of a container without this deployment's owner label is not stopped", async () => {
    await deploy(managed(PORT));
    const old = token();
    fake.containers.set("user-db", { labels: {}, running: true, port: 5432, id: STRANGER });
    plant(STRANGER);
    const mark = fake.calls.length;
    const error = await refused();
    expect(error).toBeInstanceOf(LiveRevisionUnproven);
    expect(String((error as Error).message)).not.toContain(STRANGER);
    expect(stops(mark)).toEqual([]);
    expect(fake.containers.get("user-db")!.running).toBe(true);
    expect(token()).toBe(old);
  });

  it("CONTROL-ROTATE-STOP-OTHER-OWNER: a container labelled for this deployment but another project's owner is refused, not stopped", async () => {
    await deploy(managed(PORT));
    const live = [...fake.containers.values()].find((item) => item.id === readLocalRecord(root, NAME)!.managed!.containerId)!;
    fake.containers.set("other-project", { labels: { ...live.labels, [LABELS.owner]: "0".repeat(64) }, running: true, port: 5433, id: STRANGER });
    plant(STRANGER);
    const mark = fake.calls.length;
    await expect(rotate()).rejects.toThrow();
    expect(stops(mark)).toEqual([]);
    expect(fake.containers.get("other-project")!.running).toBe(true);
  });

  it("RED-ROTATE-STOP-OTHER-DEPLOYMENT: this project's managed boot of another deployment (its name label differs) is not stopped", async () => {
    await deploy(managed(PORT));
    const live = [...fake.containers.values()].find((item) => item.id === readLocalRecord(root, NAME)!.managed!.containerId)!;
    fake.containers.set("other-app", { labels: { ...live.labels, [LABELS.name]: "other-app" }, running: true, port: 5434, id: STRANGER });
    plant(STRANGER);
    const mark = fake.calls.length;
    const error = await refused();
    expect(error).toBeInstanceOf(LiveRevisionUnproven);
    expect(String((error as Error).message)).not.toContain(STRANGER);
    expect(stops(mark)).toEqual([]);
    expect(fake.containers.get("other-app")!.running).toBe(true);
  });

  it("CONTROL-ROTATE-STOP-PROVEN: the deployment's own managed boot is stopped and replaced as before", async () => {
    await deploy(managed(PORT));
    const before = readLocalRecord(root, NAME)!.managed!.containerId;
    await expect(rotate()).resolves.toMatchObject({ managed: true });
    expect(fake.calls.some((args) => args[0] === "stop" && args.at(-1) === before)).toBe(true);
  });

  it("R2-ROTATE-IMAGE: the real managed container with a planted live image is refused before anything stops or starts", async () => {
    await deploy(managed(PORT));
    const old = token();
    const file = recordFile();
    const raw = JSON.parse(readFileSync(file, "utf8")) as { current: number; revisions: { revision: number; image: string }[] };
    raw.revisions = raw.revisions.map((item) => item.revision === raw.current ? { ...item, image: "postgres:16" } : item);
    writeFileSync(file, JSON.stringify(raw));
    const mark = fake.calls.length;
    const error = await refused();
    expect(error).toBeInstanceOf(LiveRevisionUnproven);
    expect(String((error as Error).message)).not.toContain("postgres:16");
    expect(stops(mark)).toEqual([]);
    expect(fake.calls.slice(mark).some((args) => args.includes("postgres:16"))).toBe(false);
    expect(token()).toBe(old);
  });
});
