import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cp, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { localDockerList } from "./local-docker-list.js";
import { waitForHealth } from "./health-wait.js";

import { changeLocalDockerEnv, deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord, writeLocalRecord } from "./local-record.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const PREFIX = DEFAULT_RESOURCE_PREFIX;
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
function fakeDocker() {
  const calls: string[][] = [];
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id?: string }>();
  const volumes = new Map<string, { labels: Labels; createdAt: string }>();
  const images = new Set<string>();
  const imageLabels = new Map<string, Labels>();
  const imageIds = new Map<string, string>();
  let identity = 0;
  const imageId = (tag: string) => {
    if (!imageIds.has(tag)) imageIds.set(tag, `sha256:${String(++identity).padStart(64, "0")}`);
    return imageIds.get(tag)!;
  };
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
          [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT
        }, Env: ["NODE_VERSION=22.23.3"] } }]));
      }
      const tag = [...images].find((item) => imageId(item) === args.at(-1) || item === args.at(-1));
      if (tag === undefined) return { code: 1, stdout: "", stderr: `Error: No such image: ${args.at(-1)}` };
      if (args.includes("{{json .Config.Labels}}")) return result(JSON.stringify(imageLabels.get(tag) ?? {}));
      if (args.some((arg) => arg.includes('"labels":{{json .Config.Labels}}'))) return result(JSON.stringify({ id: imageId(tag), labels: imageLabels.get(tag) ?? {} }));
      return result(JSON.stringify({ id: imageId(tag), labels: imageLabels.get(tag) ?? {},
        tags: tag.endsWith(":<none>") ? [] : [tag] }));
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result([...images].filter((image) => matches(image, imageLabels.get(image) ?? {}, args)).map((image) => format === "{{.Tag}}" ? image.split(":")[1]!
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
        return result(JSON.stringify({ id: item.id, labels: item.labels, ...(format.includes(".Image") ? { image: imageId(localNames(PREFIX, item.labels[LABELS.name]!).image(Number(item.labels[LABELS.revision]))) } : {}) }));
      }
      if (format.includes(".CreatedAt") && "createdAt" in item) {
        return result(JSON.stringify({ createdAt: item.createdAt, labels: item.labels }));
      }
      if (format.includes("Labels")) return result(JSON.stringify(item.labels));
      const running = containers.get(name)?.running === true;
      if (format.includes(".State.Status")) return result(running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${running} 0` : String(running));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), createdAt: `created-${++identity}` });
      return result(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return result(JSON.stringify(SBOM));
    if (args[0] === "run" && args.includes("--detach")) {
      const labels = labelsFrom(args);
      const id = String(++identity).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, {
        labels, running: true, id,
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
    docker, calls,
    fetch(url: string) {
      const port = Number(new URL(url).port);
      const live = [...containers.values()].find((item) => item.running && item.port === port);
      return new Response(JSON.stringify(url.endsWith("/health")
        ? { status: "ok", worker: "ready", deployment: { name: live?.labels[LABELS.name], revision: Number(live?.labels[LABELS.revision]) } }
        : { entries: [] }), { status: live === undefined ? 503 : 200 });
    }
  };
}

let temporary: string;
let root: string;
let fake: ReturnType<typeof fakeDocker>;

beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-deploy-environments-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = fakeDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockImplementation(async (base, options = {}) => {
    const response = await fetch(`${base}/health`);
    const body = await response.json();
    if (!response.ok || (options.revision !== undefined && body.deployment?.revision !== options.revision)) throw new Error("Revision is not healthy");
    return body;
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});

function options(environment: string, port: number) {
  return { projectPath: root, name: `api-${environment}`, docker: fake.docker, port, healthTimeoutMs: 1,
    deploymentEnvironment: { environment, environmentOf: "api" } } satisfies LocalDockerDeployOptions;
}

it("isolates environment revisions, token files, secrets and env-set settings", async () => {
  const stage = options("staging", 43151), prod = options("production", 43152);
  const staging = await deployLocalDocker({ ...stage, secrets: { STAGE_KEY: "staging-value" } });
  const production = await deployLocalDocker({ ...prod, secrets: { PROD_KEY: "production-value" } });
  expect([staging.revision, production.revision]).toEqual([1, 1]);
  expect(staging.volume).not.toBe(production.volume);
  expect(staging.tokenFile).not.toBe(production.tokenFile);
  expect(await readFile(staging.tokenFile, "utf8")).not.toBe(await readFile(production.tokenFile, "utf8"));
  expect(readLocalRecord(root, prod.name)).toMatchObject({ environment: "production", environmentOf: "api", current: 1, revisions: [
    { environment: { env: {}, secrets: ["PROD_KEY"] } }
  ] });
  const next = await changeLocalDockerEnv({ projectPath: root, name: stage.name, docker: fake.docker, set: { FEATURE: "demo" }, secrets: { STAGE_KEY: "staging-value" } });
  expect(next.revision).toBe(2);
  await deployLocalDocker({ ...stage, secrets: { STAGE_KEY: "staging-value" } });
  const record = readLocalRecord(root, stage.name)!;
  expect(record).toMatchObject({ environment: "staging", environmentOf: "api", current: 3 });
  for (const entry of record.revisions.slice(1)) {
    expect(entry.environment).toEqual({ env: { FEATURE: "demo" }, secrets: ["STAGE_KEY"] });
    expect(entry.envSetSettings).toEqual(["FEATURE"]);
  }
  expect(readLocalRecord(root, prod.name)?.current).toBe(1);
  const boot = (name: string) => fake.calls.find((args) => args[0] === "run" && args[args.indexOf("--name") + 1] === name);
  expect(boot(production.container)).toContain("OMEGA_DEPLOY_ENV=production");
  expect(boot(next.container)).toContain("OMEGA_DEPLOY_ENV=staging");
  expect(boot(next.container)).not.toContain("staging-value");
  expect(JSON.stringify(record)).not.toContain("staging-value");
});

it("refuses both directions of a key collision before Docker calls", async () => {
  const stage = options("staging", 43153);
  const { deploymentEnvironment, ...unscoped } = stage;
  const record = { schema: "omega-local-deployment/1" as const, name: stage.name, prefix: PREFIX, port: stage.port,
    volume: localNames(PREFIX, stage.name).volume, studio: false, current: null, revisions: [] };
  writeLocalRecord(root, record);
  await expect(deployLocalDocker(stage)).rejects.toThrow("a deployment without an environment");
  const prod = options("production", 43154);
  writeLocalRecord(root, { ...record, name: prod.name, ...prod.deploymentEnvironment });
  await expect(deployLocalDocker({ ...unscoped, name: prod.name })).rejects.toThrow("--name api --env-name production");
  const tools = { environment: "staging", environmentOf: "api-tools" };
  writeLocalRecord(root, { ...record, name: "api-tools-staging", ...tools });
  await expect(deployLocalDocker({ ...stage, name: "api-tools-staging", deploymentEnvironment: { environment: "tools-staging", environmentOf: "api" } }))
    .rejects.toThrow("the staging environment of api-tools");
  expect(fake.calls).toEqual([]);
});

it("lists scoped record metadata on project rows and owned host rows", async () => {
  const { name, port, deploymentEnvironment } = options("staging", 43156);
  const owner = createHash("sha256").update(await realpath(root)).digest("hex");
  writeLocalRecord(root, { schema: "omega-local-deployment/1", name, prefix: PREFIX, port, ...deploymentEnvironment,
    volume: localNames(PREFIX, name).volume, studio: false, current: 1, revisions: [] });
  function listWithOwners(rowOwner: string, all: boolean) {
    return localDockerList({ projectRoot: root, name, environment: "staging", all, docker: async () => ({ ...OK,
      stdout: [localNames(PREFIX, name).container(1), PREFIX, name, "1", "running", `127.0.0.1:${port}->8080/tcp`, rowOwner].join("\t") }) });
  }
  expect(await listWithOwners(owner, false)).toEqual([expect.objectContaining({ name, environment: "staging", revision: 1 })]);
  expect(await listWithOwners(owner, true)).toEqual([expect.objectContaining({ name, environment: "staging", revision: 1 })]);
  expect(await listWithOwners("foreign", true)).toEqual([]);
});

it("refuses setting the deployment stamp through user settings", async () => {
  await expect(deployLocalDocker({ ...options("staging", 43155), env: { OMEGA_DEPLOY_ENV: "spoof" } }))
    .rejects.toThrow("Remove it from settings and secrets");
  expect(fake.calls).toEqual([]);
});
