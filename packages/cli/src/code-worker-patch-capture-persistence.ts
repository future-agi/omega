import { spawn } from "node:child_process";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  createOmegaWorkerPatchCaptureFromGit,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactRecordCreateInput,
  type OmegaWorkerPatchCapture
} from "@omega/core";
import { NO_HOOKS } from "./chat/git-programs.js";
import type { SaveCodeWorkerDelegatedSessionFromRunInput } from "./code-worker-delegated-session-persistence.js";

export interface CodeWorkerPatchCaptureFromRunInput extends SaveCodeWorkerDelegatedSessionFromRunInput {
  readonly capturePatchBase?: string;
}

export interface CodeWorkerPatchCaptureFromRunResult {
  readonly capture: OmegaWorkerPatchCapture;
  readonly patchOut?: string;
  readonly record?: OmegaDelegatedWorkArtifactRecord;
  readonly recordRef?: string;
}

export interface GitCommandCaptureResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** True when the command's output passed the cap and the command was stopped; stdout holds what fit. */
  readonly truncated?: boolean;
  /** True when the command ran past its time limit and was killed; stdout holds what arrived. */
  readonly timedOut?: boolean;
  /** The bytes of stdout received, before decoding. */
  readonly stdoutBytes: number;
}

export interface GitWorkingTreePatchInputs {
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly statusPorcelain: string;
  readonly numstat: string;
  readonly diffText: string;
  /** Untracked paths status listed that the capture did not read: not a regular file or a link when read (a nested repository), or gone. */
  readonly omittedUntracked?: readonly string[];
}

export type CodeWorkerPatchCaptureRecordSaver = (
  input: OmegaDelegatedWorkArtifactRecordCreateInput
) => Promise<OmegaDelegatedWorkArtifactRecord>;

export type CodeWorkerPatchCaptureWriter = (outputPath: string, value: unknown) => Promise<void>;

const OMEGA_GIT_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export async function resolveCodeWorkerPatchCaptureBase(cwd: string, providedBase: string | undefined): Promise<string | undefined> {
  const inside = await runGitCapture(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.exitCode === 127) {
    throw new Error("git executable not found on PATH; cannot capture a worker patch. Install git or omit --capture-patch.");
  }
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    throw new Error(`Not a git work tree: ${cwd}. Patch capture needs a git repository; run inside a repo or omit --capture-patch.`);
  }
  if (providedBase !== undefined) {
    return resolveGitCommit(cwd, providedBase);
  }
  const head = await runGitCapture(cwd, ["rev-parse", "HEAD"]);
  return head.exitCode === 0 && head.stdout.trim().length > 0 ? head.stdout.trim() : undefined;
}

export async function maybeCaptureCodeWorkerPatchFromRun(input: {
  readonly capturePatch: boolean;
  readonly savePatchRecord: boolean;
  readonly saveRecord: CodeWorkerPatchCaptureRecordSaver;
  readonly args: readonly string[];
  readonly run: CodeWorkerPatchCaptureFromRunInput;
  readonly patchInputs?: GitWorkingTreePatchInputs;
  readonly writePatchCapture?: CodeWorkerPatchCaptureWriter;
}): Promise<CodeWorkerPatchCaptureFromRunResult | undefined> {
  if (!input.capturePatch) {
    return undefined;
  }
  const maxUntracked = numberArg(input.args, "--max-untracked-files") ?? 500;
  const patchInputs = input.patchInputs ?? await captureGitWorkingTreePatchInputs(
    input.run.sandboxRoot,
    input.run.capturePatchBase,
    maxUntracked
  );
  const capture = codeWorkerPatchCaptureFromGitInputs(input.args, input.run, patchInputs);
  const patchOut = valueAfter(input.args, "--patch-out");
  if (patchOut !== undefined) {
    await (input.writePatchCapture ?? writeJsonFile)(patchOut, capture);
  }
  if (!input.savePatchRecord) {
    return cleanJsonObject({
      capture,
      ...(patchOut !== undefined ? { patchOut } : {})
    }) as unknown as CodeWorkerPatchCaptureFromRunResult;
  }
  const record = await input.saveRecord(codeWorkerPatchCaptureRecordInput(input.args, input.run, capture));
  const recordRef = `omega://delegated-work-artifact-records/${record.id}`;
  return cleanJsonObject({
    capture,
    ...(patchOut !== undefined ? { patchOut } : {}),
    record,
    recordRef
  }) as unknown as CodeWorkerPatchCaptureFromRunResult;
}

export function codeWorkerPatchCaptureFromGitInputs(
  args: readonly string[],
  input: CodeWorkerPatchCaptureFromRunInput,
  patchInputs: GitWorkingTreePatchInputs
): OmegaWorkerPatchCapture {
  const maxDiffBytes = numberArg(args, "--max-diff-bytes");
  const maxFiles = numberArg(args, "--max-files");
  return createOmegaWorkerPatchCaptureFromGit(cleanJsonObject({
    captureId: valueAfter(args, "--patch-capture-id"),
    method: "git-working-tree",
    workspaceRef: valueAfter(args, "--workspace-ref") ?? `file:${input.sandboxRoot}`,
    baseRef: patchInputs.baseRef,
    headRef: patchInputs.headRef,
    sessionId: delegatedSessionIdFromRun(args, input.output.id),
    planId: valueAfter(args, "--plan-id"),
    workItemId: valueAfter(args, "--work-item-id"),
    worktreeLeaseId: valueAfter(args, "--worktree-lease-id"),
    statusPorcelain: patchInputs.statusPorcelain,
    numstat: patchInputs.numstat,
    diffText: hasFlag(args, "--no-patch-diff") || hasFlag(args, "--no-diff") ? undefined : patchInputs.diffText,
    ...(maxDiffBytes !== undefined ? { maxDiffBytes } : {}),
    ...(maxFiles !== undefined ? { maxFiles } : {}),
    ...(hasFlag(args, "--no-redact-patch") ? { redactSecrets: false } : {}),
    evidenceRefs: uniqueText([
      `omega://traces/${input.output.traceId}`,
      `omega://code-worker-runs/${input.output.id}`,
      ...(input.outPath !== undefined ? [`file:${path.resolve(input.outPath)}`] : []),
      ...(input.traceOut !== undefined ? [`file:${path.resolve(input.traceOut)}`] : []),
      ...valuesAfter(args, "--evidence-ref")
    ]),
    summary: valueAfter(args, "--patch-summary"),
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-chat",
      noUiPrototype: true,
      runId: input.output.id,
      traceId: input.output.traceId,
      providerId: input.providerId,
      sandboxRoot: input.sandboxRoot,
      taskPreview: preview(input.task, 500),
      ...(patchInputs.omittedUntracked !== undefined ? { omittedUntracked: [...patchInputs.omittedUntracked] } : {}),
      ...(input.profile !== undefined ? { terminalWorkerProfileId: input.profile.profileId } : {})
    })
  }) as unknown as Parameters<typeof createOmegaWorkerPatchCaptureFromGit>[0]);
}

export function codeWorkerPatchCaptureRecordInput(
  args: readonly string[],
  input: CodeWorkerPatchCaptureFromRunInput,
  capture: OmegaWorkerPatchCapture
): OmegaDelegatedWorkArtifactRecordCreateInput {
  const recordId = valueAfter(args, "--patch-record-id") ?? valueAfter(args, "--patch-capture-record-id");
  return {
    ...(recordId !== undefined ? { id: recordId } : {}),
    artifact: capture,
    source: valueAfter(args, "--patch-source") ?? "omega-cli:code-worker-chat-patch",
    tags: uniqueText(["worker-patch-capture", "code-worker", input.output.id, ...valuesAfter(args, "--tag")]),
    metadata: {
      source: "omega-cli",
      surface: "code-worker-chat",
      runId: input.output.id,
      traceId: input.output.traceId
    }
  };
}

/** The most output one capture may read from git, all its commands together (a larger change is refused, not buffered without limit). */
export const GIT_CAPTURE_MAX_BYTES = 64 * 1024 * 1024;

/** The longest one captured git command may run before it is killed (git would wait forever on a FIFO or a device). */
export const GIT_CAPTURE_TIMEOUT_MS = 60_000;

/** The longest one capture may take, all its commands together. */
export const GIT_CAPTURE_DEADLINE_MS = 5 * 60_000;

/** Limits for one capture; each defaults to the constant of the same purpose above. */
export interface GitCaptureLimits {
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
  readonly deadlineMs?: number;
}

/**
 * Settings that stop the repository's own config, which the worker can write, from running a program when the capture
 * reads it. Every diff also passes --no-ext-diff and --no-textconv, and filter drivers are cleared per capture. Status
 * and tracked diffs pass `--ignore-submodules=dirty`: git does not look inside a submodule's work tree, where its own config applies.
 * `diff.submodule=short` keeps a diff from running a child `git diff` inside a submodule, and no transport is allowed.
 */
export const GIT_CAPTURE_SAFE_CONFIG = [
  "-c", "core.fsmonitor=false",
  "-c", "diff.external=",
  "-c", NO_HOOKS,
  "-c", "protocol.ext.allow=never",
  "-c", "protocol.allow=never",
  "-c", "diff.submodule=short",
  "-c", "core.pager=cat"
] as const;

/**
 * The CLI's environment without its GIT_* variables (GIT_DIR, GIT_EXTERNAL_DIFF, GIT_CONFIG_*), and with system and user
 * git config off. Capture never fetches: lazy fetching of a missing object is off, and the empty GIT_ALLOW_PROTOCOL
 * refuses every transport even where the repository's config sets protocol.<name>.allow.
 */
function gitCaptureEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith("GIT_")) env[key] = value;
  }
  Object.assign(env, GIT_CAPTURE_SAFE_ENV);
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_ALLOW_PROTOCOL = "";
  return env;
}

/** System and user git config off, no optional locks, no credential prompt: set for every git run on a worker's tree. */
export const GIT_CAPTURE_SAFE_ENV: Readonly<Record<string, string>> = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };

export function runGitCapture(
  cwd: string,
  gitArgs: readonly string[],
  options: {
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
    /** Runs git under a confinement (delegated-work review and merge: seatbelt): the argv to spawn for `git <args>`. */
    readonly launch?: (command: string, args: readonly string[]) => { readonly command: string; readonly args: readonly string[] };
    /** Variables set over the capture environment (delegated-work review and merge: the run's empty HOME and TMPDIR). */
    readonly env?: Readonly<Record<string, string>>;
  } = {}
): Promise<GitCommandCaptureResult> {
  const maxBytes = Math.max(0, options.maxBytes ?? GIT_CAPTURE_MAX_BYTES);
  const timeoutMs = Math.max(0, options.timeoutMs ?? GIT_CAPTURE_TIMEOUT_MS);
  return new Promise((resolve) => {
    // No shell: the arguments go to git as they are, after the settings that keep the repository's config from running a program.
    const launched = (options.launch ?? ((command: string, args: readonly string[]) => ({ command, args })))("git", [...GIT_CAPTURE_SAFE_CONFIG, ...gitArgs]);
    // Detached: git starts in a session of its own, with no controlling terminal a program it starts could type into.
    const child = spawn(launched.command, [...launched.args], { cwd, env: { ...gitCaptureEnv(), ...options.env }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    const out: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (exitCode: number | null, extra: { readonly stderr?: string; readonly timedOut?: boolean } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout: Buffer.concat(out).toString(),
        stderr: extra.stderr ?? stderr,
        stdoutBytes: size,
        ...(truncated ? { truncated } : {}),
        ...(extra.timedOut === true ? { timedOut: true } : {})
      });
    };
    // A read that does not finish is killed, and the result does not wait for its pipes to close.
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      settle(null, { timedOut: true });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (truncated) return;
      if (size + chunk.length > maxBytes) {
        out.push(chunk.subarray(0, Math.max(0, maxBytes - size)));
        size = maxBytes;
        truncated = true;
        child.kill();
        return;
      }
      out.push(chunk);
      size += chunk.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString();
    });
    child.once("error", (error) => {
      settle(127, { stderr: maskCaughtErrorText(error, error instanceof Error ? error.message : String(error)) });
    });
    child.once("close", (code) => {
      settle(code);
    });
  });
}

/**
 * `-c <key>=` for every filter-driver key the repository's config sets (filter.<driver>.clean, .smudge, .process,
 * .required): a driver the worker configured would otherwise run its program on each file git reads. git splits `-c`
 * at the first "=", so a driver whose name holds one cannot be cleared that way, and the capture is refused.
 */
async function gitFilterOverrides(cwd: string): Promise<string[]> {
  const listed = await runGitCapture(cwd, ["config", "--null", "--name-only", "--get-regexp", "^filter\\."]);
  // git config exits 1 when no key matches.
  if (listed.exitCode === 1 && listed.stdout.length === 0) return [];
  if (listed.exitCode !== 0 || listed.truncated === true || listed.timedOut === true) {
    throw new Error(`git config failed in ${cwd} (exit ${String(listed.exitCode)}); patch capture stopped.`);
  }
  const overrides: string[] = [];
  for (const key of listed.stdout.split("\0")) {
    if (key.length === 0) continue;
    if (key.includes("=")) {
      throw new Error(`The repository's git config names a filter driver that patch capture cannot switch off (${JSON.stringify(cutForDisplay(key, 80))}); remove it from .git/config to capture.`);
    }
    overrides.push("-c", `${key}=`);
  }
  return overrides;
}

/** One capture's git reads: all count against one byte budget and one deadline, and a failure, a cut or a timeout stops the capture. */
function gitCaptureReader(cwd: string, limits: GitCaptureLimits, config: readonly string[]) {
  const maxBytes = limits.maxBytes ?? GIT_CAPTURE_MAX_BYTES;
  const timeoutMs = limits.timeoutMs ?? GIT_CAPTURE_TIMEOUT_MS;
  const deadline = Date.now() + (limits.deadlineMs ?? GIT_CAPTURE_DEADLINE_MS);
  let used = 0;
  return async (what: string, gitArgs: readonly string[], highestOkExit: 0 | 1): Promise<string> => {
    const left = deadline - Date.now();
    const result = left > 0
      ? await runGitCapture(cwd, [...config, "-c", "core.quotepath=false", ...gitArgs], { maxBytes: maxBytes - used, timeoutMs: Math.min(timeoutMs, left) })
      : undefined;
    if (result === undefined || result.timedOut === true) {
      throw new Error(`git ${what} did not finish in time in ${cwd}; patch capture stopped (a FIFO or a device in the work tree can block git).`);
    }
    if (result.truncated === true) throw new Error(`git output is larger than ${maxBytes} bytes; capture a smaller change.`);
    // A failed read would otherwise be captured as "no changes".
    if (result.exitCode === null || result.exitCode > highestOkExit) {
      throw new Error(`git ${what} failed in ${cwd} (exit ${String(result.exitCode)}); patch capture would omit changes.`);
    }
    used += result.stdoutBytes;
    return result.stdout;
  };
}

/**
 * The commit a `--patch-base` names in this repository, as its full id. A value git would read as an option, or that
 * names no commit (a missing ref, a tree, a file), is refused before any diff runs.
 */
export async function resolveGitCommit(cwd: string, ref: string): Promise<string> {
  const refused = () => new Error(`--patch-base ${JSON.stringify(ref.length > 80 ? `${ref.slice(0, 80)}...` : ref)} does not name a commit in this repository. Give a commit id, branch, tag or HEAD~n that exists here.`);
  if (ref.length === 0 || ref.startsWith("-") || /[\u0000-\u001f\u007f]/u.test(ref)) throw refused();
  const resolved = await runGitCapture(cwd, ["rev-parse", `${ref}^{commit}`]);
  const id = resolved.stdout.trim();
  if (resolved.exitCode !== 0 || !/^[0-9a-f]{40,64}$/u.test(id)) throw refused();
  return id;
}

/** The untracked paths of `git status -z`: entries are `XY path` separated by NUL, and a rename or copy is followed by its source path. */
function untrackedPaths(statusZ: string): string[] {
  const out: string[] = [];
  const entries = statusZ.split("\0");
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.length < 4) continue;
    if (entry.startsWith("?? ")) out.push(entry.slice(3));
    else if (/^[RC]/u.test(entry) || /^.[RC]/u.test(entry)) index += 1; // the next entry is the source path, not a status line
  }
  return out;
}

export async function captureGitWorkingTreePatchInputs(
  cwd: string,
  providedBase: string | undefined,
  maxUntracked: number,
  limits: GitCaptureLimits = {}
): Promise<GitWorkingTreePatchInputs> {
  const inside = await runGitCapture(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.exitCode === 127) {
    throw new Error("git executable not found on PATH; cannot capture a worker patch. Install git or omit --capture-patch.");
  }
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    throw new Error(`Not a git work tree: ${cwd}. Patch capture needs a git repository; run inside a repo or omit --capture-patch.`);
  }
  const headRes = await runGitCapture(cwd, ["rev-parse", "HEAD"]);
  const headRef = headRes.exitCode === 0 ? headRes.stdout.trim() : undefined;
  const baseRef = providedBase === undefined ? headRef : await resolveGitCommit(cwd, providedBase);
  const diffBase = baseRef ?? OMEGA_GIT_EMPTY_TREE;
  const read = gitCaptureReader(cwd, limits, await gitFilterOverrides(cwd));
  const statusPorcelain = await read("status", ["status", "--porcelain=v1", "-uall", "--ignore-submodules=dirty"], 0);
  let numstat = await read("diff --numstat", ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--numstat", diffBase, "--"], 0);
  let diffText = await read("diff", ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", diffBase, "--"], 0);
  // Read from the NUL-separated status, so a name with a newline or a quote is whole (the text form quotes and escapes it).
  const untracked = untrackedPaths(await read("status -z", ["status", "-z", "-uall", "--ignore-submodules=dirty"], 0));
  const omittedUntracked: string[] = [];
  for (const file of untracked.slice(0, Math.max(0, maxUntracked))) {
    // Only a regular file or a link is read: git would wait forever on a FIFO or a device the worker left.
    const entry = await lstat(path.join(cwd, file)).catch(() => undefined);
    if (entry === undefined || !(entry.isFile() || entry.isSymbolicLink())) {
      omittedUntracked.push(file);
      continue;
    }
    // --no-index exits 1 when the two sides differ, which they always do here.
    const untrackedNumstat = await read("diff --no-index --numstat", ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--numstat", "--", "/dev/null", file], 1);
    if (untrackedNumstat.trim().length > 0) {
      numstat = `${numstat}${numstat.length === 0 || numstat.endsWith("\n") ? "" : "\n"}${untrackedNumstat}`;
    }
    diffText = `${diffText}${await read("diff --no-index", ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--", "/dev/null", file], 1)}`;
  }
  return cleanJsonObject({
    baseRef,
    headRef,
    statusPorcelain,
    numstat,
    diffText,
    ...(omittedUntracked.length > 0 ? { omittedUntracked } : {})
  }) as unknown as GitWorkingTreePatchInputs;
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function delegatedSessionIdFromRun(args: readonly string[], runId: string): string {
  return valueAfter(args, "--delegated-session-id") ?? `delegated-code-worker-${runId}`;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && value.length > 0 && !value.startsWith("--") ? value : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const output: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1] !== undefined && args[i + 1]!.length > 0 && !args[i + 1]!.startsWith("--")) {
      output.push(args[i + 1]!);
    }
  }
  return output;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function numberArg(args: readonly string[], flag: string): number | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected numeric value for ${flag} (the value given is not shown).`);
  }
  return parsed;
}

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${cutForDisplay(value, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
}

function uniqueText(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
  }
  return output;
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) {
      continue;
    }
    output[key] = raw as JsonValue;
  }
  return output as JsonObject;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";
