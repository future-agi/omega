/**
 * `omega serve`'s precise refusal for a project that carries its own `@omega/core` (ready bar S4, part b).
 *
 * Studio's worker loads one core: the omega that serves the project's own. A project's `node_modules/@omega/core` is
 * accepted only where it is a link to that same core (packages/studio/src/module-scope.ts, projectDependencyNamespaces);
 * every other copy is refused there with one catch-all sentence, and an installed omega refuses the `@omega` npm scope
 * outright, since that scope belongs to an unrelated third party on the public registry. Neither check is loosened here:
 * this module runs in the parent only AFTER that refusal, reads the project's copy (its manifest version, and whether
 * it is a link into an Omega checkout), and turns the refusal into a refusal envelope `{ kind, code, cause, next }`
 * with code SERVE_PROJECT_CORE_MISMATCH. The cause names the two cores by version, not by path; next is the command
 * that serves the project. Nothing read here is imported or run.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectCliOrigin, type CliOrigin } from "./cli-origin.js";
import { regExpTest } from "./own-fields.js";

export const SERVE_PROJECT_CORE_MISMATCH = "SERVE_PROJECT_CORE_MISMATCH";

/**
 * The one sentence Studio's project-core refusal carries (module-scope.ts projectDependencyNamespaces), matched exactly.
 * Other refusals with the same code are not this one. serve-project-core-studio-sentence.test.ts reads module-scope.ts
 * and fails when the two sentences differ, so a rewording in Studio cannot silently turn this refusal off.
 */
export const STUDIO_PROJECT_CORE_REFUSAL = "Studio refused this project's own Omega core (the @omega/core or @future-agi/omega-core in the project's node_modules). Studio loads that copy only when it can confirm it is the Omega core this omega serve or omega dev runs, or a published copy that passes Studio's checks, and it could not confirm either here (or could not check the project's node_modules safely). Serve the project with the omega that created it, or remove the project's node_modules copy of the core.";

/** The refusal envelope (shape r2): what kind of refusal, its code, why, and the command that fixes it. */
export interface ServeRefusalEnvelope {
  readonly kind: "setup";
  readonly code: typeof SERVE_PROJECT_CORE_MISMATCH;
  readonly cause: string;
  readonly next: string;
  readonly docs?: string;
  readonly retryable?: boolean;
}

/** The page that explains this refusal. */
const SERVE_REFUSAL_DOCS = "https://docs.futureagi.com/docs/omega/reference/cli/serve#project-core-mismatch";

/** The refusal `omega serve` throws in place of Studio's catch-all, carrying the envelope as own fields. */
export class ServeProjectCoreRefusal extends Error implements ServeRefusalEnvelope {
  override readonly name = "ServeProjectCoreRefusal";
  readonly kind = "setup" as const;
  readonly code = SERVE_PROJECT_CORE_MISMATCH;
  override readonly cause: string;
  readonly next: string;
  readonly docs = SERVE_REFUSAL_DOCS;
  readonly retryable = false;

  constructor(studioMessage: string, cause: string, next: string) {
    super([
      studioMessage,
      `omega serve refused this project: ${SERVE_PROJECT_CORE_MISMATCH} (setup)`,
      `  cause  ${cause}`,
      `  next   ${next}`
    ].join("\n"));
    this.cause = cause;
    this.next = next;
  }

  /** The envelope alone, as a plain object. */
  envelope(): ServeRefusalEnvelope {
    return { kind: this.kind, code: this.code, cause: this.cause, next: this.next, docs: this.docs, retryable: this.retryable };
  }
}

/** The core this omega runs: how the cause names it, its folder where it has one (a checkout or runtime image), and the command that runs this omega. */
interface ServingCore { readonly label: string; readonly dir?: string; readonly command: string }

/** The project's own `@omega/core`: its version, how the cause names where it comes from, and the checkout CLI that serves it, if any. */
interface ProjectCore { readonly dir: string; readonly version: string; readonly from: string; readonly checkoutCli?: string }

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const MAX_MANIFEST_BYTES = 1024 * 1024;

/** A manifest's own string field, or undefined: no prototype read, no file over 1 MiB. */
function manifestField(file: string, field: "name" | "version"): string | undefined {
  try {
    if (!lstatSync(file).isFile() || lstatSync(file).size > MAX_MANIFEST_BYTES) return undefined;
    const json: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (json === null || typeof json !== "object" || Array.isArray(json)) return undefined;
    const value: unknown = Object.getOwnPropertyDescriptor(json, field)?.value;
    return typeof value === "string" ? value : undefined;
  } catch { return undefined; }
}

function versionOf(dir: string): string | undefined {
  const version = manifestField(path.join(dir, "package.json"), "version");
  return version !== undefined && regExpTest(VERSION, version) ? version : undefined;
}

function servingCore(origin: CliOrigin): ServingCore | undefined {
  if (origin.kind === "checkout" || origin.kind === "runtime-image") {
    const version = versionOf(origin.coreDir);
    if (version === undefined) return undefined;
    const cli = path.join(origin.root, "packages", "cli", "dist", "index.js");
    const command = origin.kind === "checkout" && existsSync(cli) && !regExpTest(CONTROL, cli) ? `node ${shellWord(cli)}` : "omega";
    return { label: `@omega/core ${version}, from this omega's ${origin.kind === "checkout" ? "checkout" : "runtime image"}`, dir: origin.coreDir, command };
  }
  return { label: `the @omega/core built into omega ${origin.kind === "bundle" ? origin.version : origin.identity.version}, installed`, command: "omega" };
}

/** The checkout CLI beside a core folder `<root>/packages/core` of an Omega workspace, where it is built. */
function checkoutCliOf(coreDir: string): string | undefined {
  const packages = path.dirname(coreDir);
  if (path.basename(coreDir) !== "core" || path.basename(packages) !== "packages") return undefined;
  const root = path.dirname(packages);
  const cli = path.join(packages, "cli", "dist", "index.js");
  if (!existsSync(path.join(root, "pnpm-workspace.yaml")) || manifestField(path.join(packages, "cli", "package.json"), "name") !== "@omega/cli") return undefined;
  return existsSync(cli) && lstatSync(cli).isFile() ? cli : undefined;
}

/** Whether `file` is `root` or inside it. */
function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function projectCore(root: string): ProjectCore | undefined {
  const slot = path.join(root, "node_modules", "@omega", "core");
  try {
    const stat = lstatSync(slot, { throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    const dir = realpathSync(slot);
    if (manifestField(path.join(dir, "package.json"), "name") !== "@omega/core") return undefined;
    const version = versionOf(dir) ?? "of an unreadable version";
    // A checkout CLI is named only where the link leaves the project (omega init links a checkout by absolute path): a
    // checkout-shaped folder the project itself carries is not offered as a command to run, nor a path with a control character.
    const cli = within(realpathSync(root), dir) ? undefined : checkoutCliOf(dir);
    const checkoutCli = cli !== undefined && !regExpTest(CONTROL, cli) ? cli : undefined;
    const from = !stat.isSymbolicLink() ? "a copy in node_modules" : checkoutCli !== undefined ? "a link to an Omega checkout" : "a link";
    return { dir, version, from, ...(checkoutCli === undefined ? {} : { checkoutCli }) };
  } catch { return undefined; }
}

const SHELL_SAFE = /^[A-Za-z0-9_./:@%+=,-]+$/u;
// C0 and C1 control characters: a path holding one is not printed as a command.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
/** The serve option whose value can hold a database password: `next` shows a placeholder in its place. */
const RUN_STORE_URL_FLAG = "--run-store-url";
const RUN_STORE_URL_SHOWN = "<run store URL>";

/** The serve arguments as `next` repeats them: the --run-store-url value replaced by a placeholder. */
function repeatedArgs(args: readonly string[]): string[] {
  return args.map((arg, index) => index > 0 && args[index - 1] === RUN_STORE_URL_FLAG ? RUN_STORE_URL_SHOWN
    : arg.startsWith(`${RUN_STORE_URL_FLAG}=`) ? `${RUN_STORE_URL_FLAG}=${RUN_STORE_URL_SHOWN}` : arg);
}

/** A word a POSIX shell reads back as itself. */
function shellWord(value: string): string {
  return value !== "" && regExpTest(SHELL_SAFE, value) ? value : `'${value.split("'").join("'\\''")}'`;
}

/** The directory this module's own code is in (the bundle's chunks, a checkout's dist or src). */
function ownDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

/**
 * The precise refusal for a Studio module-scope refusal (code ERR_OMEGA_MODULE_SCOPE) when the project at
 * `projectPath` holds an `@omega/core` that is not the core this omega runs; undefined otherwise (no project copy, the
 * same core, or an origin this omega cannot name), so the caller keeps Studio's refusal as it is.
 * `args` are the serve arguments, repeated in `next`.
 */
export function serveProjectCoreRefusal(studioMessage: string, projectPath: string, args: readonly string[], from: string = ownDir()): ServeProjectCoreRefusal | undefined {
  if (studioMessage !== STUDIO_PROJECT_CORE_REFUSAL) return undefined;
  let origin: CliOrigin;
  try { origin = detectCliOrigin(from); } catch { return undefined; }
  // --project may name the manifest file itself; its folder is the project root.
  const root = lstatSync(projectPath, { throwIfNoEntry: false })?.isFile() === true ? path.dirname(projectPath) : projectPath;
  const serving = servingCore(origin);
  const project = projectCore(root);
  if (serving === undefined || project === undefined) return undefined;
  if (serving.dir !== undefined && realpathSync(serving.dir) === project.dir) return undefined;
  const cause = `this project's @omega/core ${project.version} (${project.from}) is not the core this omega runs (${serving.label}); ` +
    "Studio loads only the core of the omega that serves the project, so it refused the project's copy.";
  const serve = ["serve", ...repeatedArgs(args)].map(shellWord).join(" ");
  const pnpm = `pnpm --dir ${shellWord(root)}`;
  const next = project.checkoutCli !== undefined ? `node ${shellWord(project.checkoutCli)} ${serve}`
    : serving.dir !== undefined ? `${pnpm} add ${shellWord(`@omega/core@link:${serving.dir}`)} && ${serving.command} ${serve}`
    : `${pnpm} remove @omega/core && ${serving.command} ${serve}`;
  return new ServeProjectCoreRefusal(studioMessage, cause, next);
}
