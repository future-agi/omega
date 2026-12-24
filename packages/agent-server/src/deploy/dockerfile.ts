// The two Dockerfile templates of a local Docker deploy: one concern, text only. The runtime image holds
// the public omega CLI and its packages (staged by `pnpm deploy --prod`, no source, no network at build
// time) and runs `omega` as the unprivileged `node` user with /data as its writable home. A project image
// is built FROM it, or FROM the deployment's dependency image built FROM it (stages/generator.ts): the
// deployment's labels first, the bundle extracted read-only into /srv/omega/app, the SBOM of what the image
// holds, the deployment stamped into its environment, a health check, and `omega serve` on 0.0.0.0:8080
// with its run store on the /data volume.
// Optional `build.command` argv runs as node with a writable project before the SBOM, then restores root ownership
// and read-only modes; both deploy and standalone image builds pass the project's validated argv.

import { sbomInstructions } from "./sbom.js";

/** The tag the local runtime image gets unless --runtime-image names another. */
export const DEFAULT_RUNTIME_IMAGE = "omega-serve-runtime:local";
/**
 * Where a released omega's runtime image is published: one repository, tagged with the omega version. The release that
 * first publishes a runtime image sets it here together with its digest in PUBLISHED_RUNTIME_DIGESTS
 * (scripts/release/runtime-image.mjs checks it matches). None is published yet, so it is unset and the published
 * package names no image repository. Only an exported Dockerfile (`omega deploy dockerfile`, `--compose`) builds FROM
 * it, pinned by its digest, and only when the running omega is an installed release whose version has a digest
 * (local-runtime.ts exportRuntimeImage). Local deploys and `omega deploy build` build their own runtime.
 */
export const PUBLISHED_RUNTIME_REPOSITORY: string | undefined = undefined;
/** The digest of the published runtime image by omega version. None is published yet, so every export uses the local tag. */
export const PUBLISHED_RUNTIME_DIGESTS: Readonly<Record<string, string>> = Object.freeze({});

/** An image repository with no tag or digest: a registry host (optionally with a port) and a lowercase path. */
const IMAGE_REPOSITORY = /^[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/;

/**
 * The published runtime image of an omega version, pinned by digest (`<repository>:<version>@sha256:<hex>`), or
 * undefined when no repository is set or that version has no well-formed published digest.
 */
export function publishedRuntimeImage(
  version: string, digests: Readonly<Record<string, string>> = PUBLISHED_RUNTIME_DIGESTS, repository: string | undefined = PUBLISHED_RUNTIME_REPOSITORY
): string | undefined {
  if (repository === undefined || !IMAGE_REPOSITORY.test(repository)) return undefined;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(version) || !Object.hasOwn(digests, version)) return undefined;
  const digest = digests[version];
  if (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest)) return undefined;
  return `${repository}:${version}@${digest}`;
}

/** The base the runtime image starts FROM unless --base-image names another. */
export const DEFAULT_BASE_IMAGE = "node:22-bookworm-slim";
export const SERVE_CONTAINER_PORT = 8080;
export const PROJECT_DIR_IN_IMAGE = "/srv/omega/app";
export const DATA_DIR_IN_IMAGE = "/data";
export const STORE_IN_IMAGE = "/data/studio.sqlite";
/** The bundle file a project image's build context carries. */
export const BUNDLE_FILE_IN_CONTEXT = "project.tar.gz";
/** How long `omega serve` in the container lets runs finish on SIGTERM; `docker stop` waits longer. */
export const CONTAINER_GRACE_MS = 20_000;
export const CONTAINER_STOP_TIMEOUT_S = 30;
/** The longest `omega serve --grace-ms` accepts. */
export const SERVE_MAX_GRACE_MS = 600_000;
/**
 * The `omega serve --grace-ms` that fits a container stop timeout (`--drain-timeout`): a third of the window
 * below it, at most 10 s, so the server stops admitting and drains before Docker's SIGKILL (30 s gives 20 s);
 * never above SERVE_MAX_GRACE_MS (so from 611 s on, the serve drain is 600 s and Docker waits the rest).
 */
export function serveGraceMsFor(stopTimeoutS: number): number {
  const window = stopTimeoutS * 1000;
  return Math.min(SERVE_MAX_GRACE_MS, window - Math.min(10_000, Math.floor(window / 3)));
}
/** The label that marks a runtime image, and the one naming what its `omega serve` understands. */
export const RUNTIME_IMAGE_LABEL = "org.omega.runtime";
export const RUNTIME_CONTRACT_LABEL = "org.omega.runtime.contract";
/**
 * What a project image may expect of its runtime; each contract includes the ones before it. 2: `omega
 * serve` takes OMEGA_SERVE_TOKEN as a `sha256:` digest, which is all a container is given. 3: its Studio
 * accepts omega.studio.json's `build` key. 4: the runtime's files under /srv/omega are root-owned, readable
 * and traversable by all (a+rX, no group/other write) and smoke-checked as USER node, so the runtime runs
 * under any builder umask. Every deploy needs NON_ROOT_RUNTIME_CONTRACT; a runtime built for less is
 * rebuilt when it is the deployer's own tag, or refused with --rebuild-runtime for a named tag.
 * 5: its Studio accepts omega.studio.json's `bridge` key and starts each agent process it names (omega-bridge/1);
 * only a project with that key needs it (BRIDGE_RUNTIME_CONTRACT). 6: checkout images include the compiled
 * Node bridge child and require Node 22.18 or newer. 7: managed bootstrap and prepare/activate serving.
 * Checkout deploys accept 6. A package-built image carries 7 with no Node bridge child; checkout deploys at 6+ rebuild it.
 */
export const RUNTIME_CONTRACT = "7";
export const ORDINARY_CHECKOUT_RUNTIME_CONTRACT = "6";
export const MANAGED_REVISION_RUNTIME_CONTRACT = "7";
export const TOKEN_DIGEST_RUNTIME_CONTRACT = "2";
export const BUILD_KEY_RUNTIME_CONTRACT = "3";
export const NON_ROOT_RUNTIME_CONTRACT = "4";
export const BRIDGE_RUNTIME_CONTRACT = "5";

/** The label naming what the runtime was built from: `checkout` (an Omega checkout) or `package` (omega's own installed package). */
export const RUNTIME_SOURCE_LABEL = "org.omega.runtime.source";
/**
 * The label naming what the server in an image understands: fixed words, separated by commas. A platform reads it before
 * it starts a container. Images built FROM the runtime inherit it; one built on a project's own `bridge.image` only
 * copies the runtime's files, so it has no such label. docker/agent-server.Dockerfile and docker/studio.Dockerfile set the same value.
 */
export const RUNTIME_CAPABILITIES_LABEL = "org.omega.runtime.capabilities";
/** `platform-token-digest`: the server reads OMEGA_SERVE_PLATFORM_TOKEN_DIGEST. `GET /studio/v1/info` lists each word too (@omega/studio routes/capabilities.ts). */
export const RUNTIME_CAPABILITIES: readonly string[] = Object.freeze(["platform-token-digest"]);

export function nodeBridgeRuntimeEntry(source: "checkout" | "package"): string {
  return source === "checkout" ? "node_modules/@omega/studio-adapter-bridge/dist/node_runtime/runtime.mjs" : "node_runtime/runtime.mjs";
}

export function pythonBridgeRuntimeEntry(source: "checkout" | "package"): string {
  return source === "checkout" ? "node_modules/@omega/studio-adapter-bridge/dist/runtimes.js" : "python-bridge/runtimes.js";
}

export function runtimeDockerfile(options: {
  readonly baseImage: string;
  /** The CLI entry the image's `omega` runs, relative to /srv/omega (default the checkout's dist/index.js). */
  readonly entry?: string;
  readonly source?: "checkout" | "package";
  /** Whether the staged runtime carries the Node bridge child (default: true for checkout, false for minimal package). */
  readonly hasNodeBridge?: boolean;
  /** Whether the staged runtime carries the Python bridge launcher (default: false unless present in staged runtime). */
  readonly hasPythonBridge?: boolean;
  /** OCI annotations for a release build (org.opencontainers.image.*), beside the capabilities in the second LABEL instruction; none by default. */
  readonly labels?: Readonly<Record<string, string>>;
}): string {
  const entry = options.entry ?? "dist/index.js";
  if (!/^[A-Za-z0-9._/-]+$/.test(entry) || entry.split("/").includes("..")) throw new Error(`The runtime entry ${JSON.stringify(entry)} is not a plain path inside /srv/omega.`);
  const source = options.source ?? "checkout";
  const hasNodeBridge = options.hasNodeBridge ?? (source === "checkout");
  const hasPythonBridge = options.hasPythonBridge ?? false;
  const nodeEntry = nodeBridgeRuntimeEntry(source);
  const pythonEntry = pythonBridgeRuntimeEntry(source);
  const nodeRegistry = `/srv/omega/${nodeEntry.replace(/runtime\.mjs$/, "registry.mjs")}`;
  return [
    source === "checkout"
      ? "# The Omega serve runtime: the public omega CLI and the packages it runs with, staged by `pnpm deploy --prod`."
      : "# The Omega serve runtime: the omega package that built it, copied as it was installed (it carries no dependencies).",
    "# Project images are built FROM it (`omega deploy --local-docker`); it holds no project code.",
    `FROM ${options.baseImage}`,
    `LABEL ${RUNTIME_IMAGE_LABEL}="serve" ${RUNTIME_CONTRACT_LABEL}="${RUNTIME_CONTRACT}" ${RUNTIME_SOURCE_LABEL}="${source}"`,
    ...labelInstruction({ ...options.labels, [RUNTIME_CAPABILITIES_LABEL]: RUNTIME_CAPABILITIES.join(",") }),
    "ENV NODE_ENV=production",
    "COPY omega/ /srv/omega/",
    // Host umask (e.g. 077) survives COPY. Keep root ownership, allow reads/traversal, and deny node writes.
    "RUN chmod -R a+rX,go-w /srv/omega",
    // A small launcher on PATH: `omega` runs the CLI's own entry with the image's Node.
    `RUN printf '#!/bin/sh\\nexec node /srv/omega/${entry} "$@"\\n' > /usr/local/bin/omega \\`,
    " && chmod 0755 /usr/local/bin/omega \\",
    ` && mkdir -p ${PROJECT_DIR_IN_IMAGE} ${DATA_DIR_IN_IMAGE} \\`,
    ` && chown node:node ${DATA_DIR_IN_IMAGE}`,
    ...(hasNodeBridge ? [
      `RUN printf '#!/bin/sh\\nexec node /srv/omega/${nodeEntry} "$@"\\n' > /usr/local/bin/omega-bridge-node && chmod 0755 /usr/local/bin/omega-bridge-node`
    ] : []),
    ...(hasPythonBridge ? [
      `RUN printf '#!/bin/sh\\nexec node /srv/omega/${pythonEntry} "$@"\\n' > /usr/local/bin/omega-bridge-python && chmod 0755 /usr/local/bin/omega-bridge-python`
    ] : []),
    `WORKDIR ${DATA_DIR_IN_IMAGE}`,
    "USER node",
    // Smoke-test with the runtime's actual permissions, not root's ability to bypass them.
    "RUN omega serve --help > /dev/null",
    ...(hasNodeBridge ? [
      `RUN node --input-type=module -e 'const [major,minor]=process.versions.node.split(".").map(Number); if(major<22||(major===22&&minor<18))throw new Error("Node 22.18 or newer is required"); await import("${nodeRegistry}")'`
    ] : []),
    `EXPOSE ${SERVE_CONTAINER_PORT}`,
    "ENTRYPOINT [\"omega\"]",
    "CMD [\"serve\", \"--help\"]",
    ""
  ].join("\n");
}

export interface ProjectDockerfileOptions {
  /** The image it is built FROM: the runtime, or the deployment's dependency image. */
  readonly runtimeImage: string;
  readonly name: string;
  readonly revision: number;
  /** Serve the Studio page too (`omega serve --studio`). */
  readonly studio: boolean;
  /**
   * The deployment's labels. They go in one LABEL instruction right after FROM, never as `docker build
   * --label`: the classic builder commits an intermediate image per instruction (and one per `--label`), so
   * only labels set first are on every image a build leaves, and teardown finds images by these labels.
   */
  readonly labels?: Readonly<Record<string, string>>;
  /** Validated build.command argv, run in the project directory before its SBOM is collected. */
  readonly buildCommand?: readonly string[];
}

/** The ordinary project command, also used by managed per-container command overrides. */
export function projectServeCommand(studio: boolean, graceMs = CONTAINER_GRACE_MS): string[] {
  return [
    "serve", "--project", PROJECT_DIR_IN_IMAGE, "--host", "0.0.0.0", "--port", String(SERVE_CONTAINER_PORT),
    "--store", STORE_IN_IMAGE, "--grace-ms", String(graceMs), ...(studio ? ["--studio"] : [])
  ];
}

/** The project image: FROM the runtime (or its dependency image), the bundle, the SBOM, the stamp, a health check and `omega serve`. */
export function projectDockerfile(options: ProjectDockerfileOptions): string {
  const serve = projectServeCommand(options.studio);
  const probe = `fetch('http://127.0.0.1:${SERVE_CONTAINER_PORT}/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))`;
  return [
    `# Omega deployment ${options.name}, revision ${options.revision}: a project bundle served by \`omega serve\`.`,
    `FROM ${options.runtimeImage}`,
    ...labelInstruction(options.labels ?? {}),
    // Extracted as root and left read-only to the `node` user the server runs as.
    `ADD ${BUNDLE_FILE_IN_CONTEXT} ${PROJECT_DIR_IN_IMAGE}/`,
    ...(options.buildCommand === undefined ? [] : [
      "USER root",
      `RUN ${JSON.stringify(["chown", "-R", "node:node", PROJECT_DIR_IN_IMAGE])}`,
      "USER node",
      `WORKDIR ${PROJECT_DIR_IN_IMAGE}`,
      `RUN ${JSON.stringify(options.buildCommand)}`,
      "USER root",
      `RUN ${JSON.stringify(["chown", "-R", "root:root", PROJECT_DIR_IN_IMAGE])}`,
      `RUN ${JSON.stringify(["chmod", "-R", "a+rX,go-w", PROJECT_DIR_IN_IMAGE])}`,
      "USER node"
    ]),
    ...sbomInstructions(),
    `ENV OMEGA_DEPLOY_NAME=${options.name} OMEGA_DEPLOY_REVISION=${options.revision}${options.studio ? "" : " OMEGA_SERVE_NO_STUDIO=1"}`,
    `HEALTHCHECK --interval=5s --timeout=3s --start-period=30s --retries=3 CMD ${JSON.stringify(["node", "-e", probe])}`,
    `CMD ${JSON.stringify(serve)}`,
    ""
  ].join("\n");
}

/** One LABEL instruction for every label (none when there are none); values are quoted. */
function labelInstruction(labels: Readonly<Record<string, string>>): string[] {
  const pairs = Object.entries(labels).map(([key, value]) => {
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(key)) throw new Error(`Label key ${JSON.stringify(key)} is not a lowercase dotted name.`);
    return `${key}=${JSON.stringify(value)}`;
  });
  return pairs.length === 0 ? [] : [`LABEL ${pairs.join(" ")}`];
}
