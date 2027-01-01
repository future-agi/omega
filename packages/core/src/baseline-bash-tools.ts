/**
 * baseline-bash-tools.ts — the READY-TO-HAND floor: a small set of capable, shell-backed tools that EVERY agent
 * gets by default, so it reaches for a tool instead of hand-rolling primitives from scratch.
 *
 * The core personal toolkit (`createCorePersonalTools`) already gives file_read/write/list/delete + a STRUCTURED
 * `terminal_exec` (one binary + argv, no shell evaluation). That is safe but low-level: it cannot pipe, glob,
 * redirect, or chain — exactly the moves a human engineer makes constantly. This module adds the high-leverage
 * tools that turn "can run a binary" into "can do a lot":
 *   • shell      — a full bash command line (pipes | globs * redirection > chains &&) — the universal multiplier.
 *   • grep       — search file CONTENTS by regex across a tree (ripgrep if present, else grep).
 *   • find_files — locate files by name/glob.
 *   • edit_file  — surgical in-place string replace (no whole-file rewrite).
 *   • fetch_url  — HTTP GET a public http(s) URL (reach outside; the destination guard is in fetch-url-tool.ts).
 *
 * All are REAL: each executes against the active sandbox (`context.sandbox`), with bounded output and honest
 * risk/approval annotations. None is a name-only stub. Arguments are passed POSITIONALLY into the shell (never
 * string-interpolated) so a pattern/path/url cannot inject shell.
 */
import { createHash } from "node:crypto";
import { assertFileEditText, readFileEditText } from "./file-edit-text.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { createCorePersonalTools, FILE_READ_MAX_BYTES, type CorePersonalToolOptions } from "./personal-tools.js";
import { COMMAND_OUTPUT_DEFAULT_CHARS, COMMAND_OUTPUT_SANDBOX_KEEP_BYTES, COMMAND_STDERR_DEFAULT_CHARS, spillCommandOutput } from "./command-output-spill.js";
import { secretAround, withoutKeysCutBySearch } from "./runtime-tool-result-screen.js";
import { unifiedDiff } from "./unified-diff.js"; import { withBuiltInToolIdentity } from "./built-in-tool-identity.js";
import { sandboxRefusal } from "./sandbox-refusal.js"; import { applyFileEdits, type FileEditRequest } from "./file-edit-apply.js"; import { sha256Hex } from "./file-write-replaced.js";
import { fileMutationKey, withFileMutationLock, withSandboxFileLock } from "./file-mutation-queue.js";
import { filterPathsByGlob, ripgrepFileListArgs } from "./file-glob.js";
import { buildGrepArgs, type GrepOutputMode, type GrepToolRequest } from "./file-grep-args.js"; import { allowedGrepOutput, findStart, firstAllowed, posixGrepExitCode, protectedGrepOptions, PROTECTED_POSIX_GREP, protectedFindTests, ProtectedPathsSkipped, protectedRipgrepGlobs, searchPathArgument, searchPathFromRoot, unprotectedFindTests } from "./protected-search.js";
import { detectShellNetworkIsolation } from "./network-isolation.js"; import { withSearchText } from "./sandbox-request.js";
import { detectScratchWriteRefusal, noteTemporaryFiles } from "./scratch-write-refusal.js";
import { checkWrittenDocuments } from "./written-document-check.js";
import { createFetchUrlTool, type FetchUrlAllowOptions, type FetchUrlResolver } from "./fetch-url-tool.js";
import { describedShellName } from "./shell-line-wrappers.js"; import { resolveShellForTarget, shellExecutableForSandbox, shellResolutionTarget, type ResolvedShell } from "./shell-resolution.js"; import { shellLineArgs } from "./terminal-exec-command.js";
import { withoutEvidenceFields } from "./tool-evidence-projection.js";
import { guardBaselineBashTools } from "./baseline-bash-permission-guard.js";
import { inspectWslSearch, searchWithoutWslMounts, takeWslWorkspaceNotice, wslMountSkipHint } from "./wsl-mounts.js";
import type { PermissionController, ToolPermissionEnforcementOptions } from "./permissions.js";
import type { JsonObject, JsonValue, SandboxCommandResult, SandboxRunCommand, SandboxSearchProtection, ToolApprovalPolicy, ToolDefinition, ToolExecutionContext } from "./types.js";

export interface BaselineBashToolOptions {
  /**
   * Cap on returned characters: grep matches and fetch_url bodies (default 20000), and each shell stream (default
   * 10000, shown as a 3,333-character head and a 6,667-character tail). A shell stream over its cap comes back as its
   * head and tail after a notice, and the full output is saved (in the sandbox's `toolOutputDir`, else `.tool-output/`
   * at the root) for the model to read.
   */
  readonly maxOutputChars?: number;
  /**
   * Enable salience-preserving structured compression on shell streams (collapses progress bars and
   * repetitive template lines and extracts mid-log diagnostic hunks while saving the full raw stream).
   * Default false.
   */
  readonly salienceCompression?: boolean;
  /**
   * What this agent's file-reading tool is called (default `file_read`). The notice on an over-budget shell output
   * names it for reading the rest; set it when the host renames `file_read`.
   */
  readonly fileReadToolName?: string;
  /** Default command timeout in ms (default 60000). */ readonly defaultTimeoutMs?: number;
  /** Timeout for recursive file discovery. Defaults to defaultTimeoutMs; interactive callers can tighten it. */ readonly findFilesTimeoutMs?: number;
  /** Offer background shell jobs: `shell` takes `background` and `wallClockMs`, and `shell_output` and `shell_kill` join the tools. A job runs in a `LocalSandbox` or a `DockerSandbox` and ends with its run. @default false */ readonly backgroundJobs?: boolean;
  /** With `backgroundJobs`: the jobs one run may have running at once, 1 to 16. @default 4 */ readonly maxBackgroundJobs?: number; /** With `backgroundJobs`: a job may take input (`stdin`, or `tty` for a terminal), and `shell_input` joins the tools. A shell runs what it is sent, so turn it on only when your rules, hooks and approval read the `text` of `shell_input` as they read the `command` of `shell`. @default false */ readonly backgroundInput?: boolean;
  /** Default working directory for shell/grep/find (default "."). */
  readonly cwd?: string;
  /** Run bash (or the shell `OMEGA_SHELL` names) as a login shell (`-lc`). Default true; disable to preserve an injected PATH with `-c`. */
  readonly loginShell?: boolean;
  /** Internal seam for callers that already resolved the shell; omitted callers get `OMEGA_SHELL`, else bash. */
  readonly shell?: ResolvedShell;
  /** Approval policy for `shell`. `editApproval` covers `edit_file`, and `networkApproval` covers `fetch_url`. */
  readonly shellApproval?: ToolApprovalPolicy;
  readonly editApproval?: ToolApprovalPolicy;
  readonly multiFilePatch?: boolean; // Host/model opt-in to UTF-8 create/update operations; not a transaction.
  /** Approval policy for `fetch_url`. It decides who is asked; `fetch_url` refuses non-public destinations either way. */
  readonly networkApproval?: ToolApprovalPolicy;
  /** Disable fetch_url (e.g. an offline/no-egress agent). */
  readonly allowNetwork?: boolean;
  /**
   * Destinations `fetch_url` may reach beyond public `http` and `https` addresses. Without it, `fetch_url` refuses
   * `file:` URLs and every loopback, link-local and private address, checked on the address a host resolves to and
   * again on every redirect.
   */
  readonly fetchUrlAllow?: FetchUrlAllowOptions;
  /**
   * Resolves host names for `fetch_url`, on the request and every redirect; an IP address in the URL is not resolved.
   * `fetch_url` checks the addresses it returns and connects to one of them. Without it, the system's resolver answers.
   */
  readonly fetchUrlResolve?: FetchUrlResolver;
  /**
   * Grant check for `shell`, `edit_file` and `fetch_url`, as for the file tools and `terminal_exec`: a call no active grant
   * covers queues a request in the controller's store and fails, whatever `approveTool` decided. A `shell` line
   * that provably writes nothing and has no `<` needs no grant, except in the `all-permissions` mode.
   */
  readonly permissionController?: PermissionController;
  /** Mode and risk threshold of that check, as for the file tools; `false` turns the check off. */
  readonly permissionEnforcement?: ToolPermissionEnforcementOptions | false;
  /** Host-only, bounded, read-only checker of supplied snapshots; never execute project code.
   * Return 1-based post-snapshot lines; the trusted checker owns baseline matching, not line equality. */
  readonly editDiagnostics?: (
    snapshot: Readonly<{ path: string; before: string; after: string; beforeSha256: string; afterSha256: string }>,
    signal?: AbortSignal,
  ) => Promise<readonly { line: number; message: string; origin: "existing" | "introduced" | "unknown" }[]>;
  /** Opt-in, installed, single-target formatter; never enabled by model input or discovered automatically. */
  readonly editFormatter?: {
    readonly command: string;
    readonly args: (path: string) => string[];
    /** Host checks exact command grants/approval and target suitability, not just edit approval.
     * Must be bounded/cancellable via context.signal and must not mutate files or reacquire their locks. */
    readonly authorize: (command: SandboxRunCommand, context: ToolExecutionContext) => Promise<boolean>;
  };
}

const DEFAULT_OUTPUT_CHARS = 20_000;
const DEFAULT_TIMEOUT_MS = 60_000;

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = secretAround(text, max)?.start ?? max;
  return `${text.slice(0, end)}\n…[truncated ${text.length - end} chars]`;
}

function reqString(input: JsonObject, key: string): string {
  const v = declaredField(input, key); // the call's input: a field only Object.prototype holds is not given
  if (typeof v !== "string" || v.length === 0) throw new Error(`'${key}' must be a non-empty string`);
  return v;
}
function optString(input: JsonObject, key: string): string | undefined {
  const v = declaredField(input, key);
  return typeof v === "string" ? v : undefined;
}
/**
 * An optional path: an empty or blank string means "not given", so the tool searches the workspace root. Models send
 * `path: ""` for the root (gpt-oss-120b on MBPP did); passed through, it made rg and grep fail on "" while the pipe
 * into head reported exit 0, so the search came back as a confident "nothing found".
 */
function optPath(input: JsonObject, key: string): string | undefined {
  const v = optString(input, key);
  return v !== undefined && v.trim().length > 0 ? v : undefined;
}
/**
 * Keep a search inside the sandbox, as file_read is. rg and find search wherever their path argument points, so without
 * this an absolute or ../ path searched outside the workspace: on 2026-10-19 grep and find_files run from a LocalSandbox
 * read another project's files. A sandbox that resolves paths (realPath) refuses a path that escapes its root, or
 * reaches outside it through a symlink, and says when the path does not exist (rg reported that as zero matches).
 * Returns what the search must leave out: the paths file_read refuses. A search path that is one of them is refused here.
 */
async function confineSearchPath(context: ToolExecutionContext, searchPath: string, cwd: string): Promise<SandboxSearchProtection | undefined> {
  try {
    const protection = await context.sandbox.searchProtection?.(searchPathFromRoot(cwd, searchPath));
    await context.sandbox.realPath?.(searchPath);
    return protection;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/escapes root/u.test(message)) {
      throw sandboxRefusal(`Sandbox path escapes root: ${searchPath}. Search inside the workspace (omit path to search all of it).`, error);
    }
    if (/ENOENT|no such file/iu.test(message)) throw new Error(`No such file or directory in the workspace: ${searchPath}`);
    throw error;
  }
}
function optNumber(input: JsonObject, key: string): number | undefined {
  const v = declaredField(input, key);
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
function optBool(input: JsonObject, key: string): boolean | undefined {
  const v = declaredField(input, key);
  return typeof v === "boolean" ? v : undefined;
}
function jsonRecord(value: Record<string, unknown>): JsonObject {
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) result[key] = item as JsonValue;
  }
  return result;
}

/**
 * Accept either shape a model reaches for: the single `oldString`/`newString` pair, or an `edits`
 * array. Both are normalized to one batch so the apply path has exactly one code path and a
 * six-hunk refactor costs one call, one approval, and one diff.
 */
function readEditBatch(input: JsonObject): FileEditRequest[] {
  const raw = declaredField(input, "edits");
  // A NON-EMPTY array wins; an empty one is ignored. Measured live: gpt-5.6-terra fills an optional
  // array parameter with `[]` while putting the real hunk in oldString/newString, and rejecting that
  // made the tool unusable for the very shape it already supported.
  if (Array.isArray(raw) && raw.length > 0) {
    return readEditArray(raw);
  }
  const oldString = declaredField(input, "oldString");
  const newString = declaredField(input, "newString");
  const hasOp = declaredField(input, "operation") !== undefined;
  if (typeof oldString !== "string" || oldString.length === 0) {
    throw new Error(
      oldString === undefined && !hasOp
        ? missingEditStringsMessage(
            newString === undefined
              ? "`oldString` and `newString` were not supplied"
              : "`oldString` was not supplied",
          )
        : "supply either oldString + newString, or a non-empty 'edits' array of {oldString,newString}",
    );
  }
  if (typeof newString !== "string") {
    throw new Error(
      newString === undefined && !hasOp
        ? missingEditStringsMessage("`newString` was not supplied")
        : 'No edit was made: `newString` must be a string (use `newString: ""` only to delete).',
    );
  }
  return [
    { oldString, newString, ...(optBool(input, "replaceAll") === true ? { replaceAll: true } : {}) },
  ];
}

/**
 * The ready-to-hand bash tools. Returned as plain `ToolDefinition`s so callers can register them, permission-guard
 * them, or expose a subset. They depend ONLY on `context.sandbox`, so they work against any sandbox (local, docker,
 * remote) the agent runs in. Only the own properties of `options` count (one it only inherits is ignored), and an
 * `options` whose prototype is neither `Object.prototype` nor `null` throws a `TypeError` rather than lose its fields. */
export function createBaselineBashTools(options: BaselineBashToolOptions = {}): ToolDefinition[] {
  options = ownOptions(options, "createBaselineBashTools options"); const maxOut = options.maxOutputChars ?? DEFAULT_OUTPUT_CHARS; // P-POLL: own options only, failing closed
  const timeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  // Keep edit miss counters scoped to this toolkit instance; separate runs must not inherit retries.
  const editMisses = new LocalEditMisses();
  const findFilesTimeoutMs = options.findFilesTimeoutMs ?? timeoutMs;
  const baseCwd = options.cwd ?? ".";
  const configuredShell = options.shell; const shellName = describedShellName(configuredShell?.executable ?? process.env.OMEGA_SHELL);
  const bashCommandFlag = options.loginShell === false ? "-c" : "-lc";
  const resolveConfiguredShell = (target: "local" | "sandbox"): ResolvedShell => configuredShell ?? resolveShellForTarget({}, target);
  const spill = {
    budget: options.maxOutputChars ?? COMMAND_OUTPUT_DEFAULT_CHARS,
    readToolName: options.fileReadToolName ?? "file_read",
    readLimitBytes: FILE_READ_MAX_BYTES,
    ...(options.salienceCompression === true ? { salienceCompression: true } : {})
  };

  const tools: ToolDefinition[] = [
    defineTool({
      name: "shell", mutating: true, isConcurrencySafe: shellCallsRunAlone,
      // evidence.stdoutPreview is the head of `stdout`, already in the result; the saved-file paths are in its notice.
      projectResultForModel: withoutEvidenceFields(["stdoutPreview", "stdoutFile", "stderrFile"]),
      description:
        `Run a full ${shellName} command line in the sandbox — supports pipes |, globs *, redirection >, and chaining &&. ` +
        "Use this (not terminal_exec) when you need shell features. Returns exit code, stdout, and stderr.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: `The ${shellName} command line to run (evaluated by \`${shellName} ${bashCommandFlag}\`).` },
          cwd: { type: "string", description: "Working directory (default the sandbox root)." },
          timeoutMs: { type: "number", description: `Milliseconds before the command is stopped (${timeoutMs > 0 ? `default ${timeoutMs}` : "no limit by default"}). A typecheck, test suite or build in a large repository can take several minutes: give it 600000.` },
          stdin: { type: "string" }, ...(options.backgroundJobs === true ? { ...SHELL_BACKGROUND_PROPERTIES, ...(options.backgroundInput === true ? SHELL_TERMINAL_PROPERTY : {}) } : {}),
        },
        required: ["command"],
        additionalProperties: false,
      },
      annotations: withBuiltInToolIdentity("shell", {
        title: "Shell",
        destructive: true,
        openWorld: true,
        risk: "high",
        // P-14: a shell line is the archetypal privileged op — declare its capabilities so the syscall table
        // AUTHORIZES + RECORDS every exec/network/fs-write into the tamper-evident ledger (a permission-less
        // privileged tool would otherwise be an unrecorded allow — the audit hole the ledger exists to close).
        permissions: [
          { id: "shell.exec", label: "Run a shell command", surface: "terminal", grants: ["execute"], scope: "sandbox", reason: "Execute an arbitrary command line.", risk: "high", duration: "per-call" },
          { id: "shell.network", label: "Reach the network", surface: "network", grants: ["network"], scope: "network", reason: "A command line may make network requests.", risk: "high", duration: "per-call" },
          { id: "shell.fswrite", label: "Write files", surface: "filesystem", grants: ["write"], scope: "sandbox", reason: "A command line may create or modify files.", risk: "high", duration: "per-call" }
        ],
        approval: options.shellApproval ?? { mode: "on-risk", reason: "A shell line can mutate files, reach the network, or read secrets." },
      }),
      async execute(input, context): Promise<JsonValue> {
        const command = reqString(input, "command");
        const target = shellResolutionTarget(context.sandbox);
        const selectedShell = resolveConfiguredShell(target);
        const shellExecutable = shellExecutableForSandbox(selectedShell, target);
        if (options.backgroundJobs === true && optBool(input, "background") === true) return startBackgroundShell(context, { command, cwd: optString(input, "cwd") ?? baseCwd, shellCommand: shellExecutable, bashCommandFlag, ...(optString(input, "stdin") !== undefined ? { stdin: optString(input, "stdin") as string } : {}), tty: declaredField(input, "tty"), mayTakeInput: options.backgroundInput === true, wallClockMs: declaredField(input, "wallClockMs"), ...(options.maxBackgroundJobs !== undefined ? { maxRunning: options.maxBackgroundJobs } : {}) });
        const stdin = optString(input, "stdin"), isWindows = process.platform === "win32" && target === "local"; if (isWindows && asksForCredential(command)) return { exitCode: 1, timedOut: false, stdout: "", stderr: CREDENTIAL_NOT_ASKED };
        let effectiveTimeoutMs = optNumber(input, "timeoutMs") ?? timeoutMs;
        if (context.deadlineAtMs !== undefined) {
          const reserve = context.commandTimeoutReserveMs === undefined ? 120_000 : context.commandTimeoutReserveMs;
          if (!Number.isFinite(context.deadlineAtMs) || !Number.isFinite(reserve) || reserve < 0) throw new RangeError("Invalid command deadline or reserve.");
          const remaining = Math.floor(context.deadlineAtMs - Date.now() - reserve);
          if (remaining <= 0 && !context.signal?.aborted) return { exitCode: 1, timedOut: true, stdout: "", stderr: "Command not started: deadline reserve exhausted." };
          effectiveTimeoutMs = Math.min(effectiveTimeoutMs > 0 ? effectiveTimeoutMs : Infinity, Math.max(1, remaining));
        }
        const startedAtMs = Date.now(); const ran = await runForegroundShell(context, command, {
          command: shellExecutable,
          args: [...shellLineArgs(shellExecutable, command, options.loginShell !== false)],
          cwd: optString(input, "cwd") ?? baseCwd,
          timeoutMs: effectiveTimeoutMs, maxOutputBytes: COMMAND_OUTPUT_SANDBOX_KEEP_BYTES,
          ...(stdin !== undefined ? { stdin } : {}), ...(isWindows ? { env: withoutQuestions(context.sandbox) } : {}),
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
        }); if ("moved" in ran) return ran.moved; const { result: r, hasLeft } = ran;
        // Environment honesty: a network-isolated sandbox returns only a resolver error, which reads
        // as transient — say out loud that this shell has no network and where the web routes live.
        const networkIsolation = detectShellNetworkIsolation(r);
        // A refused write to /tmp is easy to miss when a later step of the line exits 0: say so, and where scratch goes.
        const scratchWriteRefused = detectScratchWriteRefusal(r, command), temporaryFiles = noteTemporaryFiles(context.sandbox, { command, startedAtMs });
        // A document that the command wrote and that will not open: the model learns it here, before it says it is done.
        const brokenDocument = r.timedOut || r.cancelled === true ? undefined : await checkWrittenDocuments(context.sandbox, { command, output: r.stdout, cwd: optString(input, "cwd") ?? baseCwd, startedAtMs });
        // Nothing the command printed is lost: an over-budget stream is saved whole and shown as head + tail.
        const saving = { tool: "shell", ...spill, redactSecrets: context.redactToolResultSecrets === true };
        const stdout = await spillCommandOutput(context.sandbox, r.stdout, {
          ...saving,
          stream: "stdout",
          ...(r.stdoutTotalBytes !== undefined ? { writtenBytes: r.stdoutTotalBytes } : {})
        });
        const stderr = await spillCommandOutput(context.sandbox, r.stderr, {
          ...saving,
          budget: options.maxOutputChars ?? COMMAND_STDERR_DEFAULT_CHARS,
          stream: "stderr",
          ...(r.stderrTotalBytes !== undefined ? { writtenBytes: r.stderrTotalBytes } : {})
        });
        const unanswered = isWindows ? unansweredQuestion(command, r) : undefined; return {
          exitCode: r.exitCode,
          timedOut: r.timedOut,
          ...(r.signal !== undefined ? { signal: r.signal } : {}),
          ...(r.cancelled === true ? { cancelled: true } : {}),
          ...(r.timedOut ? { timeoutHint: `Command timed out after ${effectiveTimeoutMs}ms.${options.backgroundJobs === true ? " A server or a watcher never ends by itself: start it with background: true." : ""}${unanswered !== undefined ? ` ${unanswered}` : effectiveTimeoutMs < 300_000 ? " For slow builds/downloads/runs, re-run with a larger timeoutMs (e.g. 300000)." : ""}` } : {}),
          stdout: stdout.text,
          stderr: unanswered === undefined || r.timedOut ? stderr.text : `${stderr.text}${stderr.text === "" || stderr.text.endsWith("\n") ? "" : "\n"}${unanswered}\n`,
          ...(networkIsolation !== undefined ? { networkIsolation } : {}),
          ...(scratchWriteRefused !== undefined ? { scratchWriteRefused } : {}), ...(temporaryFiles !== undefined ? { temporaryFiles } : {}),
          ...(brokenDocument !== undefined ? { brokenDocument } : {}), ...(options.backgroundJobs === true && (hasLeft || putsBehind(command)) ? { doesNotStay: DOES_NOT_STAY } : {}),
          evidence: {
            commandLine: [shellExecutable, ...shellLineArgs(shellExecutable, command, options.loginShell !== false)],
            stdoutPreview: truncate(r.stdout, 2_000),
            ...(stdout.savedTo !== undefined ? { stdoutFile: stdout.savedTo } : {}),
            ...(stderr.savedTo !== undefined ? { stderrFile: stderr.savedTo } : {}),
          },
        };
      },
    }),

    defineTool({
      name: "grep",
      description:
        "Search file CONTENTS across a path (recursive). Regex by default; pass literal:true for a plain string. " +
        "Uses ripgrep when available (which respects .gitignore), else grep.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "The regex to search for (a literal string when literal:true)." },
          path: { type: "string", description: "File or directory to search (default the working directory)." },
          glob: { type: "string", description: "Only search files matching this glob, e.g. '*.ts' or 'src/**/*.rs'." },
          ignoreCase: { type: "boolean" },
          literal: { type: "boolean", description: "Treat pattern as a literal string, not a regex." },
          context: { type: "number", description: "Lines of context on each side of a match (max 20)." },
          mode: { type: "string", enum: ["content", "files", "count"], description: "content (default) | files (paths only) | count (matches per file)." },
          includeIgnored: { type: "boolean", description: "Also search files git ignores." },
          includeHidden: { type: "boolean", description: "Also search dotfiles and dot-directories." },
          maxMatches: { type: "number", description: "Cap on returned lines (default 500)." },
          maxColumns: { type: "number", description: "Elide lines longer than this (default 400) so a minified file cannot flood the result." },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
      annotations: withBuiltInToolIdentity("grep", { title: "Grep", readOnly: true, risk: "low", approval: { mode: "never", reason: "Content search is read-only within the sandbox." } }),
      async execute(input, context): Promise<JsonValue> {
        const searchPath = optPath(input, "path") ?? baseCwd;
        const protection = await confineSearchPath(context, searchPath, baseCwd);
        const skipped = protection === undefined ? undefined : new ProtectedPathsSkipped(protection, baseCwd);
        const wsl = inspectWslSearch({ ...(context.sandbox.root === undefined ? {} : { workspaceRoot: context.sandbox.root }), searchPath: searchPathFromRoot(baseCwd, searchPath) });
        const workspaceWarning = takeWslWorkspaceNotice(context.sandbox, wsl);
        const notice = workspaceWarning === undefined ? {} : { warning: workspaceWarning };
        const requestedOutsideWorkspaceMount = wsl.searchMount !== undefined && wsl.searchMount !== wsl.workspaceMount;
        if (requestedOutsideWorkspaceMount) {
          return jsonRecord({
            exitCode: 0,
            engine: "wsl",
            matches: "",
            matchCount: 0,
            truncated: false,
            skipped: true,
            stopReason: "wsl_windows_mount",
            ...notice,
            hint: wslMountSkipHint(),
            evidence: { pattern: reqString(input, "pattern"), path: searchPath, engine: "wsl" },
          });
        }
        const request: GrepToolRequest = {
          pattern: reqString(input, "pattern"),
          path: searchPath,
          ...(optBool(input, "ignoreCase") !== undefined ? { ignoreCase: optBool(input, "ignoreCase") as boolean } : {}),
          ...(optBool(input, "literal") !== undefined ? { literal: optBool(input, "literal") as boolean } : {}),
          ...(optString(input, "glob") !== undefined ? { glob: optString(input, "glob") as string } : {}),
          ...(optNumber(input, "context") !== undefined ? { context: optNumber(input, "context") as number } : {}),
          ...(optString(input, "mode") !== undefined ? { mode: optString(input, "mode") as GrepOutputMode } : {}),
          ...(optBool(input, "includeIgnored") !== undefined ? { includeIgnored: optBool(input, "includeIgnored") as boolean } : {}),
          ...(optBool(input, "includeHidden") !== undefined ? { includeHidden: optBool(input, "includeHidden") as boolean } : {}),
          ...(optNumber(input, "maxColumns") !== undefined ? { maxColumns: optNumber(input, "maxColumns") as number } : {}),
        };
        // The walk also leaves out the Windows mounts below the search path.
        const left = searchWithoutWslMounts(protection, wsl, searchPathFromRoot(baseCwd, searchPath), context.sandbox.root);
        const leftOut = leftOutOf(protection), plan = buildGrepArgs(request, left === undefined ? undefined : { ripgrepGlobs: [...protectedRipgrepGlobs(left, baseCwd), ...(leftOut?.ripgrepGlobs ?? [])], grepOptions: [...protectedGrepOptions(left), ...(leftOut?.grepOptions ?? [])] });
        const cap = String(Math.max(1, optNumber(input, "maxMatches") ?? 500));
        // $1 is the line cap; everything after it is the searcher's own argv, passed positionally so
        // no pattern, glob or path is ever interpolated into a shell string. Preserve real searcher
        // errors (rc >= 2) instead of masking them with `head`'s exit 0; treat no-match (1) and
        // head's early-close SIGPIPE (141) as clean 0.
        // `cappedSearch` and `ripgrepProblem` are shared with find_files, so both give up on ripgrep in the same cases.
        const named = searchPathArgument(protection, searchPath);
        const asked = named.without(plan.ripgrep);
        let result = noRipgrepIn(context.sandbox, bashCommandFlag) ?? await context.sandbox.run({
          command: "bash",
          args: withSearchText([bashCommandFlag, named.read + cappedSearch("rg"), "grep", cap, ...asked]),
          cwd: baseCwd, ...named.input,
          timeoutMs,
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
        });
        let engine = "ripgrep";
        const problem = ripgrepProblem(result, context.sandbox, bashCommandFlag);
        if (problem !== undefined) {
          engine = "grep";
          const start = findStart(searchPath);
          const root = searchPathArgument(protection, start);
          const walk = left === undefined ? [] : unprotectedFindTests(left, start);
          result = await context.sandbox.run({
            command: "bash",
            // The words of the ripgrep search come first and are passed over: grep cannot follow every one of them, and what the sandbox
            // refuses there has to be refused here too, whether or not the ripgrep search ran before.
            args: withSearchText(left === undefined
              ? [bashCommandFlag, `shift "$1"; ${cappedSearch("grep")}`, "grep", String(asked.length + 1), ...asked, cap, ...plan.posix]
              : [bashCommandFlag, `shift "$1"; ${root.read}${PROTECTED_POSIX_GREP}`, "grep", String(asked.length + 1), ...asked, cap, String(walk.length), String(plan.posix.length), ...walk, ...plan.posix, ...root.without([start])], asked.length + 4),
            cwd: baseCwd, ...root.input,
            timeoutMs,
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
          });
        }
        const printed = result.stdout.split("\n").filter((line) => line.length > 0).length;
        // Checked again here by resolved path, whatever the engine printed.
        const matches = left === undefined ? result.stdout : await allowedGrepOutput(result.stdout, request.mode ?? "content", searchPath, async (file) => leftOut?.hides(fromSearched(baseCwd, searchPath, file)) !== true && (skipped === undefined || await skipped.allows(file)), result.truncated === true);
        const notSearched = leftOut?.says({ hidden: engine === "grep" || request.includeHidden === true, ...(request.glob === undefined ? {} : { glob: request.glob }) }), matchCount = matches.split("\n").filter((line) => line.length > 0).length;
        const exitCode = engine === "grep" && left !== undefined ? posixGrepExitCode(result.exitCode, printed >= Number(cap)) : result.exitCode;
        // A searcher that failed (a bad pattern, a file it could not read) and shows nothing may have missed a match:
        // say so, so the result never reads as a clean "nothing found". Matches printed before a failure still count.
        const failed = exitCode !== 0 && matchCount === 0;
        return jsonRecord({
          exitCode,
          ...(failed ? { error: `The search failed or was incomplete (${engine} exit ${exitCode}), so finding nothing does not mean there is no match: ${truncate(result.stderr.trim() || "no error output", 500)}` } : {}),
          engine,
          matches: truncate(withoutKeysCutBySearch(matches), maxOut),
          matchCount,
          truncated: printed >= Number(cap), ...skipped?.field(), ...(notSearched === undefined ? {} : { notSearched }),
          ...notice,
          ...(wsl.skippedMounts.length > 0 ? { skippedMounts: wsl.skippedMounts, hint: wslMountSkipHint() } : {}),
          ...(engine === "grep" && plan.posixDropped.length > 0
            ? { degraded: `${problem}; this search did not apply: ${plan.posixDropped.join("; ")}` }
            : {}),
          ...(result.stderr.length > 0 ? { stderr: truncate(result.stderr, 2_000) } : {}),
          evidence: { pattern: request.pattern, path: request.path, engine, ...(request.glob !== undefined ? { glob: request.glob } : {}) },
        });
      },
    }),

    defineTool({
      name: "find_files",
      description:
        "Find files by glob under a directory (recursive). Real glob semantics: '*.ts' matches any .ts at any " +
        "depth, 'src/**/*.ts' is anchored at the search root, '**' crosses directories and '{a,b}' alternates. " +
        "Files git ignores are excluded unless includeIgnored is set.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "A glob, e.g. '*.py', '**/*.test.ts', or 'src/**/config.*'." },
          path: { type: "string", description: "Directory to search under (default the working directory)." },
          maxResults: { type: "number", description: "Cap on returned paths (default 500)." },
          includeIgnored: { type: "boolean", description: "Also return files git ignores (node_modules, build output, …)." },
          includeHidden: { type: "boolean", description: "Also return dotfiles and files inside dot-directories." },
        },
        required: ["name"],
        additionalProperties: false,
      },
      annotations: withBuiltInToolIdentity("find_files", {
        title: "Find files",
        readOnly: true,
        idempotent: true,
        repeatPolicy: "reuse-until-mutation",
        risk: "low",
        approval: { mode: "never", reason: "File search is read-only within the sandbox." }
      }),
      async execute(input, context): Promise<JsonValue> {
        const name = reqString(input, "name");
        const path = optPath(input, "path") ?? baseCwd;
        const protection = await confineSearchPath(context, path, baseCwd);
        const skipped = protection === undefined ? undefined : new ProtectedPathsSkipped(protection, baseCwd);
        const wsl = inspectWslSearch({ ...(context.sandbox.root === undefined ? {} : { workspaceRoot: context.sandbox.root }), searchPath: searchPathFromRoot(baseCwd, path) });
        const workspaceWarning = takeWslWorkspaceNotice(context.sandbox, wsl);
        const notice = workspaceWarning === undefined ? {} : { warning: workspaceWarning };
        const requestedOutsideWorkspaceMount = wsl.searchMount !== undefined && wsl.searchMount !== wsl.workspaceMount;
        if (requestedOutsideWorkspaceMount) {
          return jsonRecord({
            count: 0,
            paths: [],
            engine: "wsl",
            truncated: false,
            skipped: true,
            stopReason: "wsl_windows_mount",
            ...notice,
            hint: wslMountSkipHint(),
            evidence: { name, path, engine: "wsl" },
          });
        }
        const cap = Math.max(1, optNumber(input, "maxResults") ?? 500);
        const search = {
          ...(optBool(input, "includeIgnored") === true ? { includeIgnored: true } : {}),
          ...(optBool(input, "includeHidden") === true ? { includeHidden: true } : {}),
        };
        // Shared with grep: how the search is run, and when `find` takes over (`cappedSearch`, `ripgrepProblem`).
        // A search that failed for another reason keeps its own words in `stderr`.
        const rgArgs = ripgrepFileListArgs(name, path, search);
        const rgSepIndex = rgArgs.indexOf("--");
        const left = searchWithoutWslMounts(protection, wsl, searchPathFromRoot(baseCwd, path), context.sandbox.root);
        // Exclude `.git` inside rg itself using `[.]git` (no literal `.git` token to trip anti-leak) so
        // `includeHidden` never traverses or starves `head` on Git internals. Protected paths and WSL drive mounts
        // are left out with the same globs.
        const safeRgArgs = rgSepIndex >= 0
          ? [...rgArgs.slice(0, rgSepIndex), "--glob", "![.]git", "--glob", "![.]git/**", ...(left === undefined ? [] : protectedRipgrepGlobs(left, baseCwd)).flatMap((glob) => ["--glob", glob]), ...rgArgs.slice(rgSepIndex)]
          : rgArgs;
        const named = searchPathArgument(protection, path);
        const asked = named.without(safeRgArgs);
        let result = noRipgrepIn(context.sandbox, bashCommandFlag) ?? await context.sandbox.run({
          command: "bash",
          args: withSearchText([bashCommandFlag, named.read + cappedSearch("rg"), "find", String(cap), ...asked]),
          cwd: baseCwd, ...named.input,
          timeoutMs: findFilesTimeoutMs,
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
        });
        let engine = "ripgrep";
        let paths = result.stdout.split("\n").filter((line) => line.length > 0);
        if (ripgrepProblem(result, context.sandbox, bashCommandFlag) !== undefined) {
          // No ripgrep that runs: `find` LISTS and we do the globbing, because `find -name` matches
          // the basename only — the exact reason `**/*.ts` used to return zero against a tree of .ts.
          // Prune hidden entries (unless includeHidden) and large ignored directories (unless includeIgnored),
          // so `head` is not starved by `.git` / `node_modules` / `.venv` / `.cache` / build trees.
          engine = "find";
          const findTarget = findStart(path);
          const root = searchPathArgument(protection, findTarget);
          // Unconditionally prune `.git` metadata in every search mode (using `[.]git` so no literal `.git`
          // token trips sandbox anti-leak rules) so find_files never traverses or leaks Git internals.
          const findScript =
            search.includeIgnored === true && search.includeHidden === true
              ? 'cap="$1"; root="${@: -1}"; set -- "${@:2:$#-2}"; find "$root" \\( -name "[.]git" "$@" \\) -prune -o -type f -print 2>/dev/null | head -n "$cap"'
              : search.includeIgnored === true
              ? 'cap="$1"; root="${@: -1}"; set -- "${@:2:$#-2}"; find "$root" \\( -name "[.]git" "$@" -o ! -path "$root" -name ".*" \\) -prune -o -type f -print 2>/dev/null | head -n "$cap"'
              : search.includeHidden === true
              ? 'cap="$1"; root="${@: -1}"; set -- "${@:2:$#-2}"; find "$root" \\( -name "[.]git" "$@" -o -name node_modules -o -name .venv -o -name __pycache__ -o -name target -o -name dist -o -name build \\) -prune -o -type f -print 2>/dev/null | head -n "$cap"'
              : 'cap="$1"; root="${@: -1}"; set -- "${@:2:$#-2}"; find "$root" \\( -name "[.]git" "$@" -o ! -path "$root" -name ".*" -o -name node_modules -o -name __pycache__ -o -name target -o -name dist -o -name build \\) -prune -o -type f -print 2>/dev/null | head -n "$cap"';
          result = await context.sandbox.run({
            command: "bash",
            // The words of the ripgrep search come first and are passed over: `find` lists without the name that is asked for, and a
            // name the sandbox refuses has to be refused here too, whether or not the ripgrep search ran before.
            args: withSearchText([bashCommandFlag, `shift "$1"; ${root.read}${findScript}`, "find", String(asked.length + 1), ...asked, String(cap * 40), ...(left === undefined ? [] : protectedFindTests(left, findTarget)), ...root.without([findTarget])]),
            cwd: baseCwd, ...root.input,
            timeoutMs: findFilesTimeoutMs,
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
          });
          const listed = filterPathsByGlob(
            result.stdout.split("\n").filter((line) => line.length > 0 && !/(?:^|\/)\.git(?:\/|$)/.test(line)),
            name,
            findTarget,
            search
          );
          paths = skipped === undefined ? listed.slice(0, cap) : await firstAllowed(listed, cap, (file) => skipped.allows(file));
        } else {
          const normalizedSearch = path.replace(/\\/gu, "/").replace(/\/{2,}/gu, "/").replace(/\/+$/u, "");
          const prefix = normalizedSearch === "." || normalizedSearch === "" ? "." : normalizedSearch.replace(/^\.\//u, "");
          paths = paths.filter((line) => {
            if (/(?:^|\/)\.git(?:\/|$)/.test(line)) return false;
            if (search.includeHidden !== true) {
              const normalized = line.replace(/\\/gu, "/").replace(/\/{2,}/gu, "/").replace(/^\.\//u, "");
              const relative = normalized.startsWith(`${prefix}/`) ? normalized.slice(prefix.length + 1) : normalized;
              if (relative.split("/").some((segment) => segment.length > 1 && segment.startsWith("."))) return false;
            }
            return true;
          });
          if (skipped !== undefined) paths = await firstAllowed(paths, cap, (file) => skipped.allows(file));
        }
        return jsonRecord({
          count: paths.length,
          paths: paths as JsonValue,
          engine,
          truncated: paths.length >= cap, ...skipped?.field(),
          ...notice,
          ...(wsl.skippedMounts.length > 0 ? { skippedMounts: wsl.skippedMounts, hint: wslMountSkipHint() } : {}),
          ...(result.timedOut
            ? {
                timedOut: true,
                stopReason: "time_limit",
                hint:
                  `File discovery exceeded its ${findFilesTimeoutMs}ms interactive deadline. ` +
                  "Use a narrower path or a more specific glob instead of repeating the same broad search.",
              }
            : paths.length === 0
            ? {
                hint:
                  `No file under '${path}' matched the glob '${name}'. Globs match the path, not just the ` +
                  `basename: use '*.ts' or '**/*.ts' for any depth. ` +
                  (search.includeIgnored === true ? "" : "Files git ignores were excluded — pass includeIgnored:true to include them."),
              }
            : {}),
          ...(result.stderr.length > 0 ? { stderr: truncate(result.stderr, 2_000) } : {}),
          evidence: { name, path, engine },
        });
      },
    }),

    defineTool({
      name: "edit_file", mutating: true, projectResultForModel: withoutEvidenceFields(["previousSha256"]), // for /undo
      description:
        "Replace selected text in a UTF-8 file, preserving the BOM and untouched line endings. " +
        "Pass one oldString/newString, or an `edits` array to apply several hunks in ONE call — the batch is " +
        "all-or-nothing. CRLF and CR files accept LF patterns. Byte reads are preferred; " +
        "text-only reads reject binary or suspect decoded text. Each oldString must match once unless replaceAll is set.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          ...(options.multiFilePatch === true ? { operations: { type: "array", minItems: 1, maxItems: 32, description: "Use alone: sequential create/update overlay. All contents are preflighted before writes, and an apply failure rolls back every file already written. newString is create content; update requires oldString.", items: { type: "object", properties: { operation: { type: "string", enum: ["create", "update"] }, path: { type: "string" }, oldString: { type: "string" }, newString: { type: "string" } }, required: ["operation", "path", "newString"], additionalProperties: false } } } : {}),
          oldString: { type: "string", description: "The exact text to replace (include enough context to be unique)." },
          newString: { type: "string", description: "The replacement text." },
          replaceAll: { type: "boolean", description: "Replace every occurrence (default false: require a unique match)." },
          edits: {
            type: "array",
            description: "Several hunks applied together against the ORIGINAL file. Use instead of oldString/newString.",
            items: {
              type: "object",
              properties: {
                oldString: { type: "string" },
                newString: { type: "string" },
                replaceAll: { type: "boolean" },
              },
              required: ["oldString", "newString"],
              additionalProperties: false,
            },
          },
        },
        required: options.multiFilePatch === true ? [] : ["path"],
        additionalProperties: false,
      },
      annotations: withBuiltInToolIdentity("edit_file", {
        title: "Edit file",
        destructive: true,
        idempotent: true,
        risk: "high",
        // P-14: an fs-write op — declare it so the syscall table records the write to the tamper-evident ledger.
        permissions: [
          { id: "edit_file.fswrite", label: "Write a file", surface: "filesystem", grants: ["write"], scope: "sandbox", reason: "Modify a file's contents.", risk: "high", duration: "per-call" }
        ],
        approval: options.editApproval ?? { mode: "on-risk", reason: "Editing files changes workspace state." },
      }),
      async execute(input, context): Promise<JsonValue> {
        if (declaredField(input, "operations") !== undefined) return options.multiFilePatch === true ? applyMultiFilePatch(input, context) : { ok: false, error: "Multi-file patch is not enabled" };
        const path = reqString(input, "path");
        let edits: FileEditRequest[];
        try {
          edits = readEditBatch(input);
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        // The whole read-match-write runs under the file's lock. Without it two parallel edits both
        // report success and one is silently discarded — a lost update presented as a win.
        return withSandboxFileLock(context.sandbox, path, async (): Promise<JsonValue> => {
          let content: string;
          try {
            content = await readFileEditText(context.sandbox, path, FILE_READ_MAX_BYTES);
          } catch (err) {
            return { ok: false, error: `could not read ${path}: ${err instanceof Error ? err.message : String(err)}` };
          }
          const outcome = applyFileEdits(content, edits);
          const { syntaxWarningField } = await import("./edit-syntax-check.js");
          if (!outcome.ok) return { ok: false, path, error: `${outcome.error} (${path})`, ...(outcome.missingEdits === undefined ? {} : await editMissFields(editMisses, context, path, content, outcome.missingEdits, spill.readToolName)) };
          if (options.editFormatter !== undefined) {
            context.signal?.throwIfAborted();
          }
          await context.sandbox.writeFile(path, outcome.updated); await rememberFileContent(context.sandbox, path, outcome.updated, content);
          let verification: JsonObject = { status: "unavailable", reason: "bounded_read_unavailable" };
          if (typeof context.sandbox.readFileBytes === "function") {
            const byteLength = Buffer.byteLength(outcome.updated, "utf8");
            // Reserve a sentinel byte within the ceiling; do not encode an over-limit result again.
            if (byteLength >= FILE_READ_MAX_BYTES) {
              verification = { status: "unavailable", reason: "byte_limit" };
            } else {
              try {
                const persisted = await context.sandbox.readFileBytes(path, byteLength + 1);
                if (persisted.byteLength !== byteLength || !Buffer.from(outcome.updated, "utf8").equals(persisted)) {
                  // A noncooperating writer may have changed the file. Never repair or claim the intended diff.
                  return { ok: false, path, verification: { status: "mismatch", ...(options.editFormatter === undefined ? {} : { scope: "initial-write" }) },
                    error: "Persisted bytes differ from the intended edit; no repair was attempted." };
                }
                // An observation under this lock, not a durability or future-stability guarantee.
                verification = { status: "verified" };
              } catch {
                verification = { status: "unavailable", reason: "readback_failed" };
              }
            }
          }
          let editDiagnostics: JsonObject | undefined;
          if (options.editDiagnostics) {
            const beforeSha256 = createHash("sha256").update(content, "utf8").digest("hex");
            const afterSha256 = createHash("sha256").update(outcome.updated, "utf8").digest("hex");
            const snapshot = Object.freeze({ path, before: content, after: outcome.updated, beforeSha256, afterSha256 });
            const binding = { path, beforeSha256, afterSha256, scope: "snapshot-only", hint: "Historical edit snapshots; re-read and compare afterSha256 before repair." };
            let timer: ReturnType<typeof setTimeout> | undefined;
            const controller = new AbortController();
            const abort = () => controller.abort();
            context.signal?.addEventListener("abort", abort, { once: true });
            try {
              context.signal?.throwIfAborted();
              const rows = await Promise.race([
                new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("diagnostic deadline")); }, 1000); }),
                new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("diagnostics aborted")), { once: true })),
                Promise.resolve().then(() => options.editDiagnostics!(snapshot, controller.signal)),
              ]);
              const maxLine = outcome.updated.split(/\r\n|\r|\n/u).length;
              const items = rows.slice(0, 20).map(({ line, message, origin }) => {
                if (!Number.isSafeInteger(line) || line < 1 || line > maxLine || typeof message !== "string" || !["existing", "introduced", "unknown"].includes(origin)) throw new Error("invalid diagnostics");
                return { line, message: message.slice(0, 500), origin };
              });
              editDiagnostics = { ...binding, status: "available", items, omitted: Math.max(0, rows.length - items.length) };
            } catch {
              editDiagnostics = { ...binding, status: "unavailable", error: "Snapshot diagnostics unavailable; edit was written." };
            } finally { clearTimeout(timer); context.signal?.removeEventListener("abort", abort); controller.abort(); }
          }
          let finalContent = outcome.updated, formatting: JsonObject | undefined, formatStatus = "";
          if (options.editFormatter !== undefined) {
            verification = { ...verification, scope: "initial-write" };
            const formatter = options.editFormatter;
            try {
              context.signal?.throwIfAborted();
              const command: SandboxRunCommand = { command: formatter.command, args: formatter.args(path), cwd: baseCwd,
                timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, DEFAULT_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS,
                maxOutputBytes: 2000, ...(context.signal !== undefined ? { signal: context.signal } : {}) };
              if (await formatter.authorize(command, context) !== true) formatting = { status: formatStatus = "denied" };
              else {
                context.signal?.throwIfAborted();
                const result = await context.sandbox.run(command);
                formatting = { status: formatStatus = result.cancelled || context.signal?.aborted ? "cancelled" : result.exitCode === 0 && !result.timedOut ? "succeeded" : "failed" };
                if (formatStatus !== "succeeded") formatting.error = truncate(result.stderr || "Formatter did not complete.", 2000);
              }
            } catch (error) {
              formatting = { status: formatStatus = context.signal?.aborted ? "cancelled" : "failed", error: truncate(error instanceof Error ? error.message : String(error), 2000) };
            }
            try { finalContent = await readFileEditText(context.sandbox, path, FILE_READ_MAX_BYTES); }
            catch (error) { return { ok: false, path, editApplied: true, formatting, error: `final bytes unavailable: ${truncate(error instanceof Error ? error.message : String(error), 2000)}` }; }
          }
          // UI-G5: carry a real unified diff so the TUI renders a clean diff card (not a JSON blob).
          if (finalContent !== outcome.updated) await rememberFileContent(context.sandbox, path, finalContent, outcome.updated); const diff = unifiedDiff(path, content, finalContent, { editRanges: finalContent === outcome.updated ? outcome.editRanges ?? [] : [] });
          const replacements = outcome.applied.reduce((total, edit) => total + edit.replacements, 0);
          const loose = outcome.applied.filter((edit) => edit.strictness !== "exact");
          return {
            ok: formatting === undefined || formatStatus === "succeeded",
            ...(formatting !== undefined ? { editApplied: true, formatting } : {}),
            path,
            verification,
            replacements,
            edits: outcome.applied.length,
            ...(editDiagnostics ? { editDiagnostics } : syntaxWarningField(path, content, finalContent)), // the host's own checker, else a quick look for damage this edit did
            ...(loose.length > 0 ? { matchedLoosely: loose.map((edit) => `edit ${edit.index + 1} matched ignoring ${edit.strictness}`) as JsonValue } : {}),
            // A no-op edit beside real ones is dropped instead of failing the batch; tell the model which.
            ...(outcome.skipped !== undefined ? { skippedEdits: outcome.skipped.map((index) => `edit ${index + 1} skipped: oldString and newString are identical`) } : {}),
            evidence: { path, replacements, ...(diff.length > 0 ? { diff } : {}), previousSha256: sha256Hex(content) },
          };
        }, context.signal);
      },
    }),
  ];

  if (options.allowNetwork !== false) {
    tools.push(createFetchUrlTool({ ...options, maxOutputChars: maxOut, timeoutMs, cwd: baseCwd, bashCommandFlag }));
  }
  if (options.backgroundJobs === true) tools.push(...createShellJobTools({ maxOutputChars: maxOut, mayTakeInput: options.backgroundInput === true, ...(options.shellApproval !== undefined ? { inputApproval: options.shellApproval } : {}) }));
  return guardBaselineBashTools(tools, options);
}

/** Register the baseline bash tools into a registry (creating one if absent). */
export function registerBaselineBashTools(registry = new ToolRegistry(), options: BaselineBashToolOptions = {}): ToolRegistry {
  for (const tool of createBaselineBashTools(options)) registry.register(tool);
  return registry;
}

/**
 * The full ready-to-hand FLOOR for any agent: the governed core personal tools (file_read/write/list/delete +
 * terminal_exec) PLUS the baseline bash tools (shell/grep/find_files/edit_file/fetch_url). One call gives an agent
 * a genuinely capable starting kit — the "every agent should have basic bash tools" baseline. Same-name tools from
 * the bash set win (none currently collide; this just makes the precedence explicit and future-proof).
 */
export function createCoreAgentToolkit(
  options: CorePersonalToolOptions & BaselineBashToolOptions = {},
): ToolDefinition[] {
  options = ownOptions(options, "createCoreAgentToolkit options");
  const personal = createCorePersonalTools(options); // P-POLL: own options only, failing closed
  const bash = createBaselineBashTools(options);
  const bashNames = new Set(bash.map((t) => t.name));
  return [...personal.filter((t) => !bashNames.has(t.name)), ...bash];
}

// The own-options copy (P-POLL). At the end so that no line above it moves (the docs cite this file by line number).
import { ownOptions } from "./own-options.js";

// The read that never takes a field from Object.prototype (PPOLL-RUNTIME). At the end so that no line above it moves (the docs cite this file by line number).
import { declaredField } from "./declared-field.js";
async function applyMultiFilePatch(input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
  const { syntaxWarningsField } = await import("./edit-syntax-check.js");
  const raw = declaredField(input, "operations");
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 32 || Object.keys(input).some((key) => key !== "operations")) return { ok: false, error: "Use only 1..32 operations" };
  const keyed = await Promise.all(raw.map(async (value) => { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected operation object"); const op = value as JsonObject, path = reqString(op, "path"); return { op, path, key: await fileMutationKey(context.sandbox, path) }; }));
  const keys = [...new Set(keyed.map(({ key }) => key))].sort();
  const lock = (i: number, run: () => Promise<JsonValue>): Promise<JsonValue> => i === keys.length ? run() : withFileMutationLock(keys[i]!, () => lock(i + 1, run), context.signal);
  return lock(0, async (): Promise<JsonValue> => {
    const overlay = new Map<string, { path: string; content: string }>();
    const snapshots = new Map<string, { path: string; existed: boolean; content?: string }>();
    const committed: string[] = [];
    let phase = "preflight", failedPath = "";
    try {
      for (const { op, path, key } of keyed) {
        context.signal?.throwIfAborted(); failedPath = path;
        const operation = reqString(op, "operation"), text = optString(op, "newString");
        if ((operation !== "create" && operation !== "update") || text === undefined) throw new Error("Expected create/update and newString");
        let content = overlay.get(key)?.content;
        if (operation === "create") {
          if (content !== undefined || declaredField(op, "oldString") !== undefined) throw new Error("Create requires an absent file and no oldString");
          try { await readFileEditText(context.sandbox, path, FILE_READ_MAX_BYTES); throw new Error("Create target exists"); } catch (error) { if (error === null || typeof error !== "object" || !Object.hasOwn(error, "code") || (error as { code: unknown }).code !== "ENOENT") throw error; }
          if (!snapshots.has(key)) snapshots.set(key, { path, existed: false });
          assertFileEditText(text); content = text;
        } else {
          if (content === undefined) {
            content = await readFileEditText(context.sandbox, path, FILE_READ_MAX_BYTES);
            if (!snapshots.has(key)) snapshots.set(key, { path, existed: true, content });
          }
          const plan = applyFileEdits(content, readEditBatch(op));
          if (!plan.ok) throw new Error(plan.error); content = plan.updated;
        }
        if (Buffer.byteLength(content, "utf8") > FILE_READ_MAX_BYTES) throw new Error("File exceeds the edit byte limit");
        overlay.set(key, { path: overlay.get(key)?.path ?? path, content });
      }
      phase = "apply";
      for (const [key, { path, content }] of overlay) { failedPath = path; context.signal?.throwIfAborted(); await context.sandbox.writeFile(path, content); await rememberFileContent(context.sandbox, path, content, snapshots.get(key)?.content); committed.push(key); }
      return { ok: true, committed: committed.map((key) => overlay.get(key)!.path), atomic: true, ...syntaxWarningsField([...overlay].map(([key, { path, content }]) => ({ path, before: snapshots.get(key)?.content ?? "", after: content }))) };
    } catch (error) {
      if (phase !== "apply" || committed.length === 0) {
        return { ok: false, phase, committed: committed.map((key) => overlay.get(key)!.path), failedPath, failedWriteMayHaveChanged: phase === "apply", error: error instanceof Error ? error.message : String(error) };
      }
      const rollbackErrors: string[] = [];
      for (const key of [...committed].reverse()) {
        const snapshot = snapshots.get(key);
        if (snapshot === undefined) continue;
        try {
          if (snapshot.existed) await context.sandbox.writeFile(snapshot.path, snapshot.content!);
          else if (typeof context.sandbox.deleteFile === "function") await context.sandbox.deleteFile(snapshot.path);
          else throw new Error("Sandbox does not support deleting a newly created file");
        } catch (rollbackError) {
          rollbackErrors.push(`${snapshot.path}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
        }
      }
      if (rollbackErrors.length === 0) {
        return { ok: false, phase, committed: [], failedPath, attempted: [...committed].map((key) => overlay.get(key)!.path), rolledBack: true, rollback: "rolled back", atomic: true, failedWriteMayHaveChanged: false, error: `Multi-file patch failed; rolled back: ${error instanceof Error ? error.message : String(error)}` };
      }
      return { ok: false, phase, committed: committed.map((key) => overlay.get(key)!.path), failedPath, attempted: [...committed].map((key) => overlay.get(key)!.path), rolledBack: false, rollback: "failed", atomic: false, failedWriteMayHaveChanged: true, rollbackErrors, error: `Multi-file patch failed and could not be fully rolled back: ${error instanceof Error ? error.message : String(error)}` };
    }
  });
}

// Background shell jobs. At the end so that no line above it moves (the docs cite this file by line number).
import { createShellJobTools, runForegroundShell, startBackgroundShell } from "./shell-background-jobs.js"; import { fromSearched, leftOutOf } from "./left-out-of-searches.js";
// Kept to the bare schema: the chat's lean core surface carries `shell` on every request; `shell_output` describes the jobs.
const SHELL_BACKGROUND_PROPERTIES = {
  background: { type: "boolean" },
  wallClockMs: { type: "integer", description: "Ends the background job after this time (ms). Leave it out for a server or anything that has to keep running." }
} as const;

function readEditArray(raw: readonly unknown[]): FileEditRequest[] {
  const edits: FileEditRequest[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    edits.push(readEditArrayItem(declaredField(raw, index), index));
  }
  return edits;
}

function readEditArrayItem(entry: unknown, index: number): FileEditRequest {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`edits[${index}] must be an object with oldString and newString`);
  }
  const item = entry as JsonObject;
  const oldString = declaredField(item, "oldString");
  const newString = declaredField(item, "newString");
  if (typeof oldString !== "string" || oldString.length === 0) {
    if (oldString === undefined) {
      const missing =
        newString === undefined
          ? `\`edits[${index}].oldString\` and \`edits[${index}].newString\` were not supplied`
          : `\`edits[${index}].oldString\` was not supplied`;
      throw new Error(
        `No edit was made: ${missing}. Retry \`edit_file\` with a non-empty \`oldString\` and string \`newString\` on every \`edits\` item (use \`newString: ""\` only to delete). ` +
          "If you already sent both strings and got this error, stop retrying and report that no edit was made.",
      );
    }
    throw new Error(`edits[${index}].oldString must be a non-empty string`);
  }
  if (typeof newString !== "string") {
    if (newString === undefined) {
      throw new Error(
        `No edit was made: \`edits[${index}].newString\` was not supplied. Retry \`edit_file\` with a string \`edits[${index}].newString\` (use \`newString: ""\` only to delete). ` +
          "If you already sent `newString` and got this error, stop retrying and report that no edit was made.",
      );
    }
    throw new Error(
      `No edit was made: \`edits[${index}].newString\` must be a string (use \`newString: ""\` only to delete).`,
    );
  }
  return {
    oldString,
    newString,
    ...(declaredField(item, "replaceAll") === true ? { replaceAll: true } : {}),
  };
}

function missingEditStringsMessage(missing: string): string {
  return (
    `No edit was made: ${missing}. Retry \`edit_file\` with the same path and a one-item \`edits\` array. ` +
    "Put the exact existing text in `edits[0].oldString`, the replacement in `edits[0].newString`, " +
    'and any `replaceAll` on that item. Use `newString: ""` only to delete. ' +
    "If you already sent `edits` and got this error, stop retrying and report that no edit was made."
  );
}

// Imported last so that no line above it moves (the docs cite this file by line number).
import { rememberFileContent } from "./file-last-seen.js";

// Declared last so the lines above keep their numbers (docs cite them).
/**
 * `shell`'s `isConcurrencySafe`: never. A command line can write files, start processes or read what a sibling call
 * writes, so every `shell` call runs alone, in order, whatever its annotations say.
 */
function shellCallsRunAlone(): boolean {
  return false;
}

/**
 * The `bash` line of a search: `$1` is the line cap, the rest is the searcher's own argv. Keep its text: a sandbox policy
 * reads it (a denylist, or `trustedCommandLines`, which holds the exact line), so another word in it can refuse the search.
 */
function cappedSearch(binary: string): string {
  return `cap="$1"; shift; command -v ${binary} >/dev/null 2>&1 || exit 127; ${binary} "$@" | head -n "$cap"; rc=\${PIPESTATUS[0]}; if [ "$rc" -eq 0 ] || [ "$rc" -eq 1 ] || [ "$rc" -eq 141 ]; then exit 0; fi; exit "$rc"`;
}

/** Exit codes of a `rg` that is there but does not run: it cannot be started, or it crashes, as a damaged file or one built for another processor does. */
const RIPGREP_DOES_NOT_RUN: ReadonlySet<number> = new Set([126, 127, 132, 134, 135, 139]);

/**
 * Why {@link cappedSearch} could not use ripgrep, so that `grep` or `find` must search; undefined when ripgrep ran.
 * 127 means two things: no `rg` on the PATH, which prints nothing, or one whose interpreter or library is missing, which the
 * shell or the loader names after `rg: `. A login profile that calls a missing `rg` prints "command not found" there.
 */
function ripgrepProblem(result: Pick<SandboxCommandResult, "exitCode" | "stderr">, sandbox: object, shellFlag: string): string | undefined {
  if (!RIPGREP_DOES_NOT_RUN.has(result.exitCode)) return undefined;
  const words = /\brg: (?!command not found)(\S[^\n]*)/u.exec(result.stderr)?.[1];
  if (result.exitCode === 127 && words === undefined) {
    // Other words are from something else, such as a container that starts anew: that says nothing about the next search.
    const isSure = result.stderr.trim() === "" || result.stderr.includes("command not found");
    if (isSure && noRipgrepIn(sandbox, shellFlag) === undefined) searchedWithout.set(sandbox, { ...searchedWithout.get(sandbox), [shellFlag]: performance.now() });
    return "ripgrep is not installed";
  }
  return `ripgrep is installed but does not run here (${truncate(words ?? `exit ${result.exitCode}`, 200)})`;
}

/**
 * Where a search found no ripgrep, and when. Without this every search there is two commands, the first only to find that out again, and
 * with many agents at work each command is dear. After ten minutes it is asked again: it can be installed meanwhile. By the flag of the
 * shell: a login shell can have another PATH.
 */
const searchedWithout = new WeakMap<object, Readonly<Record<string, number>>>();
const ASK_AGAIN_MS = 600_000;

/** What {@link cappedSearch} would answer in this sandbox, as far as a search shortly before has shown that there is no ripgrep. */
function noRipgrepIn(sandbox: object, shellFlag: string): SandboxCommandResult | undefined {
  const at = searchedWithout.get(sandbox)?.[shellFlag];
  if (at === undefined || performance.now() - at > ASK_AGAIN_MS) return undefined;
  return { exitCode: 127, stdout: "", stderr: "", timedOut: false };
}

/** Said with the result of a line that put something behind itself: a model that reads a process number says that it runs. */
const DOES_NOT_STAY = "What this line put in the background does not stay: it ends with this command or, at the latest, with this answer. Do not say that it is running. To leave it running, call shell with background: true and the plain command, without nohup and &.";

/** `nohup npm start & echo $!`: a line that wants to leave something behind, and does not wait for it itself. */
function putsBehind(line: string): boolean {
  if (line.includes("<<")) return false; // the text of a here-document is no command: `&copy;`, `a & b`
  const words = line.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/gu, "''");
  if (/(?:^|[\s;&|({])wait(?:$|[\s;)}])/u.test(words)) return false;
  return /(?:^|[\s;&|({])(?:nohup|setsid)\s/u.test(words) || /(?<![&|<>\d])&(?![&>\d])/u.test(words);
}

/**
 * What tells git and ssh on Windows that nobody can answer. There they ask in a window of their own (Git's credential
 * manager, the password window that Git Bash names in `SSH_ASKPASS`), which the closed input of a command does not reach: a
 * `git push` waited there until its time was up. With these they fail at once and say why; a sign-in that is saved, a key
 * without a password and a running agent work as before. The profile of Git Bash names its window only while `SSH_ASKPASS` is not set.
 */
const ASK_NOBODY = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  SSH_ASKPASS: "false",
  SSH_ASKPASS_REQUIRE: "force"
} as const;

/** {@link ASK_NOBODY} without what the sandbox's host has set itself: that is an answer, or somebody who can give one. */
function withoutQuestions(sandbox: object): Record<string, string> {
  const { environmentOf } = sandbox as { environmentOf?: (command: object) => NodeJS.ProcessEnv };
  const given = typeof environmentOf === "function" ? environmentOf.call(sandbox, {}) : {};
  const names = new Set(Object.entries(given).flatMap(([name, value]) => (value === undefined ? [] : [name.toUpperCase()])));
  const hasHelper = names.has("SSH_ASKPASS") || names.has("SSH_ASKPASS_REQUIRE");
  return Object.fromEntries(
    Object.entries(ASK_NOBODY).filter(([name]) => !names.has(name) && !(hasHelper && name.startsWith("SSH_")))
  );
}

const SIGN_IN = "Ask the person to sign in once in their own terminal (for Git: one `git fetch` or `git push` there), then run the command again.";
const CREDENTIAL_NOT_ASKED =
  "Not started: Get-Credential asks for a password in a window, and nobody can answer it here. " +
  "Ask the person to run this command in their own terminal, or use a credential that is already saved.\n";

/** Whether the line starts PowerShell with a `Get-Credential` that opens its window. With `-NonInteractive` it fails by itself. */
function asksForCredential(line: string): boolean {
  const [, flags = "", text = ""] = /(?:^|[\s;&|(/\\"'])(?:powershell|pwsh)(?:\.exe)?["']?((?:\s+-(?!c)\w+(?:\s+(?!-|["']?Get-Credential\b)[\w.]+)?)*)\s+(?:-c(?:ommand)?\s+)?(.*)/isu.exec(line) ?? [];
  if (/-noni/iu.test(flags)) return false;
  // As a command, not as a word of a text: at the beginning, or behind a sign that begins one. A `$variable` it is given is asked for nowhere.
  return /(?:^\s*["']?\s*(?:&\s*)?|[(=;|{]\s*)Get-Credential\b(?!\s+(?:-Credential\s+)?\$)/iu.test(text);
}

/** What git, ssh and Git's credential manager say when they wanted an answer and could ask nobody. */
const WANTED_PASSWORD =
  /terminal prompts disabled|user interactivity has been disabled|could not read (?:Username|Password)|unable to read askpass response|Permission denied \((?:[\w-]+,)*(?:password|keyboard-interactive)\b/iu;
const WANTED_YES = /Host key verification failed/iu;
/** The end of an output that is a question. */
const QUESTION = /(?:(?:password|passphrase|username)[^\n]{0,200}:|\(yes\/no[^\n]{0,40}\)\?|[[(]y\/n[\])][^\n]{0,20})\s*$/iu;
/** Programs that go to another machine, where somebody may have to sign in first. */
const SIGNS_IN = /(?:^|[\n;&|(])[^\S\n]*(?:\w+=\S*\s+)*(?:git\s(?:[^\n;&|]*\s)?(?:push|pull|fetch|clone|ls-remote)|ssh|scp|sftp)(?:\s|$)/u;

/** One line for a command that wanted an answer from a person, with the way out; undefined for every other command. */
function unansweredQuestion(line: string, result: Pick<SandboxCommandResult, "stdout" | "stderr" | "timedOut">): string | undefined {
  if (/HOST IDENTIFICATION HAS CHANGED/u.test(result.stderr))
    return "The key of this host is another one than before, so ssh refused it. That can be an attack or a new machine: only a person can tell. Ask the person to check it in their own terminal, and leave the saved key as it is.";
  if (WANTED_YES.test(result.stderr))
    return "This host is not known here, and ssh wants a yes from a person, which nobody can give here. Ask the person to connect to it once in their own terminal and to check its key, then run the command again.";
  if (WANTED_PASSWORD.test(result.stderr)) return `This needs a password or a sign-in, and nobody can answer that here. ${SIGN_IN}`;
  if (!result.timedOut) return undefined;
  if (QUESTION.test(result.stdout) || QUESTION.test(result.stderr))
    return "It was waiting for an answer, which nobody can give here: more time does not help. Ask the person to run it in their own terminal, or give the answer with an option of the command.";
  if (`${result.stdout}${result.stderr}`.trim() === "" && SIGNS_IN.test(line))
    return `It printed nothing: it may have been waiting for a password or a yes, which nobody can give here. ${SIGN_IN} Use a larger timeoutMs only when it needs no answer.`;
  return undefined;
}

/** Added to the background properties where a job may take input. */
const SHELL_TERMINAL_PROPERTY = {
  tty: { type: "boolean", description: "With background: run it in a terminal, for a program that needs one. shell_input types into it." }
} as const;

const LOCAL_EDIT_MISSES_BEFORE_REWRITE = 2;
class LocalEditMisses {
  readonly #misses = new Map<string, { readonly content: string; readonly count: number }>();
  miss(key: string, content: string): number {
    const last = this.#misses.get(key);
    const count = last?.content === content ? last.count + 1 : 1;
    this.#misses.delete(key); this.#misses.set(key, { content, count });
    if (this.#misses.size > 256) this.#misses.delete(this.#misses.keys().next().value!);
    return count;
  }
}
function reportEditMiss(consecutiveMisses: number, missingEdits: readonly number[], tools: { readonly read: string; readonly write: string }): { readonly failedEdits: readonly number[]; readonly consecutiveMisses: number; readonly hint?: string } {
  return { failedEdits: missingEdits.map((index) => index + 1), consecutiveMisses, ...(consecutiveMisses >= LOCAL_EDIT_MISSES_BEFORE_REWRITE ? { hint: consecutiveMisses + " edits in a row did not match this file. Do not guess again: read it with " + tools.read + ", then copy the exact lines into a new edit, or write the whole corrected file with " + tools.write + "." } : {}) };
}

/** Which edits of a refused batch missed, and after two misses in a row on the unchanged file, what to do instead. */
async function editMissFields(editMisses: LocalEditMisses, context: ToolExecutionContext, path: string, content: string, missingEdits: readonly number[], read: string): Promise<JsonObject> {
  const key = `${context.runId}\0${await fileMutationKey(context.sandbox, path)}`;
  const misses = editMisses.miss(key, createHash("sha256").update(content, "utf8").digest("hex"));
  return { ...reportEditMiss(misses, missingEdits, { read, write: "file_write" }) } as unknown as JsonObject;
}
