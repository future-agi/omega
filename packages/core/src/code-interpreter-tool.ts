/**
 * code-interpreter-tool.ts: `code_interpreter`, a tool that runs a model's code in the sandbox and returns what it
 * printed and which files it wrote.
 *
 * The model sends `code` (and optionally a `language`). The tool starts `python3 -I -` or `node -` through the `run`
 * of the sandbox given in its options (not `context.sandbox`) with the code on standard input, so the code is never
 * part of an argument list or a shell string. Each call gets its own new directory, `<outputDir>/run-<random id>`, whose
 * path the code finds in the environment variable `CODE_INTERPRETER_OUTPUT_DIR`; the files found there afterwards come
 * back as a list of paths and sizes, never contents.
 * A script that exits non-zero is a normal result: the model reads `stderr`. The tool only uses the {@link Sandbox}
 * interface, never starts a process itself and never deletes anything.
 *
 * Errors are {@link CodeInterpreterError}s that carry a code (and the name of an argument for `invalid_input`) and
 * nothing else: not the code, the output, the environment or a path.
 */
import { randomUUID } from "node:crypto";
import { declaredField } from "./declared-field.js";
import { ownField } from "./own-fields.js";
import { withBuiltInToolIdentity } from "./built-in-tool-identity.js";
import { defineTool, type ToolRegistry } from "./tools.js";
import type { JsonObject, JsonValue, Sandbox, SandboxCommandResult, ToolApprovalPolicy, ToolDefinition, ToolExecutionContext } from "./types.js";

/** The most characters of `code` one call may send. */
export const CODE_INTERPRETER_MAX_CODE_CHARS = 100_000;
/** The most files one result lists; more files set `artifactsTruncated`. */
export const CODE_INTERPRETER_MAX_ARTIFACTS = 20;
/** A file larger than this many bytes is listed with `bytes: null` and `tooLarge: true`. */
export const CODE_INTERPRETER_MAX_ARTIFACT_BYTES = 1_000_000;

/** A language the tool can run. */
export type CodeInterpreterLanguage = "python" | "javascript";

/** Why a call failed. `artifact_too_large` is reserved: an oversized file is reported in the result, not thrown. */
export type CodeInterpreterErrorCode =
  | "invalid_input"
  | "unsupported_language"
  | "code_too_large"
  | "timeout"
  | "cancelled"
  | "sandbox_unavailable"
  | "artifact_too_large";

const ERROR_TEXT: Readonly<Record<CodeInterpreterErrorCode, string>> = {
  invalid_input: "the arguments are not valid",
  unsupported_language: "that language is not configured for this tool",
  code_too_large: "the code is over the size cap",
  timeout: "the sandbox stopped the code at its time limit",
  cancelled: "the call was cancelled",
  sandbox_unavailable: "the sandbox could not run the code",
  artifact_too_large: "an output file is over the size cap"
};

/**
 * A `code_interpreter` call failed. The message, which is the error the model reads, starts with
 * `CodeInterpreterError (<code>)` and holds no code, output, path or environment.
 */
export class CodeInterpreterError extends Error {
  /** Always `"CodeInterpreterError"`. */
  override readonly name = "CodeInterpreterError";
  constructor(
    /** What went wrong. */
    readonly code: CodeInterpreterErrorCode,
    /** For `invalid_input`: the name of the argument at fault (`code`, `language` or `arguments`). */
    readonly field?: string
  ) {
    super(`CodeInterpreterError (${code}): ${ERROR_TEXT[code]}${field !== undefined ? ` [${field}]` : ""}`);
  }
}

/** The options of {@link createCodeInterpreterTool}. Only own fields (and those of an own class or base object) count. */
export interface CodeInterpreterToolOptions {
  /** The sandbox the code runs in. Required. */
  readonly sandbox: Sandbox;
  /**
   * Languages the model may choose from (default `["python", "javascript"]`; the first is used when the model names
   * none). Python runs as `python3 -I -`, JavaScript as `node -`. `["python"]` turns JavaScript off.
   */
  readonly languages?: readonly CodeInterpreterLanguage[];
  /** The working directory of the code and the base of `outputDir` (default `"."`). */
  readonly cwd?: string;
  /** Where each call's files go, relative to `cwd` (default `".code-interpreter/out"`). Absolute paths and `..` are refused. */
  readonly outputDir?: string;
  /** Time limit of one call in milliseconds, an integer from 1 to 600000 (default 30000). */
  readonly timeoutMs?: number;
  /** Cap on the characters of each of stdout and stderr, an integer from 1 to 1000000 (default 20000). */
  readonly maxOutputChars?: number;
  /** Approval policy (default on-risk, as the tool's risk is high). */
  readonly approval?: ToolApprovalPolicy;
  /** `false` turns the tool off: {@link registerCodeInterpreterTool} registers nothing. Default on, behind approval. */
  readonly enabled?: boolean;
}

/** One file the code left in its output directory. */
export interface CodeInterpreterArtifact {
  /** The file's path in the sandbox. */
  readonly path: string;
  /** Its size in bytes, or `null` when it is over the cap or the sandbox cannot say. */
  readonly bytes: number | null;
  /** `true` when the file is over {@link CODE_INTERPRETER_MAX_ARTIFACT_BYTES}. */
  readonly tooLarge?: true;
}

/** What `code_interpreter` returns. */
export interface CodeInterpreterResult {
  /** The language that ran. */
  readonly language: CodeInterpreterLanguage;
  /** The exit code; non-zero is a result, not an error. */
  readonly exitCode: number;
  /** Standard output, as its head and tail after a notice when over the cap. */
  readonly stdout: string;
  /** Standard error, capped like `stdout`. */
  readonly stderr: string;
  /** `true` when the sandbox stopped the code at its time limit. */
  readonly timedOut: boolean;
  /** The files in the call's output directory, sorted by path, with sizes only. */
  readonly artifacts: readonly CodeInterpreterArtifact[];
  /** `true` when there were more than {@link CODE_INTERPRETER_MAX_ARTIFACTS} files, or the sandbox listed only part of the directory. */
  readonly artifactsTruncated?: true;
  /** `true` when the sandbox could not list the output directory; `artifacts` is then empty and says nothing. */
  readonly artifactsUnavailable?: true;
}

const DEFAULT_LANGUAGES: readonly CodeInterpreterLanguage[] = ["python", "javascript"];
const DEFAULT_OUTPUT_DIR = ".code-interpreter/out";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_CHARS = 20_000;
const OUTPUT_DIR_ENV = "CODE_INTERPRETER_OUTPUT_DIR";
const KEEP_FILE = ".keep";
const MAX_PATH_CHARS = 512;
const DEFAULT_APPROVAL: ToolApprovalPolicy = { mode: "on-risk", reason: "Running code can change sandbox files and use compute." };

const COMMANDS: Readonly<Record<CodeInterpreterLanguage, { readonly command: string; readonly args: readonly string[] }>> = {
  python: { command: "python3", args: ["-I", "-"] },
  javascript: { command: "node", args: ["-"] }
};

function isLanguage(value: unknown): value is CodeInterpreterLanguage {
  return value === "python" || value === "javascript";
}

function integerOption(value: unknown, field: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`code_interpreter option "${field}" must be an integer from ${min} to ${max}`);
  }
  return value;
}

function pathOption(value: unknown, field: string, fallback: string, relativeOnly: boolean): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PATH_CHARS) {
    throw new TypeError(`code_interpreter option "${field}" must be a non-empty string of at most ${MAX_PATH_CHARS} characters`);
  }
  if (value.includes("\0")) throw new TypeError(`code_interpreter option "${field}" must not contain a NUL character`);
  if (relativeOnly) {
    const absolute = value.startsWith("/") || value.startsWith("\\") || value.charAt(1) === ":";
    const escapes = value.split("/").some((part) => part === ".." || part.split("\\").includes(".."));
    if (absolute || escapes) throw new TypeError(`code_interpreter option "${field}" must be a relative path with no ".." segment`);
  }
  return value;
}

interface Settings {
  readonly sandbox: Sandbox;
  readonly languages: readonly CodeInterpreterLanguage[];
  readonly cwd: string;
  readonly outputDir: string;
  readonly timeoutMs: number;
  readonly maxOutputChars: number;
  readonly approval: ToolApprovalPolicy;
  readonly enabled: boolean;
}

function readSettings(options: CodeInterpreterToolOptions, factory: string): Settings {
  if (options === null || typeof options !== "object") throw new TypeError('code_interpreter options must be an object with a "sandbox"');
  const sandbox = ownField(options, "sandbox");
  if (sandbox === null || typeof sandbox !== "object" || typeof sandbox.run !== "function") {
    throw new TypeError('code_interpreter option "sandbox" must be a Sandbox');
  }
  const rawLanguages: unknown = ownField(options, "languages");
  let languages = DEFAULT_LANGUAGES;
  if (rawLanguages !== undefined) {
    if (!Array.isArray(rawLanguages) || rawLanguages.length === 0 || rawLanguages.length > 2) {
      throw new TypeError('code_interpreter option "languages" must be a non-empty list of "python" and "javascript"');
    }
    const picked: CodeInterpreterLanguage[] = [];
    for (let index = 0; index < rawLanguages.length; index += 1) {
      const entry: unknown = rawLanguages[index];
      if (!isLanguage(entry)) throw new TypeError('code_interpreter option "languages" must be a non-empty list of "python" and "javascript"');
      if (!picked.includes(entry)) picked.push(entry);
    }
    languages = picked;
  }
  const rawApproval: unknown = ownField(options, "approval");
  let approval = DEFAULT_APPROVAL;
  if (rawApproval !== undefined) {
    const mode: unknown = rawApproval === null || typeof rawApproval !== "object" ? undefined : ownField(rawApproval as ToolApprovalPolicy, "mode");
    if (mode !== "always" && mode !== "on-risk" && mode !== "never") throw new TypeError('code_interpreter option "approval" must be a tool approval policy');
    approval = rawApproval as ToolApprovalPolicy;
  }
  const enabled: unknown = ownField(options, "enabled");
  if (enabled !== undefined && enabled !== true && enabled !== false) throw new TypeError(`${factory}: enabled must be true or false.`);
  return {
    sandbox,
    languages,
    cwd: pathOption(ownField(options, "cwd"), "cwd", ".", false),
    outputDir: trimTrailingSlashes(pathOption(ownField(options, "outputDir"), "outputDir", DEFAULT_OUTPUT_DIR, true)) || DEFAULT_OUTPUT_DIR,
    timeoutMs: integerOption(ownField(options, "timeoutMs"), "timeoutMs", DEFAULT_TIMEOUT_MS, 1, 600_000),
    maxOutputChars: integerOption(ownField(options, "maxOutputChars"), "maxOutputChars", DEFAULT_MAX_OUTPUT_CHARS, 1, 1_000_000),
    approval,
    enabled: enabled !== false
  };
}

/** `text`, or its head and tail (80% and 20% of `max`) around a notice that says how many characters were cut. */
function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.ceil(max * 0.8);
  const tail = max - head;
  const cut = text.length - max;
  return `${text.slice(0, head)}\n[… ${cut} characters cut …]\n${tail > 0 ? text.slice(text.length - tail) : ""}`;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function trimTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charAt(end - 1) === "/") end -= 1;
  return path.slice(0, end);
}

function joinPath(base: string, child: string): string {
  return base === "." || base === "" ? child : `${trimTrailingSlashes(base)}/${child}`;
}

function sandboxFailure(error: unknown, signal: AbortSignal | undefined): CodeInterpreterError {
  if (signal?.aborted === true) return new CodeInterpreterError("cancelled");
  const name = error instanceof Error ? error.name : "";
  const code = error !== null && typeof error === "object" ? ownField(error as { code?: unknown }, "code") : undefined;
  if (name === "TimeoutError" || code === "ETIMEDOUT") return new CodeInterpreterError("timeout");
  return new CodeInterpreterError("sandbox_unavailable");
}

async function listArtifacts(sandbox: Sandbox, directory: string, signal: AbortSignal | undefined): Promise<{ artifacts: CodeInterpreterArtifact[]; truncated: boolean }> {
  // One extra name for `.keep`, and one more to tell a full list from a longer one.
  const limit = CODE_INTERPRETER_MAX_ARTIFACTS + 2;
  let names: { name: string; size?: number }[];
  // Directories and links take entry slots too, so a cut listing can hide files: say so.
  let partial = false;
  if (sandbox.listEntriesBounded !== undefined) {
    const listing = await sandbox.listEntriesBounded(directory, { maxEntries: limit });
    partial = listing.truncated === true || listing.complete !== true;
    names = listing.entries
      .filter((entry) => entry.kind === "file")
      .map((entry) => (entry.size !== undefined ? { name: entry.name, size: entry.size } : { name: entry.name }));
  } else {
    names = (await sandbox.listFiles(directory)).map((name) => ({ name }));
  }
  const sorted = names.filter((entry) => entry.name !== KEEP_FILE).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const truncated = partial || sorted.length > CODE_INTERPRETER_MAX_ARTIFACTS;
  const artifacts: CodeInterpreterArtifact[] = [];
  for (const entry of sorted.slice(0, CODE_INTERPRETER_MAX_ARTIFACTS)) {
    if (signal?.aborted === true) throw new CodeInterpreterError("cancelled");
    const path = joinPath(directory, entry.name);
    let size: number | undefined = entry.size;
    if (size === undefined && sandbox.readFileBytes !== undefined) {
      try {
        size = (await sandbox.readFileBytes(path, CODE_INTERPRETER_MAX_ARTIFACT_BYTES + 1)).length;
      } catch {
        // One unreadable entry (a directory name, a refused path) is listed without a size; the others stay.
        size = undefined;
      }
    }
    if (size !== undefined && size > CODE_INTERPRETER_MAX_ARTIFACT_BYTES) artifacts.push({ path, bytes: null, tooLarge: true });
    else artifacts.push({ path, bytes: size ?? null });
  }
  return { artifacts, truncated };
}

/**
 * Builds the `code_interpreter` tool: code in, stdout, stderr and a list of files out.
 *
 * Every option is read as an own field and checked here; a bad one throws a `TypeError` that names the option and never
 * its value. `enabled: false` does not change what this returns; it makes {@link registerCodeInterpreterTool} skip it.
 */
export function createCodeInterpreterTool(options: CodeInterpreterToolOptions): ToolDefinition {
  const settings = readSettings(options, "createCodeInterpreterTool");
  const { sandbox: configuredSandbox, languages, cwd, outputDir, timeoutMs, maxOutputChars } = settings;
  return defineTool({
    name: "code_interpreter",
    description:
      `Run ${languages.join(" or ")} code in the sandbox. The code is read from standard input. Returns exit code, stdout and stderr; ` +
      `files the code saves into the directory in the ${OUTPUT_DIR_ENV} environment variable come back as paths and sizes.`,
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", minLength: 1, maxLength: CODE_INTERPRETER_MAX_CODE_CHARS, description: "The source code to run." },
        language: { type: "string", enum: [...languages], description: `The language of the code (default ${languages[0] ?? "python"}).` }
      },
      required: ["code"],
      additionalProperties: false
    },
    annotations: withBuiltInToolIdentity("code_interpreter", {
      title: "Code interpreter",
      readOnly: false,
      risk: "high",
      approval: settings.approval
    }),
    async execute(input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
      const code: unknown = declaredField(input, "code");
      if (typeof code !== "string" || code.length === 0) throw new CodeInterpreterError("invalid_input", "code");
      if (code.length > CODE_INTERPRETER_MAX_CODE_CHARS) throw new CodeInterpreterError("code_too_large");
      const requested: unknown = declaredField(input, "language");
      if (requested !== undefined && typeof requested !== "string") throw new CodeInterpreterError("invalid_input", "language");
      for (const key of Object.keys(input)) { // the runtime adds the call's own `callId` to every tool's arguments
        if (key !== "code" && key !== "language" && key !== "callId") throw new CodeInterpreterError("invalid_input", "arguments");
      }
      const language = requested === undefined ? languages[0] : languages.find((candidate) => candidate === requested);
      if (language === undefined) throw new CodeInterpreterError("unsupported_language");
      const signal = context.signal;
      if (signal?.aborted === true) throw new CodeInterpreterError("cancelled");

      const sandbox = configuredSandbox;
      // A random id, so a new tool instance or a concurrent one on the same sandbox does not reuse a folder.
      const relativeDir = `${outputDir}/run-${randomUUID()}`;
      const directory = joinPath(cwd, relativeDir);
      let result: SandboxCommandResult;
      try {
        await sandbox.writeFile(`${directory}/${KEEP_FILE}`, "");
        if (isAborted(signal)) throw new CodeInterpreterError("cancelled");
        const command = COMMANDS[language];
        result = await sandbox.run({
          command: command.command,
          args: [...command.args],
          stdin: code,
          cwd,
          env: { [OUTPUT_DIR_ENV]: relativeDir },
          timeoutMs,
          maxOutputBytes: Math.min(maxOutputChars * 4, 16_000_000),
          ...(signal !== undefined ? { signal } : {})
        });
      } catch (error) {
        if (error instanceof CodeInterpreterError) throw error;
        throw sandboxFailure(error, signal);
      }
      if (result.cancelled === true) throw new CodeInterpreterError("cancelled");

      let listed: { artifacts: CodeInterpreterArtifact[]; truncated: boolean; unavailable?: true };
      try {
        listed = await listArtifacts(sandbox, directory, signal);
      } catch (error) {
        if (error instanceof CodeInterpreterError) throw error;
        // The code already ran: a failed file listing must not hide its output, and must not look like "no files".
        listed = { artifacts: [], truncated: false, unavailable: true };
      }
      const output: CodeInterpreterResult = {
        language,
        exitCode: result.exitCode,
        stdout: capText(result.stdout, maxOutputChars),
        stderr: capText(result.stderr, maxOutputChars),
        timedOut: result.timedOut === true,
        artifacts: listed.artifacts,
        ...(listed.truncated ? { artifactsTruncated: true as const } : {}),
        ...(listed.unavailable === true ? { artifactsUnavailable: true as const } : {})
      };
      return output as unknown as JsonValue;
    }
  });
}

/**
 * Registers `code_interpreter` in `registry` and returns the registry. With `enabled: false` it registers nothing.
 * Throws as {@link createCodeInterpreterTool} does for a bad option, and when the name is already registered.
 */
export function registerCodeInterpreterTool(registry: ToolRegistry, options: CodeInterpreterToolOptions): ToolRegistry {
  const settings = readSettings(options, "registerCodeInterpreterTool");
  if (!settings.enabled) return registry;
  return registry.register(createCodeInterpreterTool(options));
}
