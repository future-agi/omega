import { readFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, vi } from "vitest";
import type { DockerResult, DockerRunner } from "../docker-runner.js";
import { controlExecFake } from "./control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "../dockerfile.js";
import { waitForHealth } from "../health-wait.js";
import { deployLocalDocker, type LocalDockerDeployOptions } from "../local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord } from "../local-record.js";

const FIXTURE = fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url));
export const NAME = "serve-fixture";
export const PREFIX = DEFAULT_RESOURCE_PREFIX;
export const NAMES = localNames(PREFIX, NAME);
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

/** Stateful scripted Docker: images, containers and volumes as a deploy, a rollback and a teardown see them. */
function fakeDocker() {
  const calls: string[][] = [];
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id?: string; image?: string }>();
  const volumes = new Map<string, { labels: Labels; createdAt?: string }>();
  const images = new Set<string>();
  const imageLabels = new Map<string, Labels>();
  const imageIds = new Map<string, string>();
  /** Images that are not this deployment's (another deployment's, or the caller's own): by tag, with the labels they carry. */
  const foreign = new Map<string, Labels>();
  let identity = 0;
  let failedRevision: number | undefined;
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
      if (args.includes("{{json .Config.Labels}}")) return result(JSON.stringify(foreign.get(tag) ?? imageLabels.get(tag) ?? {}));
      // The built image's own labels (owner among them), as revisionNamesProvenHere reads them.
      return result(JSON.stringify({ id: imageId(tag), labels: foreign.get(tag) ?? { ...imageLabels.get(tag), [LABELS.prefix]: PREFIX, [LABELS.name]: NAME }, tags: [tag] }));
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result([...images].filter((image) => !foreign.has(image) || matches(image, foreign.get(image)!, args)).map((image) => format === "{{.Tag}}" ? image.split(":")[1]!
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
        return result(JSON.stringify({ id: item.id, image: item.image, labels: item.labels }));
      }
      if (format.includes(".CreatedAt") && !("running" in item)) {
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
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args) });
      return result(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return result(JSON.stringify(SBOM));
    if (args[0] === "run" && args.includes("--detach")) {
      const labels = labelsFrom(args);
      const id = String(++identity).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, {
        labels, running: Number(labels[LABELS.revision]) !== failedRevision, id,
        // The id of the image it was run from, as Docker reports it in .Image.
        image: (() => { const tag = args.find((arg) => images.has(arg)); return tag === undefined ? undefined : imageId(tag); })(),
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
    if (args[0] === "network" && args[1] === "rm") return OK;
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
  return {
    docker: controlExecFake().wrap(docker), calls, containers, images,
    /** Puts an image on the host that is not this deployment's, carrying `labels` (none by default). */
    foreignImage(tag: string, labels: Labels = {}) { images.add(tag); foreign.set(tag, labels); },
    fail(revision: number | undefined) { failedRevision = revision; },
    fetch(url: string) {
      const port = Number(new URL(url).port);
      const live = [...containers.values()].find((item) => item.running && item.port === port);
      if (live === undefined) return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      return new Response(JSON.stringify(url.endsWith("/health")
        ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: Number(live.labels[LABELS.revision]) } }
        : { entries: [{ id: "greet", status: "ready", loadError: null }] }), { status: 200 });
    }
  };
}

let temporary: string;
export let root: string;
export let fake: ReturnType<typeof fakeDocker>;
beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-local-image-history-"));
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

export const common = () => ({ projectPath: root, name: NAME, docker: fake.docker, healthTimeoutMs: 1 });
export const deploy = (extra: Partial<LocalDockerDeployOptions> = {}) => deployLocalDocker({ ...common(), port: PORT, ...extra });
export const deployTimes = async (count: number) => { for (let index = 0; index < count; index += 1) await deploy(); };
/** The revision numbers whose `r<N>` image the double still holds, ascending. */
export const keptImages = () => [...fake.images].filter((tag) => tag.startsWith(`${NAMES.repository}:r`))
  .map((tag) => Number(tag.slice(NAMES.repository.length + 2))).sort((a, b) => a - b);
export const imageRemovals = (mark: number) => fake.calls.slice(mark).filter((args) => args[0] === "image" && args[1] === "rm");
/** The revisions the record marks as having lost their image, ascending. */
export const markedRemoved = () => readLocalRecord(root, NAME)!.revisions
  .filter((item) => (item as unknown as Record<string, unknown>).imageRemoved === true).map((item) => item.revision).sort((a, b) => a - b);
