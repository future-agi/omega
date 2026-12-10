// The runtime a local deploy builds FROM: one concern. Which runtime image a project needs (the default tag
// runs Node 22; omega.studio.json `build.node` 24 picks `<default>-node24`, built FROM node:24-bookworm-slim),
// whether the one on this host will do, and building it from the omega that is running when it will not. Only the
// deployer's own tags are replaced on their own; an image the caller named is refused with the fix instead.

import { DEFAULT_NODE_MAJOR } from "./build-config.js";
import { buildProgress } from "./build-progress.js";
import type { DockerRunner } from "./docker-runner.js";
import {
  DEFAULT_BASE_IMAGE, DEFAULT_RUNTIME_IMAGE, NON_ROOT_RUNTIME_CONTRACT, ORDINARY_CHECKOUT_RUNTIME_CONTRACT, PUBLISHED_RUNTIME_DIGESTS, PUBLISHED_RUNTIME_REPOSITORY, publishedRuntimeImage,
  RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL, RUNTIME_SOURCE_LABEL
} from "./dockerfile.js";
import { LocalDeployError } from "./local-record.js";
import { controlField } from "./revision-control-client.js";
import { buildRuntimeImage, runtimeImageState, type RuntimeImageBuildReason } from "./runtime-image.js";
import { describeRuntimeSource, runtimeSource, type RuntimeSource } from "./runtime-source.js";

export interface RuntimeChoice {
  readonly image: string;
  readonly baseImage: string;
  /** The deployer's own tag (the default, or its -node<major> sibling): replaced on its own when it will not do. */
  readonly ownTag: boolean;
  /** The Node major the project asked for, when it asked. */
  readonly node?: number;
  /** The lowest runtime contract the project needs (dockerfile.ts). */
  readonly contract: string;
}

/** The runtime tag for a Node major: the default tag for 22, `<default>-node<major>` for another. */
export function runtimeTagFor(node: number): string {
  return node === DEFAULT_NODE_MAJOR ? DEFAULT_RUNTIME_IMAGE : `${DEFAULT_RUNTIME_IMAGE}-node${node}`;
}

export function chooseRuntime(options: {
  readonly runtimeImage?: string; readonly baseImage?: string; readonly node?: number; readonly usesBuildKey?: boolean;
}): RuntimeChoice {
  const named = options.runtimeImage !== undefined && options.runtimeImage !== DEFAULT_RUNTIME_IMAGE;
  const node = options.node;
  const image = named ? options.runtimeImage! : runtimeTagFor(node ?? DEFAULT_NODE_MAJOR);
  const baseImage = options.baseImage ?? (node === undefined || node === DEFAULT_NODE_MAJOR ? DEFAULT_BASE_IMAGE : `node:${node}-bookworm-slim`);
  const contract = NON_ROOT_RUNTIME_CONTRACT;
  return { image, baseImage, ownTag: !named, contract, ...(node === undefined ? {} : { node }) };
}

/** The variable that names the runtime image an exported Dockerfile builds FROM; `local` names omega-serve-runtime:local. */
export const RUNTIME_IMAGE_ENV = "OMEGA_RUNTIME_IMAGE";

export interface ExportRuntimeOptions {
  /** --runtime-image, when given. */
  readonly flag?: string;
  /** Where OMEGA_RUNTIME_IMAGE is read (default process.env). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The running omega's source (default runtimeSource()); one that cannot be read counts as no release. */
  readonly source?: () => RuntimeSource;
  /** Published digests by omega version (default PUBLISHED_RUNTIME_DIGESTS). */
  readonly digests?: Readonly<Record<string, string>>;
  /** Where published runtimes live (default PUBLISHED_RUNTIME_REPOSITORY, unset until a release publishes one). */
  readonly repository?: string;
}

export interface ExportRuntime {
  readonly image: string;
  /** Which step chose it: --runtime-image, OMEGA_RUNTIME_IMAGE, the published image of this release, or the local tag. */
  readonly from: "flag" | "env" | "release" | "default";
  /** The published image, which `docker build` pulls from its registry. */
  readonly published: boolean;
}

/** An image reference: [host[:port]/]path[:tag][@sha256:<64 hex>]; a host has a dot or a port, or is localhost, as Docker reads one. */
const RUNTIME_REFERENCE = /^(?:(?:localhost(?::[0-9]+)?|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+(?::[0-9]+)?|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?:[0-9]+)\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/u;

/**
 * The runtime image an exported Dockerfile (`omega deploy dockerfile`, `--compose`) builds FROM, in this order:
 * --runtime-image; OMEGA_RUNTIME_IMAGE (`local` is omega-serve-runtime:local); the published image of this omega,
 * pinned by digest, when omega is an installed release package whose version has a published digest; else
 * omega-serve-runtime:local. A local deploy and `omega deploy build` do not use it: they build their runtime here.
 */
export function exportRuntimeImage(options: ExportRuntimeOptions = {}): ExportRuntime {
  if (options.flag !== undefined) return { image: options.flag, from: "flag", published: false };
  const env = options.env ?? process.env;
  const named = Object.hasOwn(env, RUNTIME_IMAGE_ENV) ? env[RUNTIME_IMAGE_ENV]?.trim() : undefined;
  if (named !== undefined && named !== "") {
    if (named === "local") return { image: DEFAULT_RUNTIME_IMAGE, from: "env", published: false };
    if (named.length > 512 || !RUNTIME_REFERENCE.test(named)) {
      throw new LocalDeployError(`${RUNTIME_IMAGE_ENV} is not an image reference (such as registry.example.com/team/runtime:1.0, ` +
        "optionally pinned by @sha256:<digest>), or local for omega-serve-runtime:local.");
    }
    return { image: named, from: "env", published: false };
  }
  let source: RuntimeSource | undefined;
  try { source = (options.source ?? runtimeSource)(); } catch { source = undefined; }
  const published = source?.kind === "package" ? publishedRuntimeImage(source.version, options.digests ?? PUBLISHED_RUNTIME_DIGESTS, options.repository ?? PUBLISHED_RUNTIME_REPOSITORY) : undefined;
  if (published !== undefined) return { image: published, from: "release", published: true };
  return { image: DEFAULT_RUNTIME_IMAGE, from: "default", published: false };
}

export interface EnsuredRuntime {
  readonly image: string;
  readonly id: string;
  readonly nodeVersion: string | null;
  readonly built: boolean;
  readonly managedContract?: boolean;
}

export async function ensureRuntime(options: {
  readonly docker: DockerRunner; readonly choice: RuntimeChoice; readonly rebuild?: boolean; readonly workspaceRoot?: string;
  readonly log: (line: string) => void;
}): Promise<EnsuredRuntime> {
  const { docker, choice, log } = options;
  let minimum = choice.contract;
  let selected: RuntimeSource | undefined;
  try { selected = runtimeSource(); } catch { selected = undefined; /* Named images stay usable without a local runtime source. */ }
  if (Number(minimum) >= 5 && selected?.kind === "checkout") minimum = String(Math.max(Number(minimum), Number(ORDINARY_CHECKOUT_RUNTIME_CONTRACT)));
  let observedManaged = false;
  let observedSource: unknown;
  const inspect: DockerRunner = async (args, callOptions) => {
    const result = await docker(args, callOptions);
    observedManaged = false;
    observedSource = undefined;
    try {
      const images: unknown = JSON.parse(result.stdout);
      const labels = controlField(controlField(Array.isArray(images) ? images[0] : undefined, "Config"), "Labels");
      const contract = controlField(labels, RUNTIME_CONTRACT_LABEL);
      observedManaged = controlField(labels, RUNTIME_IMAGE_LABEL) !== undefined && typeof contract === "string" && /^\d+$/.test(contract) && Number(contract) >= 7;
      observedSource = controlField(labels, RUNTIME_SOURCE_LABEL);
    } catch { /* Missing/malformed image evidence is not a managed capability. */ }
    return result;
  };
  const inspected = await runtimeImageState(inspect, choice.image, minimum);
  const originalManaged = observedManaged;
  // An image built from an installed omega package meets the managed contract without the Node bridge child a checkout
  // image carries (dockerfile.ts), so a checkout deploy that needs contract 6 or more counts it as outdated here.
  const packageBuilt = selected?.kind === "checkout" && Number(minimum) >= Number(ORDINARY_CHECKOUT_RUNTIME_CONTRACT)
    && inspected.state === "current" && observedSource === "package";
  const runtime: typeof inspected = packageBuilt ? { ...inspected, state: "outdated" } : inspected;
  const wrongNode = runtime.state !== "missing" && ((choice.node !== undefined && majorOf(runtime.nodeVersion) !== choice.node)
    || (Number(minimum) >= 6 && !nodeBridgeVersion(runtime.nodeVersion)));
  if (!choice.ownTag && options.rebuild !== true && (runtime.state === "outdated" || runtime.state === "foreign" || wrongNode)) {
    const why = runtime.state === "foreign"
      ? `is not an Omega serve runtime (it has no ${RUNTIME_IMAGE_LABEL} label)`
      : packageBuilt
        ? `was built from an installed omega package (its ${RUNTIME_SOURCE_LABEL} label is package), and a deploy from an Omega checkout needs a runtime built from the checkout`
      : runtime.state === "outdated"
        ? `was built for an older omega serve (its ${RUNTIME_CONTRACT_LABEL} label is below ${minimum}${Number(minimum) < 6 ? ", so its files may be unreadable by its non-root user" : ""})`
        : choice.node !== undefined && majorOf(runtime.nodeVersion) !== choice.node
          ? `runs Node ${runtime.nodeVersion ?? "of an unknown version"}, and omega.studio.json build.node asks for ${choice.node}`
          : `runs Node ${runtime.nodeVersion ?? "of an unknown version"}; this runtime requires Node 22.18 or newer`;
    throw new LocalDeployError(`The runtime image ${choice.image} ${why}. Pass --rebuild-runtime to build the runtime into that tag from this omega, ` +
      "or name another image.");
  }
  if (options.rebuild !== true && runtime.state === "current" && !wrongNode) {
    return { image: choice.image, id: runtime.id ?? `tag:${choice.image}`, nodeVersion: runtime.nodeVersion, built: false,
      managedContract: observedManaged };
  }
  const because: RuntimeImageBuildReason = options.rebuild === true || runtime.state === "current" ? "requested" : runtime.state;
  const why = {
    missing: "", requested: wrongNode ? ` (the one on this host runs Node ${runtime.nodeVersion}; the project asks for ${choice.node})` : "",
    outdated: packageBuilt ? " (the one on this host was built from an installed omega package)" : " (the one on this host was built for an older omega serve)", foreign: " (the image with that tag is not an Omega serve runtime)"
  };
  const source = selected === undefined ? "this omega" : describeRuntimeSource(selected);
  log(`Building the runtime image ${choice.image} FROM ${choice.baseImage} from ${source}${why[because]}`);
  await buildRuntimeImage({
    docker, image: choice.image, baseImage: choice.baseImage, because, onLine: buildProgress(log),
    ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot })
  });
  const built = await runtimeImageState(inspect, choice.image, minimum);
  if (Number(minimum) >= 6 && built.state !== "current") throw new LocalDeployError(`The rebuilt runtime does not satisfy contract ${minimum}.`);
  if (Number(minimum) >= 6 && !nodeBridgeVersion(built.nodeVersion)) throw new LocalDeployError("The rebuilt runtime requires Node 22.18 or newer; choose a compatible --base-image.");
  if (choice.node !== undefined && majorOf(built.nodeVersion) !== choice.node) {
    throw new LocalDeployError(`The runtime image ${choice.image} was built FROM ${choice.baseImage}, which runs Node ${built.nodeVersion ?? "of an unknown version"}, ` +
      `not the Node ${choice.node} omega.studio.json build.node asks for. Pass --base-image node:${choice.node}-bookworm-slim.`);
  }
  // The runtime it replaced, when it was one omega deploy built and no project image is still built on it (then
  // docker refuses and it stays). An image without the runtime label is never removed.
  const replaced = runtime.state === "outdated" || runtime.state === "current" ? runtime.id : null;
  if (choice.ownTag && replaced !== null && replaced !== built.id) await docker(["image", "rm", replaced]);
  // Without an ID (a Docker that does not report one) the dependency key names the tag instead.
  return { image: choice.image, id: built.id ?? `tag:${choice.image}`, nodeVersion: built.nodeVersion, built: true,
    managedContract: options.rebuild === true ? originalManaged : observedManaged };
}

function nodeBridgeVersion(version: string | null): boolean {
  const match = version === null ? null : /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match !== null && (Number(match[1]) > 22 || (Number(match[1]) === 22 && Number(match[2]) >= 18));
}

function majorOf(version: string | null): number | undefined {
  const match = version === null ? null : /^(\d+)\./.exec(version);
  return match === null ? undefined : Number(match[1]);
}
