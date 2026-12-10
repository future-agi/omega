// The image `omega deploy build` makes is the caller's, and so is every container run from it. Against a docker
// double that keeps images and containers with their labels (an image takes the labels of the image it is built
// FROM, and a container those of its image, as Docker's do), `teardown --local-docker` for the same name and
// prefix removes the deployment's own container and leaves the built image, its dependency image and a container
// the user ran from it alone. The Dockerfile output carries the same labels and tags its dependency image outside
// every local deployment's repository.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cp, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import {
  DEFAULT_RUNTIME_IMAGE, projectDockerfile, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL, runtimeDockerfile
} from "./dockerfile.js";
import { buildLocalDockerImage, localDockerImageContext } from "./image-build.js";
import * as localRuntime from "./local-runtime.js";
import * as runtimeImages from "./runtime-image.js";
import * as runtimeSources from "./runtime-source.js";
import type { RuntimeSource } from "./runtime-source.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { DEFAULT_RESOURCE_PREFIX, deploymentLabels, LABELS, labelFilters } from "./local-record.js";
import { DEPENDENCY_KEY_LABEL } from "./stages/generator.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const DEPS = fileURLToPath(new URL("./deps/fixtures/", import.meta.url));
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const TAG = "registry.example.com/team/agent:1.0";
const NAME = "serve-fixture";
/** The label a built image carries in place of a deployment's own. */
const BUILT_FROM = "org.omega.deploy.built-from";

type Labels = Readonly<Record<string, string>>;
interface Image { readonly id: string; readonly labels: Labels }
interface Container { readonly id: string; readonly labels: Labels }

/** The `--filter label=<key>=<value>` arguments of a docker call, as [key, value]. */
function labelFiltersOf(args: readonly string[]): Array<readonly [string, string]> {
  return args.flatMap((arg, index) => {
    if (index === 0 || args[index - 1] !== "--filter" || !arg.startsWith("label=")) return [];
    const filter = arg.slice("label=".length);
    const at = filter.indexOf("=");
    return [[filter.slice(0, at), filter.slice(at + 1)] as const];
  });
}

/** Docker's filters: every one must match. */
const selected = (labels: Labels, filters: ReadonlyArray<readonly [string, string]>) => filters.every(([key, value]) => labels[key] === value);

/**
 * A Docker host that keeps tagged images and containers with their labels. A build's image takes the labels of the
 * image its first FROM names and then those of its LABEL instructions; `container ls`, `image ls`, `rm` and
 * `image rm` honour label filters, names, tags and IDs as Docker's do.
 */
function dockerHost() {
  const images = new Map<string, Image>([[DEFAULT_RUNTIME_IMAGE, {
    id: "sha256:runtime", labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT }
  }]]);
  const containers = new Map<string, Container>();
  const dockerfiles = new Map<string, string>();
  const resolveContainer = (ref: string) => [...containers].find(([name, container]) => name === ref || container.id === ref);
  const docker: DockerRunner = async (args) => {
    const [command, sub] = args;
    if (command === "build") {
      const lines = readFileSync(path.join(args.at(-1)!, "Dockerfile"), "utf8").split("\n");
      const from = lines.find((line) => line.startsWith("FROM "))!.slice("FROM ".length).split(" ")[0]!;
      const labels: Record<string, string> = { ...images.get(from)?.labels };
      for (const line of lines.filter((item) => item.startsWith("LABEL "))) {
        for (const match of line.matchAll(/([a-z0-9.-]+)="([^"]*)"/g)) labels[match[1]!] = match[2]!;
      }
      const tag = args[args.indexOf("--tag") + 1]!;
      dockerfiles.set(tag, lines.join("\n"));
      images.set(tag, { id: `sha256:${createHash("sha256").update(tag).digest("hex")}`, labels });
      return OK;
    }
    if (command === "image" && sub === "inspect") {
      const ref = args.at(-1)!;
      const image = images.get(ref);
      if (image === undefined) return { code: 1, stdout: "[]\n", stderr: `Error response from daemon: No such image: ${ref}\n` };
      const at = args.indexOf("--format");
      if (at < 0) return { ...OK, stdout: `${JSON.stringify([{ Id: image.id, Config: { Labels: image.labels, Env: ["NODE_VERSION=22.23.3"] } }])}\n` };
      return { ...OK, stdout: `${args[at + 1] === "{{.Id}}" ? image.id : image.labels[DEPENDENCY_KEY_LABEL] ?? ""}\n` };
    }
    if (command === "container" && sub === "inspect") {
      const ref = args.at(-1)!;
      const container = resolveContainer(ref)?.[1];
      if (container === undefined) return { code: 1, stdout: "[]\n", stderr: `Error response from daemon: No such container: ${ref}\n` };
      const at = args.indexOf("--format");
      const format = at < 0 ? undefined : args[at + 1];
      if (format === "{{json .Config.Labels}}") return { ...OK, stdout: `${JSON.stringify(container.labels)}\n` };
      if (format === '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}') {
        return { ...OK, stdout: `${JSON.stringify({ id: container.id, labels: container.labels })}\n` };
      }
      throw new Error(`Unsupported container inspection format: ${format}`);
    }
    const filters = labelFiltersOf(args);
    if (command === "container" && sub === "ls") {
      const nameFilter = args.find((arg, index) => args[index - 1] === "--filter" && arg.startsWith("name="));
      const found = [...containers].filter(([name, container]) => selected(container.labels, filters) &&
        (nameFilter === undefined || name.includes(nameFilter.slice("name=".length))));
      return { ...OK, stdout: found.map(([name]) => `${name}\n`).join("") };
    }
    if (command === "rm") {
      for (const ref of args.slice(1).filter((arg) => !arg.startsWith("-"))) {
        const container = resolveContainer(ref);
        if (container === undefined) return { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${ref}\n` };
        containers.delete(container[0]);
      }
      return OK;
    }
    if (command === "image" && sub === "ls") {
      const found = [...images].filter(([, image]) => selected(image.labels, filters));
      const listed = args.at(-1) === "{{.ID}}" ? [...new Set(found.map(([, image]) => image.id))] : found.map(([tag]) => tag);
      return { ...OK, stdout: listed.map((item) => `${item}\n`).join("") };
    }
    if (command === "image" && sub === "rm") {
      for (const ref of args.slice(2).filter((arg) => !arg.startsWith("-"))) {
        for (const [tag, image] of images) if (tag === ref || image.id === ref) images.delete(tag);
      }
      return OK;
    }
    return OK;
  };
  return { docker, images, containers, dockerfiles };
}

let root: string;
let project: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-image-build-")));
  project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function withNpmDependencies(): Promise<void> {
  await cp(path.join(DEPS, "package.fixture.json"), path.join(project, "package.json"));
  await cp(path.join(DEPS, "npm-lock.fixture.json"), path.join(project, "package-lock.json"));
}

async function withBuildCommand(): Promise<void> {
  const file = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...manifest, build: { ...manifest.build, command: ["npm", "run", "build"] } }));
}

async function withImageDistro(imageDistro: "debian" | "wolfi"): Promise<void> {
  const file = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...manifest, build: { ...manifest.build, imageDistro } }));
}

const WOLFI_RUNTIME = `registry.example.com/team/wolfi-runtime@sha256:${"a".repeat(64)}`;

async function withBuildNode(node: number): Promise<void> {
  const file = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...manifest, build: { ...manifest.build, node } }));
}

/** A released omega (an installed package) whose runtime image is published under this digest. */
const RELEASED: RuntimeSource = { kind: "package", root: "/opt/omega", name: "@future-agi/omega", version: "1.4.0", bin: "dist/index.js" };
const PUBLISHED_DIGEST = `sha256:${"d".repeat(64)}`;
const PUBLISHED_REPOSITORY = "registry.example.com/team/omega-serve-runtime";
const PUBLISHED = `${PUBLISHED_REPOSITORY}:1.4.0@${PUBLISHED_DIGEST}`;
const RELEASE = { env: {}, source: () => RELEASED, digests: { "1.4.0": PUBLISHED_DIGEST }, repository: PUBLISHED_REPOSITORY };
const ENV_RUNTIME = "registry.example.com/team/runtime:2";

describe("an image omega deploy build makes", () => {
  it.each([
    { label: "missing", wolfiRuntimeImage: undefined },
    { label: "tag-only", wolfiRuntimeImage: "registry.example.com/private/wolfi-runtime:latest" },
    { label: "short digest", wolfiRuntimeImage: "registry.example.com/private/wolfi-runtime@sha256:abc" }
  ])("refuses a $label wolfiRuntimeImage before any Docker call, without echoing its value", async ({ wolfiRuntimeImage }) => {
    await withImageDistro("wolfi");
    const docker = vi.fn<DockerRunner>(async () => OK);
    const options = {
      projectPath: project, tag: TAG, docker, runtimeImage: DEFAULT_RUNTIME_IMAGE,
      ...(wolfiRuntimeImage === undefined ? {} : { wolfiRuntimeImage })
    };
    const message = 'build.imageDistro "wolfi" requires wolfiRuntimeImage pinned by @sha256:<64 lowercase hex digest>.';
    // vitest 3 compares the class of an Error passed to toThrow; the refusal is a LocalDeployError, so match the exact message.
    const exactMessage = new RegExp("^" + message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$");
    expect(() => localDockerImageContext(options)).toThrow(exactMessage);
    await expect(buildLocalDockerImage(options)).rejects.toMatchObject({ message });
    expect(docker).not.toHaveBeenCalled();
  });

  it.each(["without", "with"])("uses the pinned Wolfi base and non-root smoke checks %s dependencies", async (shape) => {
    if (shape === "with") await withNpmDependencies();
    await withImageDistro("wolfi");
    const host = dockerHost();
    // Capture the runtime plan without staging the CLI or running a Docker daemon.
    const ensure = vi.spyOn(localRuntime, "ensureRuntime").mockImplementation(async ({ choice }) => {
      expect(choice.baseImage).toBe(WOLFI_RUNTIME);
      expect(choice.ownTag).toBe(true);
      expect(choice.image).not.toBe(DEFAULT_RUNTIME_IMAGE);
      const text = runtimeDockerfile({ baseImage: choice.baseImage });
      expect(text).toContain(`FROM ${WOLFI_RUNTIME}\n`);
      expect(text).toContain("chown node:node /data");
      expect(text).toContain("USER node\nRUN omega serve --help > /dev/null\n");
      host.images.set(choice.image, {
        id: "sha256:wolfi-runtime", labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT }
      });
      return { image: choice.image, id: "sha256:wolfi-runtime", nodeVersion: "22.23.3", built: true };
    });
    const options = {
      projectPath: project, tag: TAG, docker: host.docker, wolfiRuntimeImage: WOLFI_RUNTIME,
      runtimeImage: DEFAULT_RUNTIME_IMAGE, baseImage: "node:22-bookworm-slim"
    };
    const context = localDockerImageContext(options);
    const built = await buildLocalDockerImage(options);
    expect(ensure).toHaveBeenCalledOnce();
    expect(built.runtimeImage).toBe(context.runtimeImage);
    expect(host.dockerfiles.get(TAG)).toContain(`FROM ${built.from}\n`);
    const firstLayer = context.dependencies?.files.Dockerfile ?? context.dockerfile;
    // The dependency image starts `FROM <runtime> AS base` (stages/generator.ts); the project image starts `FROM <runtime>`.
    expect(firstLayer.split("\n")).toContain(context.dependencies === null ? `FROM ${context.runtimeImage}` : `FROM ${context.runtimeImage} AS base`);
    expect(context.dependencies === null).toBe(shape === "without");
    // Another pinned base must not reuse the first runtime's cached tag.
    const other = localDockerImageContext({ ...options, wolfiRuntimeImage: WOLFI_RUNTIME.replace(/a{64}$/, "b".repeat(64)) });
    expect(other.runtimeImage).not.toBe(context.runtimeImage);
  });

  it.each(["without", "with"])("keeps Debian Dockerfile bytes unchanged %s dependencies", async (shape) => {
    if (shape === "with") await withNpmDependencies();
    const options = { projectPath: project, wolfiRuntimeImage: "ignored-for-debian:latest" };
    const before = localDockerImageContext(options);
    await withImageDistro("debian");
    const after = localDockerImageContext(options);
    expect(after.runtimeImage).toBe(DEFAULT_RUNTIME_IMAGE);
    expect(after.from).toBe(before.from);
    // The manifest edit changes the bundle digest, not the Dockerfile's instructions.
    expect(after.dockerfile.replaceAll(after.bundle.sha256, "<bundle-digest>"))
      .toBe(before.dockerfile.replaceAll(before.bundle.sha256, "<bundle-digest>"));
    expect(after.dependencies?.files).toEqual(before.dependencies?.files);
  });

  it.each(["without", "with"])("passes build.command to Dockerfile output for a project %s dependencies", async (shape) => {
    if (shape === "with") await withNpmDependencies();
    await withBuildCommand();
    const context = localDockerImageContext({ projectPath: project });
    expect(context.dockerfile).toContain('WORKDIR /srv/omega/app\nRUN ["npm","run","build"]');
    expect(context.files.Dockerfile).toBe(context.dockerfile);
    expect(context.dependencies === null).toBe(shape === "without");
    if (context.dependencies !== null) expect(context.dependencies.files.Dockerfile).not.toContain('RUN ["npm","run","build"]');
  });

  it.each(["without", "with"])("passes build.command to the project image build for a project %s dependencies", async (shape) => {
    if (shape === "with") await withNpmDependencies();
    await withBuildCommand();
    const host = dockerHost();
    const built = await buildLocalDockerImage({ projectPath: project, tag: TAG, docker: host.docker });
    expect(host.dockerfiles.get(TAG)).toContain('WORKDIR /srv/omega/app\nRUN ["npm","run","build"]');
    expect(built.dependencies === null).toBe(shape === "without");
    if (built.dependencies !== null) expect(host.dockerfiles.get(built.dependencies.image)).not.toContain('RUN ["npm","run","build"]');
  });

  it.each(["without", "with"])("keeps absent-command Dockerfiles byte-identical for a project %s dependencies", async (shape) => {
    if (shape === "with") await withNpmDependencies();
    const expected = (from: string, digest: string) => projectDockerfile({
      runtimeImage: from, name: NAME, revision: 1, studio: true,
      labels: { [BUILT_FROM]: NAME, [LABELS.bundle]: digest }
    });
    const context = localDockerImageContext({ projectPath: project });
    expect(context.dockerfile).toBe(expected(context.from, context.bundle.sha256));
    const host = dockerHost();
    const built = await buildLocalDockerImage({ projectPath: project, tag: TAG, docker: host.docker });
    expect(host.dockerfiles.get(TAG)).toBe(expected(built.from, built.bundleDigest));
  });

  it.each(["without", "with"])("survives teardown --local-docker, with a container run from it, for a project %s dependencies", async (shape) => {
    if (shape === "with") await withNpmDependencies();
    const host = dockerHost();
    const built = await buildLocalDockerImage({ projectPath: project, tag: TAG, docker: host.docker });
    expect(built.dependencies === null).toBe(shape === "without");
    const ours = [TAG, ...(built.dependencies === null ? [] : [built.dependencies.image])];
    // The labels teardown selects a deployment's resources by select none of the built images.
    const filters = labelFiltersOf(labelFilters(DEFAULT_RESOURCE_PREFIX, NAME));
    expect(filters).toEqual([[LABELS.prefix, DEFAULT_RESOURCE_PREFIX], [LABELS.name, NAME]]);
    for (const ref of ours) {
      const labels = host.images.get(ref)!.labels;
      expect(labels[BUILT_FROM], ref).toBe(NAME);
      expect(selected(labels, filters), ref).toBe(false);
    }
    // `docker run --name agent-try <tag>`: the container has its image's labels. Beside it, the deployment's own container.
    host.containers.set("agent-try", { id: "a".repeat(64), labels: host.images.get(TAG)!.labels });
    host.containers.set(`${DEFAULT_RESOURCE_PREFIX}-${NAME}-r1`, {
      id: "b".repeat(64),
      labels: deploymentLabels(DEFAULT_RESOURCE_PREFIX, NAME, {
        [LABELS.revision]: "1",
        [LABELS.owner]: createHash("sha256").update(await realpath(project)).digest("hex")
      })
    });
    const report = await teardownLocalDocker({ projectRoot: project, name: NAME, docker: host.docker });
    expect(report.containers).toEqual([`${DEFAULT_RESOURCE_PREFIX}-${NAME}-r1`]);
    expect(report.images).toEqual([]);
    expect([...host.containers.keys()]).toEqual(["agent-try"]);
    for (const ref of ours) expect(host.images.has(ref), ref).toBe(true);
  });

  it("is what the Dockerfile output describes: the same labels, and a dependency image outside every local deployment's repository", async () => {
    await withNpmDependencies();
    const context = localDockerImageContext({ projectPath: project });
    expect(context.dependencies?.image).toMatch(/^serve-fixture-deps:[0-9a-f]{16}$/);
    expect(context.from).toBe(context.dependencies?.image);
    for (const dockerfile of [context.dockerfile, context.dependencies!.files.Dockerfile!]) {
      expect(dockerfile).toContain(`${BUILT_FROM}="${NAME}"`);
      for (const key of [LABELS.managed, LABELS.prefix, LABELS.name]) expect(dockerfile).not.toContain(`${key}=`);
    }
    expect(context.dockerfile).toContain(`${LABELS.bundle}="${context.bundle.sha256}"`);
  });

  it("builds omega-serve-runtime:local when it is missing, even from a released package with OMEGA_RUNTIME_IMAGE set", async () => {
    vi.stubEnv("OMEGA_RUNTIME_IMAGE", ENV_RUNTIME);
    vi.spyOn(runtimeSources, "runtimeSource").mockReturnValue(RELEASED);
    const host = dockerHost();
    host.images.delete(DEFAULT_RUNTIME_IMAGE);
    const build = vi.spyOn(runtimeImages, "buildRuntimeImage").mockImplementation(async ({ image }) => {
      host.images.set(image, { id: "sha256:rebuilt", labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT } });
      return { image, source: RELEASED };
    });
    const built = await buildLocalDockerImage({ projectPath: project, tag: TAG, docker: host.docker });
    expect(build).toHaveBeenCalledOnce();
    expect(build).toHaveBeenCalledWith(expect.objectContaining({ image: DEFAULT_RUNTIME_IMAGE, baseImage: "node:22-bookworm-slim", because: "missing" }));
    expect(built).toMatchObject({ runtimeImage: DEFAULT_RUNTIME_IMAGE, runtimeBuilt: true, from: DEFAULT_RUNTIME_IMAGE });
    expect(host.dockerfiles.get(TAG)).toContain(`FROM ${DEFAULT_RUNTIME_IMAGE}\n`);
    expect([...host.dockerfiles.values()].join("\n")).not.toContain(PUBLISHED_REPOSITORY);
  });
});

describe("the runtime an exported Dockerfile builds FROM", () => {
  it.each(["without", "with"])("localDockerImageContext FROMs the published tag, pinned by digest, for a released package %s dependencies", async (shape) => {
    if (shape === "with") await withNpmDependencies();
    const context = localDockerImageContext({ projectPath: project, exportRuntime: RELEASE });
    expect(context.runtimeImage).toBe(PUBLISHED);
    expect(context.runtimePublished).toBe(true);
    const firstLayer = context.dependencies?.files.Dockerfile ?? context.dockerfile;
    expect(firstLayer.split("\n")).toContain(context.dependencies === null ? `FROM ${PUBLISHED}` : `FROM ${PUBLISHED} AS base`);
    expect(context.from).toBe(context.dependencies?.image ?? PUBLISHED);
    if (context.dependencies !== null) {
      const local = localDockerImageContext({ projectPath: project, exportRuntime: { ...RELEASE, digests: {} } });
      // The dependency image's key names the runtime by its reference, so a published runtime keys another image.
      expect(context.dependencies.key).not.toBe(local.dependencies?.key);
    }
  });

  it("FROMs omega-serve-runtime:local for a checkout, and for a released package with no published digest", () => {
    const checkout = localDockerImageContext({ projectPath: project, exportRuntime: { ...RELEASE, source: () => ({ kind: "checkout", root: "/src/omega" }) } });
    expect(checkout).toMatchObject({ runtimeImage: DEFAULT_RUNTIME_IMAGE, from: DEFAULT_RUNTIME_IMAGE, runtimePublished: false });
    const unpublished = localDockerImageContext({ projectPath: project, exportRuntime: { ...RELEASE, digests: {} } });
    expect(unpublished).toMatchObject({ runtimeImage: DEFAULT_RUNTIME_IMAGE, runtimePublished: false });
    expect(unpublished.dockerfile.split("\n")).toContain(`FROM ${DEFAULT_RUNTIME_IMAGE}`);
  });

  it("takes --runtime-image, then OMEGA_RUNTIME_IMAGE, over the published tag; OMEGA_RUNTIME_IMAGE=local forces the local tag", () => {
    const flagged = localDockerImageContext({ projectPath: project, runtimeImage: "registry.example.com/team/flag:1", exportRuntime: { ...RELEASE, env: { OMEGA_RUNTIME_IMAGE: ENV_RUNTIME } } });
    expect(flagged).toMatchObject({ runtimeImage: "registry.example.com/team/flag:1", runtimePublished: false });
    const fromEnv = localDockerImageContext({ projectPath: project, exportRuntime: { ...RELEASE, env: { OMEGA_RUNTIME_IMAGE: ENV_RUNTIME } } });
    expect(fromEnv).toMatchObject({ runtimeImage: ENV_RUNTIME, from: ENV_RUNTIME, runtimePublished: false });
    const forced = localDockerImageContext({ projectPath: project, exportRuntime: { ...RELEASE, env: { OMEGA_RUNTIME_IMAGE: "local" } } });
    expect(forced).toMatchObject({ runtimeImage: DEFAULT_RUNTIME_IMAGE, runtimePublished: false });
  });

  it("reads OMEGA_RUNTIME_IMAGE from the process environment by default", () => {
    vi.stubEnv("OMEGA_RUNTIME_IMAGE", ENV_RUNTIME);
    expect(localDockerImageContext({ projectPath: project }).runtimeImage).toBe(ENV_RUNTIME);
  });

  it("keeps the local -node24 tag for build.node 24, whatever the published image and OMEGA_RUNTIME_IMAGE", async () => {
    await withBuildNode(24);
    const context = localDockerImageContext({ projectPath: project, exportRuntime: { ...RELEASE, env: { OMEGA_RUNTIME_IMAGE: ENV_RUNTIME } } });
    expect(context).toMatchObject({ runtimeImage: `${DEFAULT_RUNTIME_IMAGE}-node24`, runtimePublished: false });
    expect(localDockerImageContext({ projectPath: project, exportRuntime: RELEASE }).runtimeImage).toBe(`${DEFAULT_RUNTIME_IMAGE}-node24`);
  });

  it("keeps the local Wolfi tag for build.imageDistro wolfi, whatever the published image and OMEGA_RUNTIME_IMAGE", async () => {
    await withImageDistro("wolfi");
    const context = localDockerImageContext({
      projectPath: project, wolfiRuntimeImage: WOLFI_RUNTIME, exportRuntime: { ...RELEASE, env: { OMEGA_RUNTIME_IMAGE: ENV_RUNTIME } }
    });
    expect(context.runtimeImage).toBe(`${DEFAULT_RUNTIME_IMAGE}-wolfi-${"a".repeat(64)}`);
    expect(context.runtimePublished).toBe(false);
  });
});
