// `omega deploy build --tag <ref>`: build the image `omega deploy --local-docker` would run (the same project
// check, bundle, runtime, dependencies and Dockerfile, in @omega/agent-server) and tag it, without running it;
// print the tag, the image ID and the bundle digest. The image is the caller's: it is labelled as built from the
// deployment, not with the labels teardown --local-docker selects by. The argument reader is shared with
// `omega deploy dockerfile` (deploy-dockerfile.ts).

import path from "node:path";
import {
  buildLocalDockerImage, checkDeployProject, deploymentNameFrom, imageTagProblem, SERVE_CONTAINER_PORT, SERVE_TOKEN_ENV, spawnDocker, STORE_IN_IMAGE,
  type DockerRunner, type ImageBuild
} from "@omega/agent-server";
import { excludedLines, type DeployCommandIo } from "./deploy-command.js";
import { allowedFileNotes } from "./deploy-walk-output.js";
import { maskEchoedSpan } from "./environment-variable-name.js";
import { BUILD_OVERRIDE_FLAGS, DeployBuildOverrideUsageError, isBuildOverrideFlag, withBuildOverride, type BuildOverrides } from "./deploy-build-overrides.js";

export type ImageVerb = "build" | "dockerfile";

export interface ImageArgs {
  readonly projectPath: string;
  readonly name?: string;
  readonly prefix?: string;
  /** false with --no-studio; otherwise unset, so the project's local deployment record (or a first deploy's default) decides. */
  readonly studio?: boolean;
  readonly runtimeImage?: string;
  readonly baseImage?: string;
  readonly rebuildRuntime: boolean;
  /** build: the image reference to tag the image with. */
  readonly tag?: string;
  /** Allowlisted Docker argv, in input order; absent keeps the original invocation and output. */
  readonly dockerBuildArgs?: readonly string[];
  /** --install-command / --build-command: replace the project's build.install and build.command for this run. */
  readonly buildOverrides?: BuildOverrides;
  /** --allow-secret-file paths, as given. */
  readonly allowSecretFiles?: readonly string[];
  /** Only option names, never values, for JSON output. */
  readonly forwarded?: readonly string[];
  /** dockerfile: the directory to write the Dockerfile and its build context into. */
  readonly out?: string;
  readonly stdout: boolean;
  readonly force: boolean;
  readonly compose: boolean;
  readonly json: boolean;
}

/** The options each verb takes: the ones a local deploy's image depends on, and the verb's own. */
const VALUE_FLAGS: Readonly<Record<ImageVerb, readonly string[]>> = {
  build: ["--project", "--name", "--prefix", "--runtime-image", "--base-image", "--tag", "--platform", "--build-arg", "--cache-from", "--allow-secret-file", ...BUILD_OVERRIDE_FLAGS],
  dockerfile: ["--project", "--name", "--prefix", "--runtime-image", "--out", "--allow-secret-file", ...BUILD_OVERRIDE_FLAGS]
};
const SWITCHES: Readonly<Record<ImageVerb, readonly string[]>> = {
  build: ["--no-studio", "--rebuild-runtime", "--json", "--push"],
  dockerfile: ["--no-studio", "--stdout", "--force", "--compose"]
};
const DOCKER_VALUE_FLAGS = ["--platform", "--build-arg", "--cache-from"];
const REPEATABLE_FLAGS = ["--build-arg", "--cache-from", "--allow-secret-file"]; // deployCommand reads the last one

/** The deploy help page's lines for `build` and `dockerfile` (deploy-command.ts places them after `bundle`). */
export function deployImageHelp(): string[] {
  return [
    "  omega deploy build --tag <ref> [--platform <list>] [--push] [--build-arg NAME=VALUE] [--cache-from <ref>]",
    "                     build the image --local-docker would run, tag it <ref>, and print the tag and image id",
    "                     (--json: {tag, imageId, bundleDigest}). It starts no container and writes no deployment record.",
    "                     Docker options follow the original build arguments; --platform takes a comma-separated platform list;",
    "                     --push asks Docker to push after building (any tag); --build-arg and --cache-from are repeatable.",
    "                     --install-command and --build-command replace the project's build.install and build.command for this run",
    "                     only (exec argv, no shell; never written to omega.studio.json); build and dockerfile take them, and JSON",
    "                     forwarded names the flags, never their commands. The install command runs in the dependency image.",
    "                     Build args are stored in image history; never pass secrets. JSON adds forwarded only when options",
    "                     are passed: option flags in input order, never their values. Docker options apply only to the project image.",
    "                     The image is yours: it is labelled org.omega.deploy.built-from=<name>, not with the deployment's labels,",
    "                     so teardown --local-docker leaves it, and every container run from it, alone.",
    "                     Its dependency image, <name>-deps:<key>, is yours too. To list what build made, run",
    "                     docker image ls --filter label=org.omega.deploy.built-from=<name>",
    "  omega deploy dockerfile [--out <dir>] [--stdout] [--force] [--compose]",
    "                     write the Dockerfile omega deploy build builds into <dir> (default .omega/deploy/dockerfile/<name>), with",
    "                     the bundle and the SBOM script it needs beside it, and print where; --stdout prints the Dockerfile only.",
    "                     A project with dependencies also gets their image's Dockerfile under dependencies/, to build first as",
    "                     <name>-deps:<key>. That key names the runtime by its tag (build uses its image ID), so only that FROM tag can differ.",
    "                     <dir> is outside the project or under its .omega/, which no bundle takes in. Existing files are kept unless --force.",
    "                     A Node 22 Debian project is built FROM --runtime-image, else OMEGA_RUNTIME_IMAGE (local names omega-serve-runtime:local),",
    "                     else omega-serve-runtime:local; build.node 24 and Wolfi keep their local tags. Build it on a Docker host that has that image.",
    "                     build and --local-docker ignore OMEGA_RUNTIME_IMAGE.",
    "                     --compose also writes compose.yaml, .env.example and .dockerignore: one service on 127.0.0.1:8080, its runs",
    "                     in a /data volume, OMEGA_SERVE_TOKEN read from .env (never written). Not with --stdout.",
    "                     build and dockerfile refuse a --prefix other than the project's local deployment's, as --local-docker does,",
    "                     and leave the Studio page out when that deployment was made with --no-studio. Both take --allow-secret-file <path>."
  ];
}

export function imageUsage(verb: ImageVerb): string {
  return verb === "build"
    ? "omega deploy build --tag <ref> [<dir> | --project <dir>] [--name <name>] [--prefix <prefix>] [--no-studio] [--runtime-image <ref>] " +
      "[--base-image <ref>] [--rebuild-runtime] [--platform <list>] [--push] [--build-arg NAME=VALUE] [--cache-from <ref>] [--install-command <cmd>] [--build-command <cmd>] [--allow-secret-file <path>] [--json]"
    : "omega deploy dockerfile [<dir> | --project <dir>] [--out <dir> [--force] | --stdout] [--name <name>] [--prefix <prefix>] [--no-studio] " +
      "[--runtime-image <ref>] [--install-command <cmd>] [--build-command <cmd>] [--allow-secret-file <path>] [--compose]";
}

/** `args` after the verb. --build-arg, --cache-from and --allow-secret-file are repeatable value flags. */
export function parseImageArgs(verb: ImageVerb, args: readonly string[], cwd: string = process.cwd()): ImageArgs {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  const dockerBuildArgs: string[] = [], forwarded: string[] = [], allowSecretFiles: string[] = [];
  let buildOverrides: BuildOverrides | undefined;
  let positional: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const inline = /^(--?[A-Za-z][A-Za-z0-9-]*)=([\s\S]*)$/u.exec(arg);
    const spelled = inline?.[1] ?? arg;
    const flag = spelled === "-p" ? "--project" : spelled;
    if (VALUE_FLAGS[verb].includes(flag)) {
      const value = inline === null ? args[++index] : inline[2];
      if (value === undefined || value.startsWith("--")) throw isBuildOverrideFlag(flag) ? new DeployBuildOverrideUsageError(`${flag} requires a value`) : new Error(`${flag} requires a value`);
      if (values.has(flag) && !REPEATABLE_FLAGS.includes(flag) && !isBuildOverrideFlag(flag)) throw new Error(`${flag} is given more than once; give it once.`);
      if (flag === "--build-arg" && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) {
        throw new Error("--build-arg requires NAME=VALUE; NAME must match [A-Za-z_][A-Za-z0-9_]*. Never pass secrets.");
      }
      if (isBuildOverrideFlag(flag)) {
        buildOverrides = withBuildOverride(buildOverrides, flag, value);
        if (verb === "build") forwarded.push(flag);
      }
      if (flag === "--allow-secret-file") allowSecretFiles.push(value);
      values.set(flag, value);
      if (verb === "build" && DOCKER_VALUE_FLAGS.includes(flag)) {
        dockerBuildArgs.push(flag, value);
        forwarded.push(flag);
      }
    } else if (SWITCHES[verb].includes(flag)) {
      if (inline !== null) throw new Error(`${flag} takes no value`);
      if (flag === "--push") { dockerBuildArgs.push(flag); forwarded.push(flag); }
      switches.add(flag);
    } else if (positional === undefined && !arg.startsWith("-")) {
      positional = arg;
    } else {
      throw new Error(`omega deploy ${verb} does not take ${JSON.stringify(maskEchoedSpan(arg))}. ${imageUsage(verb)}`);
    }
  }
  const project = values.get("--project");
  if (project !== undefined && positional !== undefined) throw new Error("Name the project once: as a path or with --project, not both.");
  const tag = values.get("--tag");
  if (verb === "build") {
    if (tag === undefined) throw new Error(`omega deploy build needs --tag <ref>, the name to give the image (such as registry.example.com/team/agent:1.0). ${imageUsage(verb)}`);
    const problem = imageTagProblem(tag);
    if (problem !== undefined) throw new Error(problem);
  }
  const stdout = switches.has("--stdout");
  const force = switches.has("--force");
  const compose = switches.has("--compose");
  const out = values.get("--out");
  if (stdout && compose) throw new Error("Choose --compose or --stdout, not both: --compose writes files.");
  if (stdout && out !== undefined) throw new Error("Choose --out <dir> or --stdout, not both.");
  if (stdout && force) throw new Error("--force is for --out: --stdout writes no file.");
  const name = values.get("--name");
  const prefix = values.get("--prefix");
  const runtimeImage = values.get("--runtime-image");
  const baseImage = values.get("--base-image");
  return {
    projectPath: path.resolve(cwd, positional ?? project ?? "."),
    rebuildRuntime: switches.has("--rebuild-runtime"), stdout, force, compose, json: switches.has("--json"),
    ...(dockerBuildArgs.length === 0 ? {} : { dockerBuildArgs }), ...(forwarded.length === 0 ? {} : { forwarded }),
    ...(buildOverrides === undefined ? {} : { buildOverrides }),
    ...(allowSecretFiles.length === 0 ? {} : { allowSecretFiles }),
    ...(switches.has("--no-studio") ? { studio: false } : {}),
    ...(name === undefined ? {} : { name }),
    ...(prefix === undefined ? {} : { prefix }),
    ...(runtimeImage === undefined ? {} : { runtimeImage }),
    ...(baseImage === undefined ? {} : { baseImage }),
    ...(tag === undefined ? {} : { tag }),
    ...(out === undefined ? {} : { out: path.resolve(cwd, out) })
  };
}

/** `omega deploy build ...` (`args` after `build`). Failures throw; `omega deploy` prints them, as it does its own. */
export async function deployBuildCommand(args: readonly string[], io: DeployCommandIo): Promise<number> {
  const parsed = parseImageArgs("build", args);
  const tag = parsed.tag!;
  // Checked before anything is printed, as `omega deploy --local-docker` checks it; the build checks it again.
  // Own field only, as dockerBuildArgs below: an inherited buildOverrides must not reach the build.
  const buildOverrides = Object.hasOwn(parsed, "buildOverrides") ? parsed.buildOverrides : undefined;
  const project = checkDeployProject(parsed.projectPath, ...(buildOverrides === undefined ? [] : [buildOverrides]));
  const name = parsed.name ?? deploymentNameFrom(project.name);
  const log = parsed.json ? () => undefined : (line: string) => io.print(`  ${line}`);
  for (const line of allowedFileNotes(project.root, Object.hasOwn(parsed, "allowSecretFiles") ? parsed.allowSecretFiles! : [])) io.printError(line);
  if (!parsed.json) io.print(`Building ${name} as ${tag}`);
  const docker = spawnDocker();
  // Own fields only: an inherited dockerBuildArgs or forwarded must not reach Docker or the JSON.
  const extra = Object.hasOwn(parsed, "dockerBuildArgs") ? parsed.dockerBuildArgs : undefined;
  const forwarded = Object.hasOwn(parsed, "forwarded") ? parsed.forwarded : undefined;
  // Scope passthrough to the caller's tagged image, not runtime or dependency builds.
  const buildDocker: DockerRunner = extra === undefined ? docker : (argv, ...options) => docker(
    argv[0] === "build" && argv[argv.indexOf("--tag") + 1] === tag ? [...argv, ...extra] : argv, ...options
  );
  const built = await buildLocalDockerImage({
    projectPath: project.root, tag, name, rebuildRuntime: parsed.rebuildRuntime, docker: buildDocker, log,
    ...(buildOverrides === undefined ? {} : { buildOverrides }),
    ...(parsed.studio === undefined ? {} : { studio: parsed.studio }),
    ...(parsed.prefix === undefined ? {} : { prefix: parsed.prefix }),
    ...(parsed.runtimeImage === undefined ? {} : { runtimeImage: parsed.runtimeImage }),
    ...(parsed.baseImage === undefined ? {} : { baseImage: parsed.baseImage })
  });
  if (parsed.json) io.print(JSON.stringify({
    tag: built.tag, imageId: built.imageId, bundleDigest: built.bundleDigest,
    ...(forwarded === undefined ? {} : { forwarded })
  }, null, 2));
  else for (const line of builtLines(built)) io.print(line);
  return 0;
}

function builtLines(built: ImageBuild): string[] {
  return [
    `Built ${built.tag}`,
    `  Image id        ${built.imageId}`,
    `  FROM            ${built.from}`,
    `  Bundle          ${built.bundle.files} files, sha256 ${built.bundleDigest}`,
    ...excludedLines(built.bundle.excluded),
    `  Serves          omega serve on port ${SERVE_CONTAINER_PORT}, with its runs in ${STORE_IN_IMAGE}; give it ${SERVE_TOKEN_ENV} (a token, or its sha256: digest)`
  ];
}
