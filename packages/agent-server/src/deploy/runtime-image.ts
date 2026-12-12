// The local runtime image project images are built FROM: one concern. It is built from the omega that is
// running (runtime-source.ts decides which and stages its files): an Omega checkout whose packages are built, with
// every @omega package (and core under each published core name) linked at the top of node_modules so a project can
// import it, or omega's own installed package as it is. `docker build` makes the image; the staging is removed after.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PUBLISHED_CORE_PACKAGES } from "./deps/install-plan.js";
import { dockerOk, DockerError, type DockerRunner } from "./docker-runner.js";
import { nodeBridgeRuntimeEntry, ORDINARY_CHECKOUT_RUNTIME_CONTRACT, pythonBridgeRuntimeEntry, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL, runtimeDockerfile } from "./dockerfile.js";
import { describeRuntimeSource, runtimeEntry, runtimeSource, stageRuntime, stagingParent, writeRuntimeImageMarker, type RuntimeSource } from "./runtime-source.js";

export interface RuntimeImageBuild {
  readonly docker: DockerRunner;
  readonly image: string;
  readonly baseImage: string;
  /** The Omega checkout to build from, for a test that names it: it must be the one this omega is built in. */
  readonly workspaceRoot?: string;
  /** Why it is built, for the message when it cannot be (default `missing`). */
  readonly because?: RuntimeImageBuildReason;
  readonly onLine?: (line: string) => void;
}

/** What makes a deploy build the runtime image: the tag's state, or `--rebuild-runtime`. */
export type RuntimeImageBuildReason = "missing" | "foreign" | "outdated" | "requested";

export async function runtimeImageExists(docker: DockerRunner, image: string): Promise<boolean> {
  return (await runtimeImageState(docker, image)).state !== "missing";
}

export interface RuntimeImageState {
  /**
   * `missing`: Docker says there is no such image. `foreign`: an image without the runtime label (a pulled
   * image, say), not one omega deploy built. `outdated`: a runtime built for a contract below the one asked for.
   */
  readonly state: "missing" | "foreign" | "outdated" | "current";
  readonly id: string | null;
  /** The Node.js version the image runs, from the NODE_VERSION every official node image sets; null when unknown. */
  readonly nodeVersion: string | null;
}

interface InspectedImage { readonly Id?: unknown; readonly Config?: { readonly Labels?: unknown; readonly Env?: unknown } | null }

/** Docker's answer for a reference it has no image for (the daemon's own words), as opposed to any other failure. */
const NO_SUCH_IMAGE = /no such (image|object)/i;

/**
 * Whether the runtime image is on this Docker host and was built for this deployer's runtime contract.
 * It reads `docker image inspect`'s JSON, not a `--format` template: Docker 29 fails a template that names
 * `.Config.Labels` on an image without labels. Only "No such image" is `missing`; any other failure of the
 * daemon is thrown with what it said, so it is never taken for an image that is not there.
 */
export async function runtimeImageState(docker: DockerRunner, image: string, minimumContract: string = ORDINARY_CHECKOUT_RUNTIME_CONTRACT): Promise<RuntimeImageState> {
  const result = await docker(["image", "inspect", image]);
  const said = (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-6).join("\n");
  if (result.code !== 0) {
    if (NO_SUCH_IMAGE.test(result.stderr)) return { state: "missing", id: null, nodeVersion: null };
    throw new DockerError(`Could not inspect the runtime image ${image} (docker image inspect exit ${result.code}): ${said}`, result);
  }
  let inspected: unknown;
  try { inspected = JSON.parse(result.stdout); } catch { inspected = undefined; }
  if (!Array.isArray(inspected)) throw new DockerError(`docker image inspect ${image} printed something that is not a JSON array: ${said}`, result);
  const found = inspected[0] as InspectedImage | undefined;
  if (found === undefined) return { state: "missing", id: null, nodeVersion: null };
  const id = typeof found.Id === "string" ? found.Id : null;
  const raw = found.Config?.Labels;
  const labels = raw !== null && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const env = Array.isArray(found.Config?.Env) ? found.Config.Env as unknown[] : [];
  const nodeEnv = env.find((item): item is string => typeof item === "string" && item.startsWith("NODE_VERSION="));
  const nodeVersion = nodeEnv === undefined ? null : nodeEnv.slice("NODE_VERSION=".length).replace(/^v/, "");
  if (labels[RUNTIME_IMAGE_LABEL] === undefined) return { state: "foreign", id, nodeVersion };
  const contract = typeof labels[RUNTIME_CONTRACT_LABEL] === "string" && /^\d+$/.test(labels[RUNTIME_CONTRACT_LABEL] as string) ? Number(labels[RUNTIME_CONTRACT_LABEL]) : 0;
  return { state: contract >= Number(minimumContract) ? "current" : "outdated", id, nodeVersion };
}

const BUILD_REASON: Record<RuntimeImageBuildReason, string> = {
  missing: "is not on this Docker host",
  foreign: `is not an Omega serve runtime (it has no ${RUNTIME_IMAGE_LABEL} label)`,
  outdated: "was built for an older omega serve",
  requested: "was asked to be rebuilt (--rebuild-runtime)"
};

/**
 * Build the runtime image from the omega that is running (runtime-source.ts): an Omega checkout with
 * `pnpm deploy`, or omega's own installed package as it is. `workspaceRoot`, when given, must be that
 * checkout: a deploy never builds from a directory a caller or the user's tree supplies.
 */
export async function buildRuntimeImage(options: RuntimeImageBuild): Promise<{ readonly image: string; readonly source: RuntimeSource }> {
  let source: RuntimeSource;
  try { source = runtimeSource(); }
  catch (error) {
    throw new DockerError(`The runtime image ${options.image} ${BUILD_REASON[options.because ?? "missing"]}, and it cannot be built here: ` +
      `${error instanceof Error ? error.message : String(error)}`);
  }
  if (options.workspaceRoot !== undefined && (source.kind !== "checkout" || path.resolve(options.workspaceRoot) !== source.root)) {
    throw new DockerError(`The runtime image ${options.image} ${BUILD_REASON[options.because ?? "missing"]}, and it is built only from ` +
      `${describeRuntimeSource(source)}, not ${options.workspaceRoot}. Pass --runtime-image to use another image.`);
  }
  const staging = mkdtempSync(path.join(stagingParent(source), "omega-serve-runtime-"));
  try {
    await stageRuntimeContext({ source, dir: staging, baseImage: options.baseImage, ...(options.onLine === undefined ? {} : { onLine: options.onLine }) });
    // The labels are in the Dockerfile (see runtimeDockerfile): no `--label`, so no partly labelled images.
    // `--force-rm`: a failed step leaves no container on the classic builder (BuildKit ignores it).
    await dockerOk(options.docker, ["build", "--force-rm", "--tag", options.image, staging],
      { timeoutMs: 15 * 60_000, ...(options.onLine === undefined ? {} : { onLine: options.onLine }) });
    return { image: options.image, source };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export interface RuntimeContextOptions {
  /** The running omega's source (runtimeSource()). */
  readonly source: RuntimeSource;
  /** The build context directory: empty or not there yet. The runtime's files go in its omega/, beside the Dockerfile. */
  readonly dir: string;
  readonly baseImage: string;
  /** OCI annotations for a release build, baked into the Dockerfile (runtimeDockerfile `labels`). */
  readonly labels?: Readonly<Record<string, string>>;
  readonly onLine?: (line: string) => void;
}

export interface RuntimeContext {
  readonly dir: string;
  readonly source: RuntimeSource;
  /** The CLI entry the image's `omega` runs, relative to /srv/omega. */
  readonly entry: string;
  readonly dockerfile: string;
}

/**
 * Stage the runtime image's build context: the running omega's files in `<dir>/omega` (checked for what the image
 * needs, with every @omega package linked and the runtime-image marker for a checkout) and the Dockerfile in
 * `<dir>`. A local deploy builds it with `docker build`; the release dry run (scripts/release/runtime-image.mjs)
 * builds the same context for two architectures, so both carry the same Dockerfile and contract label.
 */
export async function stageRuntimeContext(options: RuntimeContextOptions): Promise<RuntimeContext> {
  const { source, dir } = options;
  mkdirSync(dir, { recursive: true });
  if (readdirSync(dir).length > 0) throw new DockerError(`The runtime build context ${dir} is not empty.`);
  const target = path.join(dir, "omega");
  await stageRuntime(source, target, undefined, options.onLine);
  const entry = runtimeEntry(source);
  const required = source.kind === "checkout"
    ? [entry, "node_modules/@omega/agent-server/dist/index.js", "node_modules/@omega/studio/dist/index.js"]
    : [entry];
  for (const file of required) {
    if (!existsSync(path.join(target, file))) {
      throw new DockerError(`The staged runtime has no ${file}: ${source.kind === "checkout" ? "build the packages first (pnpm --filter \"@omega/cli...\" build)" : "reinstall omega"}.`);
    }
  }
  if (source.kind === "checkout") {
    linkOmegaPackages(target);
    writeRuntimeImageMarker(target);
  }
  const nodeEntry = nodeBridgeRuntimeEntry(source.kind);
  const nodeRegistry = nodeEntry.replace(/runtime\.mjs$/, "registry.mjs");
  const hasNodeBridge = existsSync(path.join(target, nodeEntry)) && existsSync(path.join(target, nodeRegistry));
  const pythonEntry = pythonBridgeRuntimeEntry(source.kind);
  const hasPythonBridge = existsSync(path.join(target, pythonEntry));
  if (source.kind === "checkout") {
    for (const file of [nodeEntry, nodeRegistry]) {
      if (!existsSync(path.join(target, file))) throw new DockerError(`The staged runtime has no ${file}; build the Node bridge package first.`);
    }
  }
  const dockerfile = runtimeDockerfile({ baseImage: options.baseImage, entry, source: source.kind, hasNodeBridge, hasPythonBridge, ...(options.labels === undefined ? {} : { labels: options.labels }) });
  writeFileSync(path.join(dir, "Dockerfile"), dockerfile);
  return { dir, source, entry, dockerfile };
}

/**
 * Every @omega package in the staged store, linked at the top of node_modules when it is not already, and @omega/core
 * linked under each published core name too, so a core-only project that imports one loads the runtime's own core.
 */
export function linkOmegaPackages(target: string): string[] {
  const store = path.join(target, "node_modules", ".pnpm");
  const top = path.join(target, "node_modules", "@omega");
  if (!existsSync(store)) return [];
  mkdirSync(top, { recursive: true });
  const linked: string[] = [];
  for (const entry of readdirSync(store).sort()) {
    if (!entry.startsWith("@omega+")) continue;
    const scoped = path.join(store, entry, "node_modules", "@omega");
    if (!existsSync(scoped)) continue;
    for (const name of readdirSync(scoped)) {
      const link = path.join(top, name);
      if (existsSync(link) || name === "cli") continue;
      symlinkSync(path.relative(top, path.join(scoped, name)), link);
      linked.push(`@omega/${name}`);
    }
  }
  const core = path.join(top, "core");
  if (!existsSync(core)) return linked;
  // A deploy installs nothing for a project whose only dependency is a published core name (install-plan.ts), so
  // its imports of that name resolve here, to the same files (and the same module) as @omega/core.
  for (const name of [...PUBLISHED_CORE_PACKAGES].sort()) {
    const link = path.join(target, "node_modules", ...name.split("/"));
    if (lstatSync(link, { throwIfNoEntry: false }) !== undefined) continue;
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(path.relative(path.dirname(link), core), link);
    linked.push(name);
  }
  return linked;
}
