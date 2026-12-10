// W5-B03-2: independent roots must not adopt or delete a same-named Docker deployment.
// Uses the DockerRunner seam from local-docker.test.ts; no daemon, builds or HTTP listener.
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { deployLocalDocker } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord, recordDirectory, writeLocalRecord } from "./local-record.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
// Keep the wire label literal so this RED test also compiles against the unmodified BASE.
const OWNER_LABEL = "org.omega.deploy.owner";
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
  const containers = new Map<string, { labels: Labels; running: boolean; id?: string }>();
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
    if (args[0] === "build") { images.add(args[args.indexOf("--tag") + 1]!); return OK; }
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
  return { docker: controlExecFake().wrap(docker), calls, containers, volumes, images, imageIds, imageId, revision: () => revision };
}

const mutations = (calls: readonly string[][]) => calls.filter((args) =>
  ["build", "run", "rm", "stop", "start"].includes(args[0]!) ||
  ((args[0] === "volume" || args[0] === "image") && ["create", "rm", "prune"].includes(args[1]!)));
let temporary: string;
let a: string;
let b: string;
let fake: ReturnType<typeof fakeDocker>;

beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-deploy-owner-"));
  a = path.join(temporary, "a");
  b = path.join(temporary, "b");
  await cp(FIXTURE, a, { recursive: true });
  await cp(FIXTURE, b, { recursive: true });
  fake = fakeDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/health")
    ? { status: "ok", deployment: { name: NAME, revision: fake.revision() } } : { entries: [] }), { status: 200 })));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});
const deploy = (projectPath: string, docker: DockerRunner = fake.docker) =>
  deployLocalDocker({ projectPath, port: 43123, docker, healthTimeoutMs: 1 });
const teardown = (projectRoot: string, keepData = false, docker: DockerRunner = fake.docker) =>
  teardownLocalDocker({ projectRoot, name: NAME, keepData, docker });
const refusal = /distinct --name or --prefix/;

async function deployedA() {
  const deployed = await deploy(a);
  fake.volumes.get(deployed.volume)!.runs.push("A's stored run");
  return deployed;
}
function expectAIntact() {
  expect(fake.containers.get(NAMES.container(1))?.running).toBe(true);
  expect(fake.volumes.get(NAMES.volume)?.runs).toEqual(["A's stored run"]);
  expect(fake.images.has(NAMES.image(1))).toBe(true);
}

describe("local Docker project namespace ownership", () => {
  it("refuses B deploy before mutating A or creating B's record", async () => {
    await deployedA();
    fake.calls.length = 0;
    await expect(deploy(b)).rejects.toThrow(refusal);
    expect(mutations(fake.calls)).toEqual([]);
    expectAIntact();
    expect(readLocalRecord(b, NAME)).toBeUndefined();
  });

  it.each([false, true])("refuses B teardown with keepData=%s and leaves A intact", async (keepData) => {
    await deployedA();
    fake.calls.length = 0;
    await expect(teardown(b, keepData)).rejects.toThrow(refusal);
    expect(mutations(fake.calls)).toEqual([]);
    expectAIntact();
    expect(readLocalRecord(a, NAME)?.current).toBe(1);
  });

  it("stamps the realpath hash on both resources and lets A redeploy with its data and token", async () => {
    const first = await deployedA();
    const token = await readFile(first.tokenFile, "utf8");
    const owner = createHash("sha256").update(await realpath(a)).digest("hex");
    expect(fake.volumes.get(first.volume)?.labels[OWNER_LABEL]).toBe(owner);
    expect(fake.containers.get(first.container)?.labels[OWNER_LABEL]).toBe(owner);
    const second = await deploy(a);
    expect(second).toMatchObject({ revision: 2, previousRevision: 1, volume: first.volume, port: first.port });
    expect(fake.volumes.get(second.volume)?.runs).toEqual(["A's stored run"]);
    expect(fake.containers.get(second.container)?.labels[OWNER_LABEL]).toBe(owner);
    expect(fake.containers.has(first.container)).toBe(false);
    expect(await readFile(second.tokenFile, "utf8")).toBe(token);
  });

  it("does not let a copied local record override another root's resource owner", async () => {
    await deployedA();
    writeLocalRecord(b, readLocalRecord(a, NAME)!, 0);
    fake.calls.length = 0;
    await expect(deploy(b)).rejects.toThrow(refusal);
    await expect(teardown(b)).rejects.toThrow(refusal);
    expect(mutations(fake.calls)).toEqual([]);
    expectAIntact();
  });

  it("allows legacy unlabeled resources only with their matching local record", async () => {
    await deployedA();
    delete fake.volumes.get(NAMES.volume)!.labels[OWNER_LABEL];
    delete fake.containers.get(NAMES.container(1))!.labels[OWNER_LABEL];
    fake.calls.length = 0;
    await expect(deploy(b)).rejects.toThrow(refusal);
    await expect(teardown(b)).rejects.toThrow(refusal);
    expect(mutations(fake.calls)).toEqual([]);
    await expect(deploy(a)).resolves.toMatchObject({ revision: 2 });
    expect(fake.volumes.get(NAMES.volume)?.runs).toEqual(["A's stored run"]);
    await expect(teardown(a)).resolves.toMatchObject({ volumes: [NAMES.volume] });
    expect(fake.containers.size).toBe(0);
    expect(fake.volumes.size).toBe(0);
  });

  it.each(["record", "volume", "container"])("keep-data teardown with only a %s retains images only for durable anchors", async (anchor) => {
    await deployedA();
    if (anchor !== "record") await rm(recordDirectory(a, NAME), { recursive: true });
    if (anchor !== "volume") fake.volumes.clear();
    if (anchor !== "container") fake.containers.clear();
    fake.images.add(NAMES.image(2));
    fake.images.add("<none>:<none>");
    const before = new Set(fake.images);
    fake.calls.length = 0;
    const report = await teardown(a, true);
    const removes = fake.calls.filter((args) => args[0] === "image" && args[1] === "rm");
    if (anchor === "container") {
      expect(fake.images.size).toBe(0);
      expect(report.images).toEqual([NAMES.image(1), NAMES.image(2)]);
      expect(removes).toHaveLength(before.size);
    } else {
      expect(fake.images).toEqual(before);
      expect(report.images).toEqual([]);
      expect(removes).toEqual([]);
    }
  });

  it("ignores an inherited keepData getter and removes images, volume and token", async () => {
    const { tokenFile } = await deployedA();
    let reads = 0;
    class Options {
      projectRoot = a; name = NAME; docker = fake.docker;
      get keepData() { reads++; return true; }
    }
    expect(await teardownLocalDocker(new Options())).toMatchObject({ keptData: false, images: [NAMES.image(1)], volumes: [NAMES.volume] });
    expect(reads).toBe(0);
    expect(fake.images.has(NAMES.image(1))).toBe(false);
    expect(fake.volumes.has(NAMES.volume)).toBe(false);
    await expect(readFile(tokenFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("protects a retained volume even without a record or container, but its owner can recover", async () => {
    await deployedA();
    await teardown(a, true);
    await rm(recordDirectory(a, NAME), { recursive: true, force: true });
    fake.calls.length = 0;
    await expect(deploy(b)).rejects.toThrow(refusal);
    await expect(teardown(b)).rejects.toThrow(refusal);
    expect(mutations(fake.calls)).toEqual([]);
    expect(fake.volumes.get(NAMES.volume)?.runs).toEqual(["A's stored run"]);
    await expect(deploy(a)).resolves.toMatchObject({ volume: NAMES.volume });
  });

  it("treats a symlink to A as the same owner", async () => {
    await deployedA();
    const alias = path.join(temporary, "alias");
    await symlink(a, alias, "dir");
    await expect(deploy(alias)).resolves.toMatchObject({ revision: 2 });
  });

  it("refuses a same-named volume without any deployment labels or local record", async () => {
    fake.volumes.set(NAMES.volume, { labels: {}, runs: ["unclaimed data"] });
    await expect(deploy(b)).rejects.toThrow(refusal);
    await expect(teardown(b)).rejects.toThrow(refusal);
    expect(mutations(fake.calls)).toEqual([]);
    expect(fake.volumes.get(NAMES.volume)?.runs).toEqual(["unclaimed data"]);
  });

  it("refuses orphaned namespace images without an owner resource or matching record", async () => {
    fake.images.add(NAMES.image(1));
    await expect(deploy(b)).rejects.toThrow(refusal);
    await expect(teardown(b)).rejects.toThrow(refusal);
    expect(mutations(fake.calls)).toEqual([]);
    expect(fake.images.has(NAMES.image(1))).toBe(true);
  });

  it.each(["lookup-failure", "malformed-labels"])("does not treat %s as absent ownership", async (failure) => {
    await deployedA();
    const docker: DockerRunner = async (args, options) => {
      if (args[1] === "inspect" && args.some((arg) => arg.includes("Labels"))) {
        return failure === "lookup-failure" ? { code: 1, stdout: "", stderr: "owner inspection failed" }
          : { ...OK, stdout: "not-json" };
      }
      return fake.docker(args, options);
    };
    fake.calls.length = 0;
    await expect(deploy(a, docker)).rejects.toThrow();
    await expect(teardown(a, false, docker)).rejects.toThrow();
    expect(mutations(fake.calls)).toEqual([]);
    expectAIntact();
  });

  it("rechecks volume ownership after create before building a project image or mounting data", async () => {
    const docker: DockerRunner = async (args, options) => {
      if (args[0] === "volume" && args[1] === "create") {
        // Another root won create-if-absent after the initial ownership check.
        fake.volumes.set(NAMES.volume, { labels: {
          [LABELS.prefix]: PREFIX, [LABELS.name]: NAME, [OWNER_LABEL]: "another-root"
        }, runs: ["other root data"] });
      }
      return fake.docker(args, options);
    };
    await expect(deploy(a, docker)).rejects.toThrow(refusal);
    expect(fake.calls.some((args) => args[0] === "build" || args[0] === "run")).toBe(false);
    expect(fake.volumes.get(NAMES.volume)?.runs).toEqual(["other root data"]);
    expect(readLocalRecord(a, NAME)).toBeUndefined();
  });
  it.each([false, true])("never deletes arrivals after B's empty preflight with keepData=%s", async (keepData) => {
    const owner = createHash("sha256").update(await realpath(a)).digest("hex");
    const labels = { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME, [OWNER_LABEL]: owner };
    let imageQueries = 0;
    let inserted = false;
    const docker: DockerRunner = async (args, options) => {
      // Both r1 and the repair finish preflight before this optional observation. The
      // empty snapshot must stay empty even though subsequent namespace queries see A.
      if (args[0] === "image" && args[1] === "ls" && args.includes("--all") && ++imageQueries === 2) {
        inserted = true;
        fake.containers.set(NAMES.container(1), { labels, running: true });
        fake.volumes.set(NAMES.volume, { labels, runs: ["A's stored run"] });
        fake.images.add(NAMES.image(1));
        fake.images.add("<none>:<none>");
      }
      return fake.docker(args, options);
    };
    const observed = vi.fn();
    await expect(teardownLocalDocker({ projectRoot: b, name: NAME, keepData, docker, onObserved: observed }))
      .resolves.toMatchObject({ containers: [], images: [], volumes: [] });
    expect(inserted).toBe(true);
    expect(observed).toHaveBeenCalled();
    expect(mutations(fake.calls)).toEqual([]);
    expectAIntact();
    expect(fake.images.has("<none>:<none>")).toBe(true);
  });

  it("deletes checked IDs, never replacement containers or retagged images", async () => {
    await deployedA();
    fake.calls.length = 0;
    const foreignOwner = createHash("sha256").update(await realpath(b)).digest("hex");
    let imageQueries = 0;
    let inserted = false;
    const docker: DockerRunner = async (args, options) => {
      if (args[0] === "image" && args[1] === "ls" && args.includes("--all") && ++imageQueries === 2) {
        inserted = true;
        fake.containers.set(NAMES.container(1), { id: "f".repeat(64), running: true, labels: {
          [LABELS.prefix]: PREFIX, [LABELS.name]: NAME, [OWNER_LABEL]: foreignOwner
        } });
        fake.imageIds.set(NAMES.image(1), `sha256:${"f".repeat(64)}`);
      }
      return fake.docker(args, options);
    };
    await teardownLocalDocker({ projectRoot: a, name: NAME, docker, onObserved: vi.fn() });
    expect(inserted).toBe(true);
    expect(fake.containers.get(NAMES.container(1))?.running).toBe(true);
    expect(fake.images.has(NAMES.image(1))).toBe(true);
    expect(fake.volumes.size).toBe(0);
    const removals = mutations(fake.calls);
    expect(removals.some((args) => args.includes(NAMES.container(1)) || args.includes(NAMES.image(1)))).toBe(false);
    expect(removals.some((args) => args[1] === "prune")).toBe(false);
    expect(removals.some((args) => args[0] === "rm" && /^[0-9a-f]{64}$/.test(args.at(-1)!))).toBe(true);
    expect(removals.some((args) => args[0] === "image" && /^sha256:[0-9a-f]{64}$/.test(args.at(-1)!))).toBe(true);
  });

  it("refuses a volume recreated after verification, even with the same owner label", async () => {
    await deployedA();
    const original = fake.volumes.get(NAMES.volume)!;
    fake.calls.length = 0;
    let replaced = false;
    const docker: DockerRunner = async (args, options) => {
      const result = await fake.docker(args, options);
      if (!replaced && args[0] === "rm") {
        replaced = true;
        fake.volumes.set(NAMES.volume, { labels: { ...original.labels }, createdAt: "replacement-generation", runs: ["replacement data"] });
      }
      return result;
    };
    await expect(teardown(a, false, docker)).rejects.toThrow(/changed since ownership verification/);
    expect(replaced).toBe(true);
    expect(fake.volumes.get(NAMES.volume)?.runs).toEqual(["replacement data"]);
    expect(fake.calls.some((args) => args[0] === "volume" && args[1] === "rm")).toBe(false);
    expect(readLocalRecord(a, NAME)).toBeDefined();
  });

  it("retries only captured intermediate image IDs, without pruning later arrivals", async () => {
    await deployedA();
    fake.images.add("<none>:<none>");
    const parent = fake.imageId("<none>:<none>");
    const child = fake.imageId(NAMES.image(1));
    const late = `${NAMES.repository}:r99`;
    let inserted = false;
    const docker: DockerRunner = async (args, options) => {
      if (args[0] === "image" && args[1] === "ls" && args.includes("--all") && !inserted) {
        fake.calls.push([...args]);
        return { ...OK, stdout: `${parent}\n${child}` };
      }
      if (args[0] === "image" && args[1] === "rm") {
        if (!inserted) { inserted = true; fake.images.add(late); }
        if (args.at(-1) === parent && fake.images.has(NAMES.image(1))) {
          fake.calls.push([...args]);
          return { code: 1, stdout: "", stderr: "image has dependent child images" };
        }
      }
      return fake.docker(args, options);
    };
    fake.calls.length = 0;
    await teardown(a, false, docker);
    expect(inserted).toBe(true);
    expect([...fake.images]).toEqual([late]);
    expect(fake.calls.filter((args) => args[0] === "image" && args[1] === "rm" && args.at(-1) === parent)).toHaveLength(2);
    expect(fake.calls.filter((args) => args[0] === "image" && args[1] === "rm").every((args) => args.includes("--no-prune"))).toBe(true);
    expect(fake.calls.some((args) => args[0] === "image" && args[1] === "prune")).toBe(false);
    expect(fake.volumes.size).toBe(0);
  });

});
