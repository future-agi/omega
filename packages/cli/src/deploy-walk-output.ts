// What `omega deploy` prints on the paths a new user walks first: the short `omega deploy --help` page, the refusal when
// --local-docker finds no docker binary, and the bundle summary's reasons and next step. `omega deploy --help --all`
// prints the complete reference (deployHelp in deploy-command.ts) unchanged, opened by an index (withDeployHelpIndex).
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { directoryExclusion } from "@omega/agent-server";
import { omegaDocsUrl } from "./docs-urls.js";
import { ownField } from "./own-fields.js";

/** The page that documents every deploy form and flag. */
export const DEPLOY_REFERENCE_PAGE = omegaDocsUrl("reference/cli/deploy");

/** `omega deploy --help` (or -h) with no subcommand: the forms a first deploy needs, and where the rest is. */
export function deployShortHelp(): string {
  return [
    "omega deploy: bundle a Studio project and run it with omega serve",
    "",
    "  omega deploy --local-docker [--project <dir>] [--name <name>] [--watch]   run it in local Docker on 127.0.0.1",
    // The release command's flags, under the form they belong to, each line within 100 columns; the full text is under --help --all and in deploy.md.
    "    --release-command <cmd>      run <cmd> in the new image before the revision takes traffic;",
    "                                 it is recorded and reused. A failure keeps the live revision.",
    "      It reruns on every deploy, env set and env unset.",
    "      It is skipped on scale and rollback, and on one env change with --skip-release-command.",
    "      Pass secrets with --secret NAME; keep secrets out of the command text (it is recorded).",
    "      omega deploy --local-docker --release-command 'npm run migrate'",
    "    --release-timeout <seconds>  its time limit (1 to 3600; default 300). Alone, it reruns the",
    "                                 recorded command with that limit and records the limit",
    "    --no-release-command         clear the recorded release command",
    "  omega deploy --target <name> [--project <dir>]                            deploy to a saved control plane",
    "  omega deploy --control-plane <url> --token-file <path> [--project <dir>]  deploy to a control plane",
    "  omega deploy bundle --out <file>                                          write the bundle and print its digest",
    "  omega deploy build --tag <ref> [--push]                                   build the image without running it",
    "  omega deploy import <langgraph.json>                                      start from a LangGraph project",
    "",
    "No Docker? Run it locally with: omega serve --project <dir> --token-file <path> --create-token-file  (or omega dev)",
    "Manage: status · logs · list · revisions · rollback <n> · stop · start · restart · redeploy · scale · teardown",
    "        env list|set|unset",
    "Saved control planes: omega deploy target add|list|show|remove|use|current",
    "Options: --env NAME=value · --env-file <file> · --secret NAME · --port <n> · --no-studio · --reset-settings · --json",
    "Each command's flags: omega deploy --local-docker|env set|env unset|scale|rollback|teardown --help",
    "Full reference (tokens, managed redeploys, legacy token recovery): omega deploy --help --all",
    `Reference page: ${DEPLOY_REFERENCE_PAGE}`
  ].join("\n");
}

/** The flags that ask for the full page, as `omega help` takes them (cli-main.ts: --all, --full, --internal). */
const FULL_HELP_FLAGS = ["--all", "--full", "--internal"];

/** True when `omega deploy --help`/`-h` asks for the short page: no subcommand word before the flags, no --local-docker (its own
 * page, deploy-command-help.ts), and no full-page flag. */
export function wantsShortDeployHelp(args: readonly string[]): boolean {
  const first = args[0];
  return (first === undefined || first.startsWith("-")) && (args.includes("--help") || args.includes("-h")) && !args.includes("--local-docker") &&
    !FULL_HELP_FLAGS.some((flag) => args.includes(flag));
}

const NOT_FOUND = new Set(["ENOENT", "ENOTDIR"]);

/** A file at this path exists. Only "no such file" counts as absent; any other failure (a folder it may not search) counts as present. */
function present(file: string): boolean {
  try { return statSync(file).isFile(); }
  catch (error) { return !(error instanceof Error) || !NOT_FOUND.has(String(ownField(error, "code"))); }
}

/**
 * True only when the docker binary `omega deploy --local-docker` runs is surely absent. It is the one
 * @omega/agent-server's spawnDocker picks (OMEGA_DOCKER_BIN, else "docker"), looked up on PATH as spawn does (on Windows
 * also with .exe and .com, and in the working folder). An empty OMEGA_DOCKER_BIN, no PATH at all, a file without the
 * execute bit or a folder it may not read is not "absent": the deploy goes on and reports what running docker says.
 */
export function dockerBinaryMissing(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, cwd: string = process.cwd()): boolean {
  const binary = env.OMEGA_DOCKER_BIN ?? "docker";
  if (binary === "") return false;
  const windows = platform === "win32";
  const hasFolder = binary.includes("/") || (windows && binary.includes("\\"));
  let files: string[];
  if (hasFolder) files = [path.resolve(cwd, binary)];
  else {
    const searchPath = env.PATH;
    if (searchPath === undefined) return false;
    const folders = searchPath.split(windows ? ";" : ":");
    files = (windows ? [cwd, ...folders] : folders).map((folder) => path.resolve(cwd, folder, binary));
  }
  const candidates = windows ? files.flatMap((file) => [file, `${file}.exe`, `${file}.com`]) : files;
  return !candidates.some(present);
}

const PLAIN_WORD = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/:@%+=,_-");

/** One shell word: as it is when every character is plain, else in single quotes. */
export function shellArgument(value: string): string {
  return value !== "" && [...value].every((character) => PLAIN_WORD.has(character)) ? value : `'${value.split("'").join("'\\''")}'`;
}

/** The project folder as a printed command names it: "" for the working folder, a relative path inside it, else the absolute one. */
export function projectShown(root: string, cwd: string = process.cwd()): string {
  const relative = path.relative(cwd, root);
  if (relative === "") return "";
  return shellArgument(relative.startsWith("..") || path.isAbsolute(relative) ? root : relative);
}

/**
 * What `omega deploy --local-docker` prints on stderr when no docker binary is found, after "Deploying <name> to local
 * Docker" on stdout. Nothing was bundled or built. The last line is the no-Docker way to run the same project.
 */
export function noDockerLines(name: string, root: string, options: { readonly watch: boolean; readonly dockerSetting: string | undefined; readonly environment?: string | undefined }): string[] {
  const project = projectShown(root);
  const binary = options.dockerSetting === undefined ? "docker" : `OMEGA_DOCKER_BIN=${options.dockerSetting}`;
  return [
    `Docker is not installed or not on PATH (${binary}: command not found). Nothing was built.`,
    `Install and start Docker, then re-run: omega deploy --local-docker${project === "" ? "" : ` --project ${project}`} --name ${shellArgument(name)}${options.environment === undefined ? "" : ` --env-name ${shellArgument(options.environment)}`}${options.watch ? " --watch" : ""}`,
    `Without Docker: omega serve --project ${project === "" ? "." : project} --token-file <path> --create-token-file   (or omega dev)`
  ];
}

const REGISTRY_FILES = new Set([".npmrc", ".pypirc"]);
const KEY_FILES = new Set(["id_rsa", "id_ecdsa", "id_ed25519"]);
const KEY_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"];

/**
 * Why the bundle left a path out, in words. The reasons are @omega/agent-server's BundleExclusionReason; a secret file
 * says what it may hold, by the name the bundle matched it on (bundle.ts fileExclusion).
 */
export function leftOutReason(item: { readonly path: string; readonly reason: string }): string {
  switch (item.reason) {
    case "earlier-bundle": return `earlier bundle; to send it: --allow-secret-file ${shellArgument(item.path)}`;
    // The bundle gives a folder of a fixed name and a path that an ignore file names the same reason.
    case "local-state": return item.path.endsWith("/") && directoryExclusion(path.posix.basename(item.path)) !== undefined
      ? "local state" : "named in .dockerignore or .omegaignore";
    case "dependencies": return "dependencies";
    case "version-control": return "version control";
    case "os": return "system file";
    case "secret": {
      const name = path.posix.basename(item.path);
      const lower = name.toLowerCase();
      if (REGISTRY_FILES.has(name)) return "may hold registry tokens";
      if (name === ".netrc") return "may hold login passwords";
      if (KEY_FILES.has(name)) return "private key";
      if (KEY_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return "key or certificate";
      return "may hold secrets";
    }
    default: return item.reason;
  }
}

/**
 * "the output file" for the file an earlier run wrote to `out` inside the project, as leftOutReason cannot tell it from
 * an ignored one. Asked before the new bundle is written.
 */
export function outputFileReason(root: string, out: string, excluded: readonly { readonly path: string; readonly reason: string }[]): ReadonlyMap<string, string> {
  const output = statSync(out, { throwIfNoEntry: false });
  const isOutput = (item: { readonly path: string; readonly reason: string }): boolean => {
    if (output === undefined || item.reason !== "local-state" || item.path.endsWith("/")) return false;
    const file = statSync(path.join(root, item.path), { throwIfNoEntry: false });
    return file !== undefined && file.dev === output.dev && file.ino === output.ino;
  };
  return new Map(excluded.filter(isOutput).map((item) => [item.path, "the output file"]));
}

/** A note for each --allow-secret-file path that names no file of the project: the flag does nothing then. */
export function allowedFileNotes(projectPath: string, allowed: readonly string[]): string[] {
  const root = path.basename(projectPath) === "omega.studio.json" ? path.dirname(projectPath) : projectPath;
  const named = (given: string): boolean => {
    const relative = given.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/^\/+/u, ""); // as the bundle reads it
    const file = path.join(root, relative);
    return path.posix.normalize(relative) === relative && !relative.startsWith("../") && existsSync(file) && statSync(file).isFile();
  };
  return allowed.filter((given) => !named(given)).map((given) =>
    `Note: --allow-secret-file ${shownName(given)} names no file of the project, so it does nothing. Give the path from the project folder, such as docs/example.txt.`);
}

/** A name as a printed line shows it: as it is when plain, else as a JSON string (controls and spaces stay visible). */
export function shownName(name: string): string {
  return name !== "" && [...name].every((character) => PLAIN_WORD.has(character)) ? name : JSON.stringify(name);
}

/** The bundle summary's first and last lines; the sha256 and Left out lines go between them. */
export function bundleSummaryLines(input: {
  readonly out: string; readonly projectName: string; readonly files: number; readonly bytes: number; readonly name: string; readonly root: string;
}): { readonly first: string; readonly next: string } {
  const project = projectShown(input.root);
  return {
    first: `Wrote ${input.out}: project ${shownName(input.projectName)}, ${input.files} files, ${input.bytes} bytes`,
    next: `Next: omega deploy --local-docker${project === "" ? "" : ` --project ${project}`} --name ${shellArgument(input.name)}   (or --control-plane <url> --token-file <path>)`
  };
}

/** True when `omega deploy --help --all` (or --full, --internal) asks for the full page itself: no subcommand word first. */
export function wantsFullDeployHelp(args: readonly string[]): boolean {
  const first = args[0];
  return (first === undefined || first.startsWith("-")) && (args.includes("--help") || args.includes("-h")) &&
    FULL_HELP_FLAGS.some((flag) => args.includes(flag));
}

/**
 * The two lines `omega deploy --help --all` opens with: that this is the full reference and how to page it, and where the
 * short page and the environment-only page are. Fixed text: RC walk 16 showed a computed line count disagreeing with what
 * the terminal shows (wrapped lines), and block-head titles reading as sentence fragments.
 */
const FULL_DEPLOY_HELP_HEADER = [
  "omega deploy: the full reference. Page through it with: omega deploy --help --all | less",
  "The short page: omega deploy --help. Environment settings only: omega deploy env --help."
];

/** `omega deploy --help --all`: `reference` (deployHelp in deploy-command.ts) after its two-line header; the reference keeps its bytes. */
export function withDeployHelpIndex(reference: string): string {
  return [...FULL_DEPLOY_HELP_HEADER, reference].join("\n");
}
