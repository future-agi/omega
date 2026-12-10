// A failed local image build leaves no container behind (every build passes --force-rm), and a container one left
// behind is removed only when it is provably this deployment's own stopped build container; otherwise the refusal
// names it as this deployment's leftover with the exact docker rm. Docker is the stateful fake from
// local-docker-ownership.test.ts, extended with container state, a container's image and each build's Dockerfile.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { deployLocalDocker } from "./local-docker.js";
import { assertLocalNamespaceOwner } from "./local-docker-ops.js";
import { projectBuildArgs } from "./local-images.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord, writeLocalRecord } from "./local-record.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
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
  const containers = new Map<string, { labels: Labels; running: boolean; id?: string; state?: string; image?: string }>();
  const builtImages = new Map<string, Labels>();
  const builtTags = new Map<string, unknown>();
  const inspectFails = new Set<string>();
  const dockerfiles: string[] = [];
  const volumes = new Map<string, { labels: Labels; runs: string[]; createdAt?: string }>();
  const images = new Set<string>();
  const imageIds = new Map<string, string>();
  let identity = 0;
  const imageId = (tag: string) => {
    if (!imageIds.has(tag)) imageIds.set(tag, `sha256:${String(++identity).padStart(64, "0")}`);
    return imageIds.get(tag)!;
  };
  let revision = 0;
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
      if (inspectFails.has(args.at(-1)!)) return { code: 1, stdout: "", stderr: "Error response from daemon: cannot inspect" };
      const built = builtImages.get(args.at(-1)!);
      if (built !== undefined) return result(JSON.stringify({ id: args.at(-1), labels: built, tags: builtTags.has(args.at(-1)!) ? builtTags.get(args.at(-1)!) : [] }));
      const tag = [...images].find((item) => imageId(item) === args.at(-1) || item === args.at(-1));
      if (tag === undefined) return { code: 1, stdout: "", stderr: "No such image" };
      return result(JSON.stringify({ id: imageId(tag), labels: { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME },
        tags: tag.endsWith(":<none>") ? [] : [tag] }));
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result([...images].map((image) => format === "{{.Tag}}" ? image.split(":")[1]!
        : format === "{{.ID}}" ? imageId(image) : image).join("\n"));
    }
    if (args[0] === "build") {
      dockerfiles.push(readFileSync(path.join(args.at(-1)!, "Dockerfile"), "utf8"));
      images.add(args[args.indexOf("--tag") + 1]!);
      return OK;
    }
    if (args[0] === "container" && args[1] === "ls") {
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
      if (format.includes(".State.Status") && "running" in item) {
        item.id ??= String(++identity).padStart(64, "0");
        return result(JSON.stringify({ id: item.id, labels: item.labels, state: item.state ?? (item.running ? "running" : "exited"), image: item.image ?? "" }));
      }
      if (format.includes(".Id") && "running" in item) {
        item.id ??= String(++identity).padStart(64, "0");
        return result(JSON.stringify({ id: item.id, labels: item.labels }));
      }
      if (format.includes(".CreatedAt") && "runs" in item) {
        item.createdAt ??= `created-${++identity}`;
        return result(JSON.stringify({ createdAt: item.createdAt, labels: item.labels }));
      }
      if (format.includes("Labels")) return result(JSON.stringify(item.labels));
      const running = containers.get(name)?.running === true;
      return result(format.includes("RestartCount") ? `${running} 0` : String(running));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      // Docker never relabels an existing volume on `volume create`.
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), runs: [] });
      return result(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return result(JSON.stringify(SBOM));
    if (args[0] === "run" && args.includes("--detach")) {
      const labels = labelsFrom(args);
      const id = String(++identity).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, { labels, running: true, id });
      revision = Number(labels[LABELS.revision]);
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
    if (args[0] === "logs") return OK;
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  return { docker: controlExecFake().wrap(docker), calls, containers, volumes, images, imageIds, imageId, builtImages, builtTags, inspectFails, dockerfiles, revision: () => revision };
}

let temporary: string;
let a: string;
let fake: ReturnType<typeof fakeDocker>;
let owner: string;

beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-deploy-leftover-"));
  a = path.join(temporary, "a");
  await cp(FIXTURE, a, { recursive: true });
  owner = createHash("sha256").update(realpathSync(a)).digest("hex");
  fake = fakeDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/health")
    ? { status: "ok", deployment: { name: NAME, revision: fake.revision() } } : { entries: [] }), { status: 200 })));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});

const LEFTOVER = "vigorous_diffie";
const LEFTOVER_IMAGE = `sha256:${"c".repeat(64)}`;
const deploy = (log?: (line: string) => void) => deployLocalDocker({ projectPath: a, port: 43123, docker: fake.docker, healthTimeoutMs: 1, ...(log === undefined ? {} : { log }) });
/** A container a failed classic build left: the image's labels (the Dockerfile's first instruction), a random name. */
function leave(options: { readonly owner?: string | null; readonly state?: string; readonly name?: string; readonly imageOwner?: string | null } = {}) {
  const ownerLabel = options.owner === undefined ? owner : options.owner;
  const labels: Labels = { [LABELS.managed]: "local-docker", [LABELS.prefix]: PREFIX, [LABELS.name]: NAME, [LABELS.revision]: "2", [LABELS.bundle]: "b".repeat(64),
    ...(ownerLabel === null ? {} : { [LABELS.owner]: ownerLabel }) };
  const imageOwner = options.imageOwner === undefined ? ownerLabel : options.imageOwner;
  fake.builtImages.set(LEFTOVER_IMAGE, { ...labels, ...(imageOwner === null ? {} : { [LABELS.owner]: imageOwner }) });
  const state = options.state ?? "created";
  fake.containers.set(options.name ?? LEFTOVER, { labels, running: state === "running", state, image: LEFTOVER_IMAGE });
}
const check = () => assertLocalNamespaceOwner(fake.docker, a, PREFIX, NAME, readLocalRecord(a, NAME));
const removed = (name: string) => fake.calls.some((args) => args[0] === "rm" && args.includes(fake.containers.get(name)?.id ?? name));
const leftoverRefusal = (id: string) => `Docker namespace ${NAMES.repository} contains ${LEFTOVER}, which a build of this deployment appears to have left behind. ` +
  `Remove it with docker rm ${id}, then deploy again.`;

describe("a container a failed local image build left behind", () => {
  it("every local image build passes --force-rm, so the classic builder removes a failed step's container", async () => {
    expect(projectBuildArgs("omega-deploy-x:r1", "/ctx")).toContain("--force-rm");
    await deploy();
    const builds = fake.calls.filter((args) => args[0] === "build");
    expect(builds.length).toBeGreaterThan(0);
    for (const args of builds) expect(args).toContain("--force-rm");
  });

  it("the deployment's image carries this project's owner in its first LABEL, so a build's container proves whose it is", async () => {
    await deploy();
    const project = fake.dockerfiles.find((text) => text.includes(`${LABELS.revision}=`));
    expect(project).toBeDefined();
    const label = project!.split("\n").find((line) => line.startsWith("LABEL ") && line.includes(LABELS.name));
    expect(label).toContain(`${LABELS.owner}="${owner}"`);
  });

  it("an owned, created leftover is removed with one log line and the deploy proceeds", async () => {
    await deploy();
    leave();
    const id = (fake.containers.get(LEFTOVER)!.id = "d".repeat(64));
    const lines: string[] = [];
    await expect(deploy((line) => lines.push(line))).resolves.toMatchObject({ revision: 2 });
    expect(fake.containers.has(LEFTOVER)).toBe(false);
    expect(fake.calls).toContainEqual(["rm", id]);
    expect(lines.filter((line) => line.includes("left behind"))).toEqual([`Removed a container a failed build of ${NAME} left behind (${id})`]);
  });

  it("an owned, exited leftover is removed too", async () => {
    await deploy();
    leave({ state: "exited" });
    await check();
    expect(fake.containers.has(LEFTOVER)).toBe(false);
  });

  it("a running labelled container is not removed and gets the docker rm refusal", async () => {
    await deploy();
    leave({ state: "running" });
    const id = (fake.containers.get(LEFTOVER)!.id = "e".repeat(64));
    await expect(check()).rejects.toThrow(leftoverRefusal(id));
    expect(fake.containers.has(LEFTOVER)).toBe(true);
    expect(fake.calls.some((args) => args[0] === "rm")).toBe(false);
  });

  it("a labelled container without the owner proof gets the docker rm refusal and stays, even when its image is this deployment's", async () => {
    await deploy();
    leave({ owner: null, imageOwner: owner });
    const id = (fake.containers.get(LEFTOVER)!.id = "f".repeat(64));
    await expect(check()).rejects.toThrow(leftoverRefusal(id));
    expect(fake.containers.has(LEFTOVER)).toBe(true);
  });

  it("an owned container whose image is not one this deployment built gets the docker rm refusal and stays", async () => {
    await deploy();
    leave({ imageOwner: null });
    fake.builtImages.set(LEFTOVER_IMAGE, { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME });
    const id = (fake.containers.get(LEFTOVER)!.id = "a".repeat(64));
    await expect(check()).rejects.toThrow(leftoverRefusal(id));
    expect(fake.containers.has(LEFTOVER)).toBe(true);
  });

  it("an unlabelled foreign container in the namespace keeps the distinct --name refusal", async () => {
    await deploy();
    fake.containers.set(`${NAMES.repository}-r9`, { labels: {}, running: false, state: "exited" });
    await expect(check()).rejects.toThrow(`Docker namespace ${NAMES.repository} contains ${NAMES.repository}-r9, which is not owned by this project. Pass a distinct --name or --prefix.`);
    expect(fake.containers.has(`${NAMES.repository}-r9`)).toBe(true);
  });

  it("another project's container with the same name labels but a different owner is untouched and refused as today", async () => {
    await deploy();
    leave({ owner: "0".repeat(64), state: "exited" });
    await expect(check()).rejects.toThrow(`Docker namespace ${NAMES.repository} contains ${LEFTOVER}, which is not owned by this project. Pass a distinct --name or --prefix.`);
    expect(fake.containers.has(LEFTOVER)).toBe(true);
    expect(fake.calls.some((args) => args[0] === "rm")).toBe(false);
  });

  it("a recorded revision container is not treated as a leftover, even stopped under a random name", async () => {
    await deploy();
    const record = readLocalRecord(a, NAME)!;
    const container = fake.containers.get(NAMES.container(1))!;
    fake.containers.delete(NAMES.container(1));
    fake.builtImages.set(LEFTOVER_IMAGE, { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME, [LABELS.owner]: owner });
    fake.containers.set(LEFTOVER, { ...container, running: false, state: "exited", image: LEFTOVER_IMAGE });
    writeLocalRecord(a, { ...record, revisions: record.revisions.map((item) => item.revision === 1 ? { ...item, container: LEFTOVER } : item) });
    fake.calls.length = 0;
    await check();
    expect(fake.containers.has(LEFTOVER)).toBe(true);
    expect(fake.calls.some((args) => args[0] === "rm")).toBe(false);
  });
});

describe("a labelled container whose image is a tagged image of this deployment (fi-security ruling)", () => {
  /** A container a person created from this deployment's FINAL tagged image: it inherits every image label, the owner's included. */
  function fromTagged(options: { readonly state?: string; readonly tags?: unknown } = {}) {
    const tag = NAMES.image(1);
    const id = fake.imageId(tag);
    const labels: Labels = { [LABELS.managed]: "local-docker", [LABELS.prefix]: PREFIX, [LABELS.name]: NAME, [LABELS.revision]: "1",
      [LABELS.bundle]: "b".repeat(64), [LABELS.owner]: owner };
    fake.builtImages.set(id, labels);
    fake.builtTags.set(id, options.tags ?? [tag]);
    const state = options.state ?? "exited";
    fake.containers.set(LEFTOVER, { labels, running: state === "running", state, image: id, id: "9".repeat(64) });
    return "9".repeat(64);
  }

  it("an exited container created from the deployment's tagged final image is refused with the docker rm line and not removed", async () => {
    await deploy();
    const id = fromTagged();
    fake.calls.length = 0;
    await expect(check()).rejects.toThrow(leftoverRefusal(id));
    expect(fake.containers.has(LEFTOVER)).toBe(true);
    expect(fake.calls.some((args) => args[0] === "rm")).toBe(false);
  });

  it("a created container from the deployment's tagged final image is refused on deploy too, and the deploy builds nothing", async () => {
    await deploy();
    const id = fromTagged({ state: "created" });
    fake.calls.length = 0;
    await expect(deploy()).rejects.toThrow(leftoverRefusal(id));
    expect(fake.containers.has(LEFTOVER)).toBe(true);
    expect(fake.calls.some((args) => args[0] === "rm" || args[0] === "build")).toBe(false);
  });

  it("a container from an image tagged in this deployment's namespace but no longer recorded is refused and not removed", async () => {
    await deploy();
    const id = fromTagged({ tags: [`${NAMES.repository}:r9`] });
    await expect(check()).rejects.toThrow(leftoverRefusal(id));
    expect(fake.containers.has(LEFTOVER)).toBe(true);
  });

  it("a container from an untagged intermediate image (RepoTags []) with this deployment's labels and owner is removed", async () => {
    await deploy();
    leave({ state: "exited" });
    fake.builtTags.set(LEFTOVER_IMAGE, []);
    const id = (fake.containers.get(LEFTOVER)!.id = "7".repeat(64));
    await check();
    expect(fake.containers.has(LEFTOVER)).toBe(false);
    expect(fake.calls).toContainEqual(["rm", id]);
  });

  it("a container whose image carries only a foreign tag (a person re-tagged it under their own name) is refused and not removed", async () => {
    await deploy();
    leave({ state: "exited" });
    fake.builtTags.set(LEFTOVER_IMAGE, ["someone/else:mine"]);
    const id = (fake.containers.get(LEFTOVER)!.id = "8".repeat(64));
    fake.calls.length = 0;
    await expect(check()).rejects.toThrow(leftoverRefusal(id));
    expect(fake.containers.has(LEFTOVER)).toBe(true);
    expect(fake.calls.some((args) => args[0] === "rm")).toBe(false);
  });

  it("an image inspect failure gives the docker rm refusal, never removal", async () => {
    await deploy();
    leave({ state: "exited" });
    fake.inspectFails.add(LEFTOVER_IMAGE);
    const id = (fake.containers.get(LEFTOVER)!.id = "6".repeat(64));
    await expect(check()).rejects.toThrow(leftoverRefusal(id));
    expect(fake.containers.has(LEFTOVER)).toBe(true);
    expect(fake.calls.some((args) => args[0] === "rm")).toBe(false);
  });

  it("an unreadable RepoTags in the image inspect gives the docker rm refusal, never removal", async () => {
    await deploy();
    leave({ state: "exited" });
    fake.builtTags.set(LEFTOVER_IMAGE, "not-a-list");
    const id = (fake.containers.get(LEFTOVER)!.id = "5".repeat(64));
    await expect(check()).rejects.toThrow(leftoverRefusal(id));
    expect(fake.containers.has(LEFTOVER)).toBe(true);
    expect(fake.calls.some((args) => args[0] === "rm")).toBe(false);
  });
});
