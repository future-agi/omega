// Manifest env for execution. A dotenv file or a map, at the project level and per entry, is applied to
// this process before any entry module is imported, so module code and runs see it. A variable the shell
// already set keeps the shell's value (the dotenv convention). One omega dev process has one environment,
// so two entries that set the same variable to different values cannot both have it: the later entry gets
// an `env_conflict` load error instead of silently running with the other's value.

import { realpathSync } from "node:fs";
import path from "node:path";
import { studioProjectEnvNameProblem, type StudioManifestEnv } from "@omega/studio-protocol";
import { StudioEntryLoadFailure } from "./kinds/kind.js";
import { readConfinedEnvFileText } from "./langgraph-dotenv.js";

/** Parses a dotenv file: `NAME=value`, optional `export `, quotes, `#` comments, `\n` in double quotes. */
export function parseDotenv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (match === null) continue;
    let value = match[2]!;
    if (value.startsWith('"') && value.lastIndexOf('"') > 0) value = value.slice(1, value.lastIndexOf('"')).replace(/\\n/g, "\n");
    else if (value.startsWith("'") && value.lastIndexOf("'") > 0) value = value.slice(1, value.lastIndexOf("'"));
    else value = value.replace(/\s+#.*$/, "").trim();
    values[match[1]!] = value;
  }
  return values;
}

/** The variables an env declaration names; a file is read relative to `baseDir`. */
export function readManifestEnv(env: StudioManifestEnv, baseDir: string): Record<string, string> {
  if (typeof env !== "string") return { ...env };
  const file = path.resolve(baseDir, env);
  try { return parseDotenv(readProjectText(file)); }
  catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "does not exist" : "could not be read";
    throw new StudioEntryLoadFailure("env_unreadable", `The env file ${env} ${reason}.`, "Create it, or remove `env` from omega.studio.json.");
  }
}

/**
 * The variables an env declaration names, for a host process that reads a tenant project's file (the studio worker of a server,
 * the Python auth worker's start): a file is read with the langgraph.json env file's containment, a regular file inside the
 * project's real root, with no symbolic link at any component and at most LANGGRAPH_DOTENV_MAX_BYTES. Anything else is refused
 * as `env_unreadable`, naming the file and not a value.
 */
export function readConfinedManifestEnv(env: StudioManifestEnv, root: string): Record<string, string> {
  if (typeof env !== "string") return { ...env };
  let text: string;
  try { text = readConfinedEnvFileText(realpathSync(root), env, "omega.studio.json env"); }
  catch (error) {
    const message = error instanceof Error && error.message.startsWith("omega.studio.json env") ? error.message : "omega.studio.json env file could not be read.";
    throw new StudioEntryLoadFailure("env_unreadable", message, "Keep the env file inside the project as a regular file, or remove `env` from omega.studio.json.");
  }
  return parseDotenv(text);
}

/** Applies env to one process environment and remembers who set what. */
export class StudioEnvironment {
  private readonly applied = new Map<string, { readonly value: string; readonly by: string }>();
  private readonly stagedValues = new Map<string, { readonly value: string; readonly by: string }>();
  private readonly declared = new Set<string>();
  /** Every value the project gave, by name (the first one; a different second one is a conflict), applied, staged or overridden by the shell. */
  private readonly given = new Map<string, string>();

  constructor(private readonly target: NodeJS.ProcessEnv = process.env) {}

  /**
   * Checks every variable first, then sets the ones the shell has not set. Throws `env_conflict`, setting
   * nothing, when another entry already set one of them to a different value.
   */
  apply(values: Readonly<Record<string, string>>, by: string): void {
    this.assertNoConflict(values, by);
    for (const [name, value] of Object.entries(values)) {
      if (this.applied.has(name) || (Object.hasOwn(this.target, name) && typeof this.target[name] === "string")) continue;
      Object.defineProperty(this.target, name, { value, enumerable: true, configurable: true, writable: true });
      this.applied.set(name, { value, by });
    }
  }

  /**
   * Holds the values for the one child that names them, and never writes the target: a process, tool or later child
   * started from the target's environment does not get them. They are declared (every redactor masks them) and
   * conflict with a different value for the same name, applied or staged, like an applied one; the shell's value
   * wins here too, so a name the target already has is declared and not staged. An address is taken here (isAgentAddress).
   */
  stage(values: Readonly<Record<string, string>>, by: string): void {
    this.assertNoConflict(values, by, isAgentAddress);
    for (const [name, value] of Object.entries(values)) {
      if (this.applied.has(name) || this.stagedValues.has(name) || (Object.hasOwn(this.target, name) && typeof this.target[name] === "string")) continue;
      this.stagedValues.set(name, { value, by });
    }
  }

  /** The staged values by name: what a child that names them is started with (the shell's own values are not here). */
  staged(): Readonly<Record<string, string>> {
    return Object.assign(Object.create(null) as Record<string, string>, Object.fromEntries([...this.stagedValues].map(([name, entry]) => [name, entry.value])));
  }

  /** Checks every variable first: setting or staging nothing when another source set one to a different value. */
  private assertNoConflict(values: Readonly<Record<string, string>>, by: string, taken: (name: string) => boolean = () => false): void {
    // Host configuration and loader names are refused before anything is declared, applied or staged; the message names the key only.
    for (const name of Object.keys(values)) {
      const reserved = taken(name) ? undefined : studioProjectEnvNameProblem(name);
      if (reserved !== undefined) {
        throw new StudioEntryLoadFailure("env_unreadable", `${by}: ${reserved}.`, `Remove ${name} from the project env; the host sets it.`);
      }
    }
    for (const [name, value] of Object.entries(values)) for (const kept of [value, this.inUse(name)]) if (kept !== undefined) for (const secret of variableSecrets(name, kept)) this.declared.add(secret);
    for (const [name, value] of Object.entries(values)) if (!this.given.has(name)) this.given.set(name, value);
    for (const [name, value] of Object.entries(values)) {
      const earlier = this.applied.get(name) ?? this.stagedValues.get(name);
      if (earlier !== undefined && earlier.value !== value) {
        throw new StudioEntryLoadFailure("env_conflict",
          `${by} sets ${name}, which ${earlier.by} already set to a different value; one omega dev process has one environment.`,
          `Give ${name} the same value in both, or move one of them to its own project.`);
      }
    }
  }

  /** The values applied to the target so far, by name: the project's accepted names, for a child started from an explicit environment. */
  appliedValues(): Record<string, string> {
    return Object.fromEntries([...this.applied].map(([name, entry]) => [name, entry.value]));
  }

  /** Declares values the shell already holds (a name a bridge forwards to its child), so every redactor masks them; nothing is applied or staged. */
  declareValues(values: Iterable<string>): void {
    for (const value of values) this.declared.add(value);
  }

  /** The project's own values by name (manifest env, entry env, langgraph.json env, selected requiredEnv/optionalEnv), whatever the shell set. */
  projectValues(): Readonly<Record<string, string>> {
    return Object.assign(Object.create(null) as Record<string, string>, Object.fromEntries(this.given));
  }

  /** What is secret in the values a manifest declared, applied or not, and in the one in use for each name it declares: none of it may reach a browser. A provider's setting or `true` is no secret. */
  secretValues(): string[] {
    return [...this.declared];
  }

  /** What the target holds for a name now: the shell's value, which wins over the project's, so it is as secret as that one. */
  private inUse(name: string): string | undefined {
    return Object.hasOwn(this.target, name) ? this.target[name] : undefined;
  }
}

/**
 * Whether the env of a langgraph.json may set `name` although this process never takes it from a project: a name that says where
 * something is called, such as OPENAI_BASE_URL. In this process it could turn a call of Omega's, with a key of the host's, to another
 * place. That env is given to the project's agent process alone, whose code decides itself what it calls. A name that begins like one
 * of the host's or a loader's own (OMEGA_, FI_, AGENTCC_, PYTHON, GIT_) stays refused there too, whatever it ends with.
 */
export function isAgentAddress(name: string): boolean {
  return studioHostEnvNameClass(name) === "credential redirect" && !regExpTest(/^(?:PYTHON|(?:OMEGA|FI|AGENTCC|NODE|LD|DYLD|MALLOC|GIT|OPENSSL)_)/iu, name);
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { studioHostEnvNameClass } from "@omega/studio-protocol";
import { regExpTest } from "../own-fields.js";
import { readProjectText } from "./project-text.js";
import { variableSecrets } from "../boundary/provider-setting-secrets.js";
