// The project image of a local Docker deploy, without the deploy: one concern, behind `omega deploy build` and
// `omega deploy dockerfile`. The project is checked and bundled as `deployLocalDocker` does it, the runtime and
// the dependency image are made sure of with the same functions, and the project image is built by the same
// `buildProjectImage`, under a tag the caller names. Nothing is run (not even the SBOM read-back, which starts
// the image) and no deployment record or token is written. The image is the caller's, not the deployment's: it and
// its dependency image are labelled as built from the deployment (builtImageLabels), never with the prefix and name
// labels `teardown --local-docker` selects a deployment's containers and images by, because a container run from
// an image carries the image's labels. The Dockerfile form returns what that build puts in its build contexts,
// without Docker: the dependency image's key then names the runtime by its tag, as a deploy does when Docker
// reports no image ID.

import { isPinnedBridgeImage } from "@omega/studio-protocol";
import { bundleProject, type ProjectBundle } from "./bundle.js";
import { dockerOk, spawnDocker, type DockerRunner } from "./docker-runner.js";
import { BRIDGE_RUNTIME_CONTRACT, BUNDLE_FILE_IN_CONTEXT, DEFAULT_RUNTIME_IMAGE } from "./dockerfile.js";
import { containerDockerfile, containerImageOf } from "./container-dockerfile.js";
import { buildProjectImage, ensureDependencyImage, type DependencyImage } from "./local-images.js";
import { DEFAULT_RESOURCE_PREFIX, deploymentNameFrom, LABELS, LocalDeployError, localNames, readLocalRecord } from "./local-record.js";
import { chooseRuntime, ensureRuntime, exportRuntimeImage, type ExportRuntimeOptions, type RuntimeChoice } from "./local-runtime.js";
import type { BuildOverrides } from "./build-config.js";
import { checkDeployProject, type DeployProject } from "./project-check.js";
import { SBOM_COLLECTOR, SBOM_COLLECTOR_FILE } from "./sbom.js";
import { dependencyImage } from "./stages/generator.js";

/** The revision a built image is stamped with (OMEGA_DEPLOY_REVISION): no deployment has it yet. */
export const BUILT_IMAGE_REVISION = 1;

/** The label an image `omega deploy build` makes carries in place of the deployment's own: the deployment it was built from. */
export const BUILT_FROM_LABEL = "org.omega.deploy.built-from";

/**
 * The labels of an image `omega deploy build` makes and of its dependency image: the deployment it was built from,
 * plus any extra (the bundle digest). Never the deployment's prefix and name labels, which teardown selects by.
 */
export function builtImageLabels(name: string, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { [BUILT_FROM_LABEL]: name, ...extra };
}

/** The repository of the dependency images `omega deploy build` makes: `<name>-deps`, outside every local deployment's. */
function builtDependencyRepository(name: string): string {
  return `${name}-deps`;
}

/** The tag of the dependency image `omega deploy build` makes: `<name>-deps:<key>`, outside every local deployment's repository. */
export function builtDependencyImageTag(name: string, key: string): string {
  return `${builtDependencyRepository(name)}:${key.slice(0, 16)}`;
}

/** Project, deployment naming and runtime settings shared by image builds and build-context generation. */
export interface ProjectImageOptions {
  readonly projectPath: string;
  /** Default: the manifest's name, made a valid deployment name. */
  readonly name?: string;
  /**
   * What the local deployment's Docker resources start with (default `omega-deploy`): a tag in its repositories is
   * refused, and so is a prefix other than the one the project's local deployment record names, as a local deploy refuses it.
   */
  readonly prefix?: string;
  /** Serve the Studio page too (default: what the project's local deployment record says, else true, as a first local deploy does). */
  readonly studio?: boolean;
  readonly runtimeImage?: string;
  readonly baseImage?: string;
  /** Operator's digest-pinned Wolfi runtime base; required for build.imageDistro=wolfi, ignored for Debian. */
  readonly wolfiRuntimeImage?: string;
  /** Replace the project's build.install and build.command for this build only (never written to omega.studio.json). */
  readonly buildOverrides?: BuildOverrides;
  /** Whether the target serve runtime links published core packages (defaults to checkout detection). */
  readonly runtimeProvidesPublishedCore?: boolean;
}

/** Settings for building a project image with a caller-selected tag, Docker runner and optional runtime rebuild. */
export interface ImageBuildOptions extends ProjectImageOptions {
  /** The image reference the project image is tagged with (`docker build --tag`). */
  readonly tag: string;
  /** Build the runtime image even when it exists. */
  readonly rebuildRuntime?: boolean;
  readonly workspaceRoot?: string;
  readonly docker?: DockerRunner;
  readonly log?: (line: string) => void;
}

/** The image identity, bundle metadata and runtime and dependency build results returned by `buildLocalDockerImage`. */
export interface ImageBuild {
  readonly tag: string;
  /** The built image's ID, as `docker image inspect` reports it. */
  readonly imageId: string;
  /** sha256 of the bundle the image carries: what `omega deploy bundle` prints for the same project. */
  readonly bundleDigest: string;
  readonly name: string;
  /** The image it was built FROM: the runtime, or the project's dependency image. */
  readonly from: string;
  readonly runtimeImage: string;
  readonly runtimeBuilt: boolean;
  readonly dependencies: Pick<DependencyImage, "image" | "key" | "reused" | "installSeconds"> | null;
  readonly bundle: Pick<ProjectBundle, "sha256" | "contentSha256" | "excluded"> & { readonly files: number };
}

/** The project image's Dockerfile, bundle and build-context files, with a dependency image context when needed. */
export interface ImageContext {
  readonly root: string;
  readonly name: string;
  readonly runtimeImage: string;
  /** The runtime is the published image of this omega release (exportRuntimeImage), which `docker build` pulls. */
  readonly runtimePublished: boolean;
  /** The image the project image is built FROM: the runtime, or the project's dependency image. */
  readonly from: string;
  readonly dockerfile: string;
  /** The project image's build context by file name: the Dockerfile, the bundle and the SBOM collector. */
  readonly files: Readonly<Record<string, string | Buffer>>;
  /** The dependency image, when the project installs anything: its tag and its build context, built first. */
  readonly dependencies: {
    readonly image: string; readonly key: string; readonly summaries: readonly string[]; readonly files: Readonly<Record<string, string>>;
  } | null;
  readonly bundle: ProjectBundle;
}

const REGISTRY_PART = "(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])";
const PATH_PART = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
/** A Docker image reference without a digest: [registry host[:port]/]path[/path...][:tag]. */
const IMAGE_REFERENCE = new RegExp(
  `^(?:${REGISTRY_PART}(?:\\.${REGISTRY_PART})*(?::[0-9]+)?/)?${PATH_PART}(?:/${PATH_PART})*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?$`, "u"
);

/** Why `tag` cannot name a built image, or undefined when it can: a name with an optional registry host and tag. */
export function imageTagProblem(tag: string): string | undefined {
  if (tag.length <= 512 && IMAGE_REFERENCE.test(tag)) return undefined;
  return "--tag takes an image name with an optional registry host and tag, such as registry.example.com/team/agent:1.0 " +
    "(lowercase letters, digits and . _ - separators in the name, and no @digest).";
}

/**
 * Build the image `deployLocalDocker` would run, labelled as the caller's (builtImageLabels), and tag it; run nothing.
 * Refuses what a local deploy refuses, with the same messages.
 */
export async function buildLocalDockerImage(options: ImageBuildOptions): Promise<ImageBuild> {
  const log = options.log ?? (() => undefined);
  const docker = options.docker ?? spawnDocker();
  const { project, name, prefix, studio, choice } = planImage(options);
  const tagProblem = imageTagProblem(options.tag) ?? managedTagProblem(options.tag, choice, prefix, name);
  if (tagProblem !== undefined) throw new LocalDeployError(tagProblem);
  if (project.source === "init") log(`No omega.studio.json: serving the omega init entries ${project.entries.map((entry) => entry.id).join(", ")}, as omega dev does`);
  const bundle = bundleProject(project.root);
  log(`Bundled ${bundle.files.length} files (sha256 ${bundle.sha256.slice(0, 12)}); left out ${bundle.excluded.length}: ` +
    `${bundle.excluded.map((item) => item.path).join(", ") || "nothing"}`);
  const runtime = await ensureRuntime({
    docker, log, choice,
    ...(options.rebuildRuntime === undefined ? {} : { rebuild: options.rebuildRuntime }),
    ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot })
  });
  const dependencies = project.stages.length === 0 ? null : await ensureDependencyImage({
    docker, ref: { root: project.root, prefix, name }, runtimeImage: runtime.image, runtimeId: runtime.id, plans: project.stages, log,
    labels: builtImageLabels(name), tag: (key) => builtDependencyImageTag(name, key)
  });
  const from = dependencies?.image ?? runtime.image;
  log(`Building ${options.tag} FROM ${from}`);
  await buildProjectImage(docker, project.root, bundle, {
    image: options.tag, from, name, revision: BUILT_IMAGE_REVISION, studio, prefix,
    labels: builtImageLabels(name, { [LABELS.bundle]: bundle.sha256 }),
    ...(project.build.command === undefined ? {} : { buildCommand: project.build.command })
  }, log);
  const imageId = (await dockerOk(docker, ["image", "inspect", "--format", "{{.Id}}", options.tag])).trim();
  if (imageId === "") throw new LocalDeployError(`Docker built ${options.tag} but reported no image ID for it. Check it with docker image inspect.`);
  return {
    tag: options.tag, imageId, bundleDigest: bundle.sha256, name, from, runtimeImage: runtime.image, runtimeBuilt: runtime.built,
    dependencies: dependencies === null ? null
      : { image: dependencies.image, key: dependencies.key, reused: dependencies.reused, installSeconds: dependencies.installSeconds },
    bundle: { sha256: bundle.sha256, contentSha256: bundle.contentSha256, excluded: bundle.excluded, files: bundle.files.length }
  };
}

/**
 * What `buildLocalDockerImage` would put in its build contexts, without Docker: the project image's Dockerfile, bundle
 * and SBOM collector, and the dependency image's Dockerfile and stage files when the project installs anything.
 * `bundleOutputPath` leaves a bundle written there earlier out of this one, as `omega deploy bundle --out` does.
 */
export function localDockerImageContext(options: ProjectImageOptions & {
  readonly bundleOutputPath?: string;
  /** Where the runtime resolution reads OMEGA_RUNTIME_IMAGE, the running omega's source and the published digests (defaults: this process's). */
  readonly exportRuntime?: Omit<ExportRuntimeOptions, "flag">;
}): ImageContext {
  const plan = planImage(options);
  const { project, name, studio } = plan;
  // Only the Node 22 Debian runtime has a published image: build.node 24 and Wolfi keep their local tags.
  const exported = plan.choice.image === DEFAULT_RUNTIME_IMAGE && project.build.imageDistro !== "wolfi"
    ? exportRuntimeImage({ ...options.exportRuntime, ...(options.runtimeImage === undefined ? {} : { flag: options.runtimeImage }) })
    : undefined;
  const choice = exported === undefined ? plan.choice : { ...plan.choice, image: exported.image };
  const bundle = bundleProject(project.root, options.bundleOutputPath === undefined ? {} : { outputPath: options.bundleOutputPath });
  let dependencies: ImageContext["dependencies"] = null;
  if (project.stages.length > 0) {
    // Without Docker there is no runtime image ID: the key names the runtime by its tag, as ensureRuntime does when Docker reports none.
    // Tagged as build tags its own: outside every local deployment's repository, which a local deploy's clean-up prunes.
    const spec = dependencyImage({ from: choice.image, fromId: `tag:${choice.image}`, plans: project.stages, labels: builtImageLabels(name) });
    dependencies = {
      image: builtDependencyImageTag(name, spec.key), key: spec.key, summaries: spec.summaries, files: { Dockerfile: spec.dockerfile, ...spec.files }
    };
  }
  const from = dependencies?.image ?? choice.image;
  // The labels and the Dockerfile buildLocalDockerImage has buildProjectImage write for this bundle.
  const labels = builtImageLabels(name, { [LABELS.bundle]: bundle.sha256 });
  const dockerfile = containerDockerfile({
    runtimeImage: from, name, revision: BUILT_IMAGE_REVISION, studio, labels,
    ...(project.build.command === undefined ? {} : { buildCommand: project.build.command })
  }, containerImageOf(project.root));
  return {
    root: project.root, name, runtimeImage: choice.image, runtimePublished: exported?.published === true, from, dockerfile, dependencies, bundle,
    files: { Dockerfile: dockerfile, [BUNDLE_FILE_IN_CONTEXT]: bundle.archive, [SBOM_COLLECTOR_FILE]: SBOM_COLLECTOR }
  };
}

interface ImagePlan {
  readonly project: DeployProject;
  readonly name: string;
  readonly prefix: string;
  readonly studio: boolean;
  readonly choice: RuntimeChoice;
}

/**
 * The checks and choices a local deploy makes before it builds, in its order: the project, then the name and prefix,
 * then the deployment's record, then the runtime.
 */
function planImage(options: ProjectImageOptions): ImagePlan {
  const project = checkDeployProject(
    options.projectPath,
    options.buildOverrides,
    options.runtimeProvidesPublishedCore === undefined ? {} : { runtimeProvidesPublishedCore: options.runtimeProvidesPublishedCore }
  );
  containerImageOf(project.root); // Refuse unsupported image/build combinations before building anything.
  const name = options.name ?? deploymentNameFrom(project.name);
  const prefix = options.prefix ?? DEFAULT_RESOURCE_PREFIX;
  localNames(prefix, name); // validates both, with a local deploy's messages
  // As a local deploy reads it: the deployment's record, when there is one, fixes its prefix and its Studio default.
  const record = readLocalRecord(project.root, name);
  if (record !== undefined && record.prefix !== prefix) throw new LocalDeployError(`${name} was deployed with prefix ${record.prefix}; pass --prefix ${record.prefix}.`);
  const studio = options.studio ?? record?.studio ?? true;
  let choice = chooseRuntime({ ...options, usesBuildKey: project.buildKey, ...(project.build.node === undefined ? {} : { node: project.build.node }) });
  if (project.build.imageDistro === "wolfi") {
    const image = options.wolfiRuntimeImage;
    if (!isPinnedBridgeImage(image)) {
      throw new LocalDeployError('build.imageDistro "wolfi" requires wolfiRuntimeImage pinned by @sha256:<64 lowercase hex digest>.');
    }
    // Build a separate local runtime FROM the pin, never tag a digest or reuse a Debian runtime.
    // The full base digest also prevents a changed pin from reusing the previous Wolfi runtime.
    choice = { ...choice, image: `${DEFAULT_RUNTIME_IMAGE}-wolfi-${image.slice(-64)}`, baseImage: image, ownTag: true };
  }
  return { project, name, prefix, studio, choice: withBridgeRuntime(choice, project) };
}

/**
 * The runtime a project with a `bridge` key needs: one whose Studio starts agent processes (BRIDGE_RUNTIME_CONTRACT).
 * The deployer's own tag below it is rebuilt from this omega; a named tag below it is refused with --rebuild-runtime, as
 * for any older runtime (local-runtime.ts ensureRuntime). A project without the key keeps the choice as it is.
 */
export function withBridgeRuntime(choice: RuntimeChoice, project: Pick<DeployProject, "bridge">): RuntimeChoice {
  if (project.bridge !== true || Number(choice.contract) >= Number(BRIDGE_RUNTIME_CONTRACT)) return choice;
  return { ...choice, contract: BRIDGE_RUNTIME_CONTRACT };
}

/** An image reference without its `:tag` (a registry port is not a tag). */
function repositoryOf(reference: string): string {
  return reference.replace(/:[A-Za-z0-9_][A-Za-z0-9_.-]*$/u, "");
}

/** An image reference's `:tag`, or undefined when it has none (a registry port is not a tag). */
function tagOf(reference: string): string | undefined {
  return /:([A-Za-z0-9_][A-Za-z0-9_.-]*)$/u.exec(reference)?.[1];
}

/** The repository as Docker lists a local image's: without Docker Hub's own host and its `library/` namespace. */
function listedRepositoryOf(reference: string): string {
  return repositoryOf(reference).replace(/^(?:docker\.io\/|index\.docker\.io\/)?(?:library\/)?/u, "");
}

/**
 * Refuses a tag that would replace an image omega deploy relies on, or that a local deploy would misread: the runtime
 * this build uses, any tag of the default runtime's repository, any repository of a local deployment under the prefix
 * in use or the default one (`<prefix>-<name>` holds a deployment's revisions and dependency images), the dependency
 * images this build makes (`<name>-deps`), and a `:r<N>` tag: that form is reserved for the revisions of local
 * deployments, so a built image never looks like one.
 */
function managedTagProblem(tag: string, choice: RuntimeChoice, prefix: string, name: string): string | undefined {
  const repository = listedRepositoryOf(tag);
  const prefixes = [...new Set([prefix, DEFAULT_RESOURCE_PREFIX])];
  const deployment = !repository.includes("/") && prefixes.some((item) => repository.startsWith(`${item}-`));
  if (tag === choice.image || repository === listedRepositoryOf(DEFAULT_RUNTIME_IMAGE) || repository === builtDependencyRepository(name) || deployment) {
    return `--tag names an image omega deploy uses itself: a serve runtime, a local deployment's (a repository starting with ` +
      `${prefixes.map((item) => `${item}-`).join(" or ")}, which holds its revisions and dependency images), or ${builtDependencyRepository(name)}, ` +
      "which holds the dependency images omega deploy build makes for this project. Choose another name.";
  }
  const part = tagOf(tag);
  if (part !== undefined && /^r[0-9]+$/u.test(part)) {
    return `--tag ends in :${part}; r<N> tags are reserved for local deployments' revisions. Choose another tag, such as :1.0.`;
  }
  return undefined;
}
