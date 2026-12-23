// `omega deploy dockerfile`: write the Dockerfile `omega deploy build` builds for this project (the one
// `omega deploy --local-docker` builds, labelled as the caller's image rather than the deployment's), with the
// files it needs beside it (the bundle and the SBOM collector, plus the dependency image's Dockerfile and stage files
// under dependencies/ when the project installs anything), and print where and how to build it. It writes nothing
// while any of those files exists, unless --force, and nothing inside the project outside its .omega/, where the
// next bundle would take the files in; --stdout prints the Dockerfile alone and writes nothing.

import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { deployOutputDestination, writeDeployOutput } from "./deploy-output-file.js";
import path from "node:path";
import { localDockerImageContext, type ImageContext } from "@omega/agent-server";
import { parseImageArgs } from "./deploy-build.js";
import { excludedLines, type DeployCommandIo } from "./deploy-command.js";
import { allowedFileNotes } from "./deploy-walk-output.js";

/** Where the dependency image's build context goes inside the output directory. */
const DEPENDENCIES_DIR = "dependencies";

/** `omega deploy dockerfile ...` (`args` after `dockerfile`). Failures throw; `omega deploy` prints them, as it does its own. */
export async function deployDockerfileCommand(args: readonly string[], io: DeployCommandIo): Promise<number> {
  const parsed = parseImageArgs("dockerfile", args);
  if (parsed.out !== undefined && present(parsed.out) && !statSync(parsed.out).isDirectory()) {
    throw new Error(`--out ${parsed.out} is a file. --out names the directory to write the Dockerfile and its build context into.`);
  }
  // Own field only: an inherited buildOverrides must not reach the Dockerfile.
  const buildOverrides = Object.hasOwn(parsed, "buildOverrides") ? parsed.buildOverrides : undefined;
  for (const line of allowedFileNotes(parsed.projectPath, Object.hasOwn(parsed, "allowSecretFiles") ? parsed.allowSecretFiles! : [])) io.printError(line);
  const context = localDockerImageContext({
    projectPath: parsed.projectPath,
    ...(buildOverrides === undefined ? {} : { buildOverrides }),
    ...(parsed.studio === undefined ? {} : { studio: parsed.studio }),
    ...(parsed.name === undefined ? {} : { name: parsed.name }),
    ...(parsed.prefix === undefined ? {} : { prefix: parsed.prefix }),
    ...(parsed.runtimeImage === undefined ? {} : { runtimeImage: parsed.runtimeImage }),
    // OMEGA_RUNTIME_IMAGE names the runtime this Dockerfile builds FROM when --runtime-image does not.
    exportRuntime: { env: io.env }
  });
  if (parsed.stdout) {
    io.print(context.dockerfile.replace(/\n$/u, ""));
    const beside = Object.keys(context.files).filter((file) => file !== "Dockerfile").join(" and ");
    io.printError(`This Dockerfile is built with ${beside} beside it` +
      `${context.dependencies === null ? "" : `, FROM the dependency image ${context.dependencies.image}`}; ` +
      `omega deploy dockerfile --out <dir> writes ${context.dependencies === null ? "them" : "them and that image's Dockerfile"}.`);
    return 0;
  }
  const fallback = path.join(context.root, ".omega", "deploy", "dockerfile", context.name);
  if (parsed.out !== undefined) refuseOutInsideProject(parsed.out, context.root, fallback);
  const out = parsed.out ?? fallback;
  const files: Array<readonly [string, string | Buffer]> = [
    ...Object.entries(context.files).map(([file, content]) => [path.join(out, file), content] as const),
    ...(parsed.compose ? composeFiles(context.name).map(([file, content]) => [path.join(out, file), content] as const) : []),
    ...(context.dependencies === null ? []
      : Object.entries(context.dependencies.files).map(([file, content]) => [path.join(out, DEPENDENCIES_DIR, file), content] as const))
  ];
  if (!parsed.force) {
    const existing = files.map(([file]) => file).filter(present);
    if (existing.length > 0) {
      throw new Error(`Not overwriting ${existing.join(", ")}. Pass --force to replace ${existing.length === 1 ? "it" : "them"}, or choose another --out.`);
    }
  }
  const outputs = files.map(([file, content]) => ({ file, content, destination: deployOutputDestination(file, parsed.force) }));
  for (const { file, content, destination } of outputs) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeDeployOutput(file, content, destination);
  }
  for (const line of writtenLines(context, out)) io.print(line);
  if (parsed.compose) {
    io.print(`  Compose         cd ${shellQuote(out)} && cp .env.example .env`);
    io.print("                  Set OMEGA_SERVE_TOKEN in .env to your token; do not commit .env.");
    io.print("                  docker compose up --build");
  }
  return 0;
}

/** Compose interpolates the token at runtime; no environment values enter these generated files. */
function composeFiles(name: string): Array<readonly [string, string]> {
  return [
    ["compose.yaml", [
      "services:",
      `  ${JSON.stringify(name)}:`,
      "    build:",
      "      context: .",
      "      dockerfile: Dockerfile",
      "    ports:",
      '      - "127.0.0.1:8080:8080"',
      "    volumes:",
      "      - omega-data:/data # Run store: /data/studio.sqlite",
      "    environment:",
      '      OMEGA_SERVE_TOKEN: "${OMEGA_SERVE_TOKEN:?set OMEGA_SERVE_TOKEN in .env}"',
      "    healthcheck:",
      `      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]`,
      "      interval: 5s",
      "      timeout: 3s",
      "      start_period: 30s",
      "      retries: 3",
      "    restart: unless-stopped",
      "volumes:",
      "  omega-data: {}",
      ""
    ].join("\n")],
    [".env.example", "# Copy this file to .env and set OMEGA_SERVE_TOKEN before starting.\nOMEGA_SERVE_TOKEN=\n"],
    [".dockerignore", ".env\n.env.*\n"]
  ];
}

function writtenLines(context: ImageContext, out: string): string[] {
  const dependencies = context.dependencies;
  const dependenciesDir = path.join(out, DEPENDENCIES_DIR);
  return [
    `Wrote ${path.join(out, "Dockerfile")} for ${context.name}`,
    `  Context         ${out}: ${Object.keys(context.files).join(", ")}`,
    `  FROM            ${context.from}`,
    ...(dependencies === null ? [] : [
      `  Dependencies    ${dependenciesDir}: ${dependencies.summaries.join("; ")}`,
      `  Build first     docker build --tag ${dependencies.image} ${shellQuote(dependenciesDir)}`,
      "                  (its key names the runtime by its tag; omega deploy build keys the same image by the runtime's image ID, " +
        "so the tag it builds can differ)"
    ]),
    `  Build it with   docker build --tag <ref> ${shellQuote(out)}`,
    context.runtimePublished
      ? `  Runtime         ${context.runtimeImage} is this omega release's published runtime image; docker build pulls it`
      : `  Runtime         ${context.runtimeImage} must be on the Docker host that builds it; omega deploy build and ` +
        "omega deploy --local-docker build the default runtime image there when it is missing and do not read OMEGA_RUNTIME_IMAGE " +
        "(only omega deploy dockerfile and --compose do)",
    `  Bundle          ${context.bundle.files.length} files, sha256 ${context.bundle.sha256}`,
    ...excludedLines(context.bundle.excluded)
  ];
}

/**
 * Refuses an --out inside the project but outside its .omega/ directories: the project's next bundle (a local
 * deploy's, `omega deploy bundle`'s, this command's own) would take in the files written there. Both are compared as
 * real paths, so a link to the project is the project.
 */
function refuseOutInsideProject(out: string, root: string, fallback: string): void {
  const relative = path.relative(realPathOf(root), realPathOf(out));
  const inside = relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  if (!inside || relative.split(path.sep).includes(".omega")) return;
  throw new Error(`--out ${out} is inside the project ${root}, so its next bundle would take in the files written there. ` +
    `Choose another --out, outside the project or under its .omega/ directory, or leave --out off to write to ${fallback}.`);
}

/** The real path of `file`; when it does not exist yet, the real path of its nearest existing parent joined with the rest. */
function realPathOf(file: string): string {
  const rest: string[] = [];
  let current = path.resolve(file);
  for (;;) {
    try { return path.join(realpathSync(current), ...rest); } catch { /* not there yet: try its parent */ }
    const parent = path.dirname(current);
    if (parent === current) return path.join(current, ...rest);
    rest.unshift(path.basename(current));
    current = parent;
  }
}

/** True when something (a file, a directory or a link, even a broken one) is at `file`. */
function present(file: string): boolean {
  try { lstatSync(file); return true; } catch { return false; }
}

/** A path as one shell word: as it is when it is plain, else in single quotes. */
function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/u.test(value) ? value : `'${value.split("'").join("'\\''")}'`;
}
