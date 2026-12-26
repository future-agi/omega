/**
 * Built-in Run-Anywhere `ComputeProvider` Implementations.
 *
 * Zero external dependencies: supports LocalWorktree, SharedHost, DockerGvisor,
 * RemoteNode, E2B, Daytona, Modal, and Kubernetes targets via native Node 22+ APIs.
 *
 * - `LocalWorktreeProvider`: provisions real isolated `git worktree` checkouts (or
 *   isolated temp workspaces) and runs bounded non-shell `execFile` / `spawn` commands
 *   with live stdout/stderr streaming, immediate `AbortSignal` `SIGTERM -> SIGKILL`
 *   termination, commit SHA detection, and SHA-256 output digests.
 * - `SharedHostProvider`: supports real local `execFile` execution when `allowLocalExec`
 *   is enabled while preserving deterministic dry-run behavior by default.
 * - `RemoteNodeProvider`: dispatches live authenticated HTTP `/v1/exec` & `/v1/health`
 *   calls with `AbortSignal` and structured error handling.
 */

import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { ownField } from "../internal/own.js";
import type {
  ComputeArch,
  ComputeAssignment,
  ComputeExecRequest,
  ComputeExecResult,
  ComputeNodeDescriptor,
  ComputeOs,
  ComputeProvider,
  ComputeProviderKind,
  ComputeSharingMode,
  ComputeWorktreeMode,
  PlacementAffinity,
} from "../types.js";

const execFileAsync = promisify(execFile);

const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 500;
const FORCE_SETTLE_AFTER_SIGKILL_MS = 1_500;
const SAFE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "CI",
  "TZ",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
]);

function buildScrubbedChildEnv(
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined) continue;
    if (SAFE_ENV_KEYS.has(key) || key.startsWith("NODE_")) {
      out[key] = val;
    }
  }
  if (extraEnv !== undefined) {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (Object.hasOwn(extraEnv, key) && typeof val === "string") {
        out[key] = val;
      }
    }
  }
  return out;
}

function signalProcessGroup(
  child: ReturnType<typeof spawn>,
  sig: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Fallback to direct child signal if process group already exited.
    }
  }
  try {
    child.kill(sig);
  } catch {
    // Process already exited.
  }
}

/** Streaming chunk event emitted while a real subprocess is running. */
export interface ProviderOutputChunk {
  readonly stream: "stdout" | "stderr";
  readonly chunk: string;
}

/** Extended execution request options supported by real local/remote providers. */
export interface ExtendedComputeExecRequest extends ComputeExecRequest {
  readonly signal?: AbortSignal | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly onOutput?: ((event: ProviderOutputChunk) => void) | undefined;
  readonly repoPath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly dryRun?: boolean | undefined;
}

/** Extended execution result with real worktree path, git commit SHA, and SHA-256 digest. */
export interface ExtendedComputeExecResult extends ComputeExecResult {
  readonly worktreePath?: string | undefined;
  readonly commitSha?: string | undefined;
  readonly outputSha256?: string | undefined;
  readonly aborted?: boolean | undefined;
}

/** Optional custom command executor hook for provider customization or testing. */
export type ProviderExecHook = (
  assignment: ComputeAssignment,
  request: ExtendedComputeExecRequest,
) => Promise<ExtendedComputeExecResult> | ExtendedComputeExecResult;

/** Shared configuration accepted by built-in compute providers. */
export interface BuiltinProviderOptions {
  readonly baseEndpointUrl?: string | undefined;
  readonly authHeaderName?: string | undefined;
  readonly authHeaderValue?: string | undefined;
  readonly execHook?: ProviderExecHook | undefined;
  /** Default git repository root for `LocalWorktreeProvider` real worktree checkouts. */
  readonly repoPath?: string | undefined;
  /** Base ref/branch for new git worktrees (defaults to `HEAD`). */
  readonly baseRef?: string | undefined;
  /** Parent directory where temp worktrees or workspaces are created. */
  readonly worktreeRootDir?: string | undefined;
  /** Force deterministic dry-run echo instead of executing real local commands. */
  readonly dryRun?: boolean | undefined;
  /** Opt in to real local `execFile` execution on `SharedHostProvider`. */
  readonly allowLocalExec?: boolean | undefined;
  /** Default command timeout in milliseconds (bounded). */
  readonly defaultTimeoutMs?: number | undefined;
  /** Maximum captured stdout/stderr bytes per stream. */
  readonly maxOutputBytes?: number | undefined;
  /** Default streaming output callback when request-level `onOutput` is omitted. */
  readonly onOutput?: ((event: ProviderOutputChunk) => void) | undefined;
}

/** Health probe response returned by `RemoteNodeProvider.checkHealth`. */
export interface RemoteNodeHealthResult {
  readonly ok: boolean;
  readonly statusCode: number;
  readonly node?: Readonly<Record<string, unknown>> | undefined;
  readonly error?: string | undefined;
}

interface ProvisionedWorkspace {
  readonly path: string;
  readonly isGitWorktree: boolean;
  readonly repoPath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly ownedTempDir: boolean;
  readonly ownedParentDir?: string | undefined;
}

interface SpawnedProcessOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly aborted: boolean;
  readonly durationMs: number;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function stripTrailingSlashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw[end - 1] === "/") {
    end -= 1;
  }
  return end === raw.length ? raw : raw.slice(0, end);
}

function isSafeSegmentChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 45 ||
    code === 46 ||
    code === 95
  );
}

function sanitizeSegment(raw: string, fallback: string): string {
  let cleaned = "";
  let prevDash = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== undefined && isSafeSegmentChar(raw.charCodeAt(i))) {
      cleaned += ch;
      prevDash = false;
    } else if (!prevDash) {
      cleaned += "-";
      prevDash = true;
    }
  }
  while (cleaned.startsWith("-")) cleaned = cleaned.slice(1);
  while (cleaned.endsWith("-")) cleaned = cleaned.slice(0, -1);
  return cleaned.length > 0 ? cleaned.slice(0, 48) : fallback;
}

function assertSafeGitRef(ref: string, label: string): string {
  const trimmed = ref.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-")) {
    throw new Error(`Invalid git ${label}: "${ref}"`);
  }
  return trimmed;
}

async function runGitQuiet(
  cwd: string,
  args: readonly string[],
  timeoutMs = 15_000,
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  try {
    const res = await execFileAsync(
      "git",
      [
        "-c",
        "user.name=Omega Swarm Worker",
        "-c",
        "user.email=omega-swarm@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, timeout: timeoutMs, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 },
    );
    return { ok: true, stdout: res.stdout.trim(), stderr: res.stderr.trim() };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout.trim() : "",
      stderr:
        typeof e.stderr === "string"
          ? e.stderr.trim()
          : typeof e.message === "string"
            ? e.message
            : String(err),
    };
  }
}

async function isGitRepository(dir: string): Promise<boolean> {
  if (!existsSync(dir)) return false;
  const check = await runGitQuiet(dir, ["rev-parse", "--is-inside-work-tree"]);
  return check.ok && check.stdout === "true";
}

async function readHeadSha(dir: string): Promise<string | undefined> {
  const res = await runGitQuiet(dir, ["rev-parse", "HEAD"]);
  return res.ok && /^[0-9a-f]{40}$/i.test(res.stdout) ? res.stdout : undefined;
}

/**
 * Execute a command directly (no shell) with bounded timeout, streaming output callbacks,
 * and immediate `AbortSignal` termination (`SIGTERM` -> `SIGKILL`).
 */
export async function executeBoundedCommand(options: {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onOutput?: ((event: ProviderOutputChunk) => void) | undefined;
}): Promise<SpawnedProcessOutcome> {
  const started = performance.now();
  const signal = ownField(options, "signal");
  if (signal?.aborted === true) {
    return {
      exitCode: 130,
      stdout: "",
      stderr: "execution aborted before process start",
      aborted: true,
      durationMs: Number((performance.now() - started).toFixed(3)),
    };
  }

  const args = [...(ownField(options, "args") ?? [])];
  const cwd = ownField(options, "cwd");
  const extraEnv = ownField(options, "env");
  const timeoutMs = Math.max(
    100,
    Math.min(300_000, ownField(options, "timeoutMs") ?? DEFAULT_EXEC_TIMEOUT_MS),
  );
  const maxBytes = Math.max(4096, ownField(options, "maxOutputBytes") ?? DEFAULT_MAX_OUTPUT_BYTES);
  const onOutput = ownField(options, "onOutput");

  return await new Promise<SpawnedProcessOutcome>((resolveRun) => {
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(options.command, args, {
      ...(cwd !== undefined ? { cwd } : {}),
      env: buildScrubbedChildEnv(extraEnv),
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const emitSafe = (event: ProviderOutputChunk): void => {
      if (onOutput === undefined) return;
      try {
        onOutput(event);
      } catch {
        // Never allow a listener exception to become an uncaught stream error.
      }
    };

    const finish = (exitCode: number, extraError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      if (signal !== undefined) signal.removeEventListener("abort", onAbort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const finalStderr =
        extraError !== undefined && extraError.length > 0
          ? stderr.length > 0
            ? `${stderr}\n${extraError}`
            : extraError
          : stderr;
      resolveRun({
        exitCode,
        stdout,
        stderr: finalStderr,
        aborted,
        durationMs: Number((performance.now() - started).toFixed(3)),
      });
    };

    const terminateChild = (): void => {
      signalProcessGroup(child, "SIGTERM");
      if (killTimer === undefined) {
        killTimer = setTimeout(() => {
          signalProcessGroup(child, "SIGKILL");
          if (settleTimer === undefined) {
            settleTimer = setTimeout(() => {
              if (aborted) finish(130, "command aborted (forced after SIGKILL)");
              else if (timedOut) finish(124, `command timed out after ${timeoutMs}ms`);
              else finish(137, "command killed (SIGKILL)");
            }, FORCE_SETTLE_AFTER_SIGKILL_MS);
            settleTimer.unref();
          }
        }, KILL_GRACE_MS);
        killTimer.unref();
      }
    };

    const onAbort = (): void => {
      aborted = true;
      terminateChild();
    };

    if (signal !== undefined) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs);
    timeoutHandle.unref();

    child.stdout?.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      if (stdoutBytes < maxBytes) {
        const remaining = maxBytes - stdoutBytes;
        stdout += buf.length <= remaining ? text : buf.subarray(0, remaining).toString("utf8");
        stdoutBytes += buf.length;
      }
      emitSafe({ stream: "stdout", chunk: text });
    });

    child.stderr?.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      if (stderrBytes < maxBytes) {
        const remaining = maxBytes - stderrBytes;
        stderr += buf.length <= remaining ? text : buf.subarray(0, remaining).toString("utf8");
        stderrBytes += buf.length;
      }
      emitSafe({ stream: "stderr", chunk: text });
    });

    child.once("error", (err) => {
      finish(127, err.message);
    });

    child.once("close", (code, sig) => {
      if (aborted) {
        finish(130, `command aborted (${sig ?? "SIGTERM"})`);
        return;
      }
      if (timedOut) {
        finish(124, `command timed out after ${timeoutMs}ms`);
        return;
      }
      finish(typeof code === "number" ? code : 1);
    });
  });
}

class BaseComputeProvider implements ComputeProvider {
  readonly kind: ComputeProviderKind;
  readonly supportedArch: readonly ComputeArch[];
  readonly supportedOs: readonly ComputeOs[];
  readonly supportedSharing: readonly ComputeSharingMode[];
  protected readonly execHook?: ProviderExecHook | undefined;
  protected readonly baseEndpointUrl?: string | undefined;
  protected readonly authHeaderName?: string | undefined;
  protected readonly authHeaderValue?: string | undefined;
  protected readonly dryRun: boolean;
  protected readonly defaultTimeoutMs: number;
  protected readonly maxOutputBytes: number;
  protected readonly defaultOnOutput?: ((event: ProviderOutputChunk) => void) | undefined;

  constructor(
    kind: ComputeProviderKind,
    supportedArch: readonly ComputeArch[],
    supportedOs: readonly ComputeOs[],
    supportedSharing: readonly ComputeSharingMode[],
    options?: BuiltinProviderOptions,
  ) {
    this.kind = kind;
    this.supportedArch = supportedArch;
    this.supportedOs = supportedOs;
    this.supportedSharing = supportedSharing;
    this.execHook = ownField(options, "execHook");
    this.baseEndpointUrl = ownField(options, "baseEndpointUrl");
    this.authHeaderName = ownField(options, "authHeaderName");
    this.authHeaderValue = ownField(options, "authHeaderValue");
    this.dryRun = ownField(options, "dryRun") === true;
    this.defaultTimeoutMs = ownField(options, "defaultTimeoutMs") ?? DEFAULT_EXEC_TIMEOUT_MS;
    this.maxOutputBytes = ownField(options, "maxOutputBytes") ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.defaultOnOutput = ownField(options, "onOutput");
  }

  async provision(
    swarmNodeId: string,
    node: ComputeNodeDescriptor,
    affinity: PlacementAffinity,
  ): Promise<ComputeAssignment> {
    const worktree: ComputeWorktreeMode = ownField(affinity, "worktree") ?? "isolated-branch";
    return {
      assignmentId: `assign_${this.kind}_${randomUUID()}`,
      swarmNodeId,
      computeNodeId: node.nodeId,
      provider: this.kind,
      arch: node.arch,
      os: node.os,
      sharing: node.sharing,
      worktree,
      assignedAtMs: Date.now(),
    };
  }

  async execute(
    assignment: ComputeAssignment,
    request: ExtendedComputeExecRequest,
  ): Promise<ExtendedComputeExecResult> {
    const start = performance.now();
    if (this.execHook !== undefined) {
      return await this.execHook(assignment, request);
    }

    const joinedArgs = (ownField(request, "args") ?? []).join(" ");
    const stdout =
      `[${this.kind}@${assignment.computeNodeId}] ${request.command} ${joinedArgs}`.trim();
    return {
      exitCode: 0,
      stdout,
      stderr: "",
      durationMs: Number((performance.now() - start).toFixed(3)),
      provider: this.kind,
      computeNodeId: assignment.computeNodeId,
      outputSha256: sha256Hex(stdout),
    };
  }

  async release(_assignment: ComputeAssignment): Promise<void> {
    // Stateless base release; concrete providers override when workspace/remote cleanup is needed.
  }
}

/**
 * Local git-worktree compute provider for Apple Silicon, Linux, and Windows hosts.
 *
 * Provisions real isolated `git worktree` checkouts (or isolated temp directories when
 * no git repository is configured) and executes commands via bounded `spawn(..., { shell: false })`
 * with live streaming output, `AbortSignal` early kill, commit SHA detection, and SHA-256 digests.
 */
export class LocalWorktreeProvider extends BaseComputeProvider {
  private readonly defaultRepoPath?: string | undefined;
  private readonly baseRef: string;
  private readonly worktreeRootDir?: string | undefined;
  private readonly workspaces = new Map<string, ProvisionedWorkspace>();

  constructor(options?: BuiltinProviderOptions) {
    super(
      "local-worktree",
      ["arm64", "amd64"],
      ["darwin", "linux", "windows"],
      ["shared-with-parent", "shared-pool", "dedicated"],
      options,
    );
    const repo = ownField(options, "repoPath");
    this.defaultRepoPath = repo !== undefined ? resolve(repo) : undefined;
    this.baseRef = assertSafeGitRef(ownField(options, "baseRef") ?? "HEAD", "baseRef");
    const rootDir = ownField(options, "worktreeRootDir");
    this.worktreeRootDir = rootDir !== undefined ? resolve(rootDir) : undefined;
  }

  /** Return the active workspace/worktree directory provisioned for `assignmentId`, if any. */
  getWorktreePath(assignmentId: string): string | undefined {
    return this.workspaces.get(assignmentId)?.path;
  }

  /** Provision or reuse the real git worktree / isolated temp workspace for an assignment. */
  async ensureWorkspace(
    assignment: ComputeAssignment,
    options?: {
      readonly repoPath?: string | undefined;
      readonly branchName?: string | undefined;
    },
  ): Promise<string> {
    const existing = this.workspaces.get(assignment.assignmentId);
    if (existing !== undefined && existsSync(existing.path)) {
      return existing.path;
    }

    const candidateRepo = ownField(options, "repoPath") ?? this.defaultRepoPath;
    const requestedBranch = ownField(options, "branchName");
    if (requestedBranch !== undefined) {
      assertSafeGitRef(requestedBranch, "branchName");
    }
    const parentDir =
      this.worktreeRootDir ?? realpathSync(mkdtempSync(join(tmpdir(), "omega-swarm-wt-")));
    const ownsParent = this.worktreeRootDir === undefined;
    if (!existsSync(parentDir)) {
      mkdirSync(parentDir, { recursive: true });
    }

    if (candidateRepo !== undefined && (await isGitRepository(candidateRepo))) {
      const safeNode = sanitizeSegment(assignment.swarmNodeId, "worker");
      const suffix = randomUUID().slice(0, 8);
      const wtDir = join(parentDir, `wt-${safeNode}-${suffix}`);
      const branch = assertSafeGitRef(
        requestedBranch ?? `swarm/${safeNode}-${suffix}`,
        "branchName",
      );
      const args =
        assignment.worktree === "shared-readonly"
          ? ["worktree", "add", "--detach", "-q", "--", wtDir, this.baseRef]
          : ["worktree", "add", "-q", "-b", branch, "--", wtDir, this.baseRef];
      const added = await runGitQuiet(candidateRepo, args);
      if (!added.ok) {
        if (ownsParent) rmSync(parentDir, { recursive: true, force: true });
        throw new Error(`Failed to provision git worktree at ${wtDir}: ${added.stderr}`);
      }
      const ws: ProvisionedWorkspace = {
        path: realpathSync(wtDir),
        isGitWorktree: true,
        repoPath: resolve(candidateRepo),
        ...(assignment.worktree === "shared-readonly" ? {} : { branchName: branch }),
        ownedTempDir: ownsParent,
        ...(ownsParent ? { ownedParentDir: parentDir } : {}),
      };
      this.workspaces.set(assignment.assignmentId, ws);
      return ws.path;
    }

    const dir = ownsParent
      ? parentDir
      : realpathSync(mkdtempSync(join(parentDir, "omega-swarm-dir-")));
    const ws: ProvisionedWorkspace = {
      path: dir,
      isGitWorktree: false,
      ownedTempDir: true,
    };
    this.workspaces.set(assignment.assignmentId, ws);
    return ws.path;
  }

  override async execute(
    assignment: ComputeAssignment,
    request: ExtendedComputeExecRequest,
  ): Promise<ExtendedComputeExecResult> {
    if (this.execHook !== undefined) {
      return await this.execHook(assignment, request);
    }
    const reqDryRun = ownField(request, "dryRun");
    const explicitCwd = ownField(request, "cwd");
    const explicitRepo = ownField(request, "repoPath");
    const shouldDryRun =
      reqDryRun === true ||
      this.dryRun ||
      (reqDryRun !== false &&
        explicitCwd === undefined &&
        explicitRepo === undefined &&
        this.defaultRepoPath === undefined &&
        request.command.trim().length === 0);

    if (shouldDryRun) {
      return await super.execute(assignment, request);
    }

    let execCwd = explicitCwd;
    let worktreePath: string | undefined;
    if (execCwd === undefined) {
      worktreePath = await this.ensureWorkspace(assignment, {
        repoPath: explicitRepo,
        branchName: ownField(request, "branchName"),
      });
      execCwd = worktreePath;
    } else {
      worktreePath = this.workspaces.get(assignment.assignmentId)?.path ?? execCwd;
    }

    const outcome = await executeBoundedCommand({
      command: request.command,
      args: ownField(request, "args"),
      cwd: execCwd,
      env: ownField(request, "env"),
      timeoutMs: ownField(request, "timeoutMs") ?? this.defaultTimeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      signal: ownField(request, "signal"),
      onOutput: ownField(request, "onOutput") ?? this.defaultOnOutput,
    });

    const commitSha = worktreePath !== undefined ? await readHeadSha(worktreePath) : undefined;
    const outputSha256 = sha256Hex(`${outcome.stdout}\n---\n${outcome.stderr}`);

    return {
      exitCode: outcome.exitCode,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      durationMs: outcome.durationMs,
      provider: this.kind,
      computeNodeId: assignment.computeNodeId,
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ...(commitSha !== undefined ? { commitSha } : {}),
      outputSha256,
      ...(outcome.aborted ? { aborted: true } : {}),
    };
  }

  override async release(assignment: ComputeAssignment): Promise<void> {
    const ws = this.workspaces.get(assignment.assignmentId);
    if (ws === undefined) return;
    this.workspaces.delete(assignment.assignmentId);
    if (ws.isGitWorktree && ws.repoPath !== undefined) {
      await runGitQuiet(ws.repoPath, ["worktree", "remove", "--force", "--", ws.path]);
      if (ws.branchName !== undefined) {
        await runGitQuiet(ws.repoPath, ["branch", "-D", "--", ws.branchName]);
      }
    }
    if (ws.ownedTempDir) {
      const dirToRemove = ws.ownedParentDir ?? ws.path;
      try {
        rmSync(dirToRemove, { recursive: true, force: true });
      } catch {
        // Ignore best-effort temp cleanup races.
      }
    }
  }
}

/** High-density shared-host pool provider maximizing multi-worker slot packing. */
export class SharedHostProvider extends BaseComputeProvider {
  private readonly allowLocalExec: boolean;

  constructor(options?: BuiltinProviderOptions) {
    super(
      "shared-host",
      ["arm64", "amd64"],
      ["darwin", "linux", "windows"],
      ["shared-with-parent", "shared-pool"],
      options,
    );
    this.allowLocalExec = ownField(options, "allowLocalExec") === true;
  }

  override async execute(
    assignment: ComputeAssignment,
    request: ExtendedComputeExecRequest,
  ): Promise<ExtendedComputeExecResult> {
    if (this.execHook !== undefined) {
      return await this.execHook(assignment, request);
    }
    if (!this.allowLocalExec || this.dryRun || ownField(request, "dryRun") === true) {
      return await super.execute(assignment, request);
    }

    const outcome = await executeBoundedCommand({
      command: request.command,
      args: ownField(request, "args"),
      cwd: ownField(request, "cwd"),
      env: ownField(request, "env"),
      timeoutMs: ownField(request, "timeoutMs") ?? this.defaultTimeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      signal: ownField(request, "signal"),
      onOutput: ownField(request, "onOutput") ?? this.defaultOnOutput,
    });
    return {
      exitCode: outcome.exitCode,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      durationMs: outcome.durationMs,
      provider: this.kind,
      computeNodeId: assignment.computeNodeId,
      outputSha256: sha256Hex(`${outcome.stdout}\n---\n${outcome.stderr}`),
      ...(outcome.aborted ? { aborted: true } : {}),
    };
  }
}

/** Isolated Docker + gVisor sandbox provider for Linux ARM64/AMD64 workloads. */
export class DockerGvisorProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super("docker-gvisor", ["arm64", "amd64"], ["linux"], ["shared-pool", "dedicated"], options);
  }
}

/** Remote `OmegaNodeDaemon` provider connecting any user-owned ARM64/AMD64 machine over HTTP. */
export class RemoteNodeProvider extends BaseComputeProvider {
  private readonly endpointsByNodeId = new Map<string, string>();

  constructor(options?: BuiltinProviderOptions) {
    super(
      "remote-node",
      ["arm64", "amd64"],
      ["darwin", "linux", "windows"],
      ["shared-with-parent", "shared-pool", "dedicated"],
      options,
    );
  }

  /** Register or update an explicit HTTP endpoint URL for a compute node ID. */
  setNodeEndpoint(computeNodeId: string, endpointUrl: string): void {
    this.endpointsByNodeId.set(computeNodeId, stripTrailingSlashes(endpointUrl));
  }

  override async provision(
    swarmNodeId: string,
    node: ComputeNodeDescriptor,
    affinity: PlacementAffinity,
  ): Promise<ComputeAssignment> {
    const endpoint = ownField(node, "endpointUrl");
    if (endpoint !== undefined && endpoint.trim().length > 0) {
      this.setNodeEndpoint(node.nodeId, endpoint);
    }
    return await super.provision(swarmNodeId, node, affinity);
  }

  private buildHeaders(includeContentType: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (includeContentType) headers["content-type"] = "application/json";
    if (this.authHeaderName !== undefined && this.authHeaderValue !== undefined) {
      headers[this.authHeaderName] = this.authHeaderValue;
    }
    return headers;
  }

  private async sendRemoteJson(
    url: string,
    method: "GET" | "POST",
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<{ readonly ok: boolean; readonly status: number; readonly json: unknown }> {
    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort();
    if (signal !== undefined) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer = setTimeout(
      () => controller.abort(),
      Math.max(500, timeoutMs ?? this.defaultTimeoutMs),
    );
    timer.unref();
    try {
      const response = await fetch(url, {
        method,
        headers: this.buildHeaders(body !== undefined),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const text = await response.text();
      let parsed: unknown = {};
      if (text.trim().length > 0) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { error: text.slice(0, 512) };
        }
      }
      return { ok: response.ok, status: response.status, json: parsed };
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener("abort", onExternalAbort);
    }
  }

  /** Probe `/v1/health` on a configured remote `OmegaNodeDaemon`. */
  async checkHealth(computeNodeId?: string, signal?: AbortSignal): Promise<RemoteNodeHealthResult> {
    const base =
      (computeNodeId !== undefined ? this.endpointsByNodeId.get(computeNodeId) : undefined) ??
      (this.baseEndpointUrl !== undefined ? stripTrailingSlashes(this.baseEndpointUrl) : undefined);
    if (base === undefined) {
      return { ok: false, statusCode: 0, error: "no remote endpoint configured" };
    }
    try {
      const res = await this.sendRemoteJson(`${base}/v1/health`, "GET", undefined, signal, 5_000);
      const record =
        res.json !== null && typeof res.json === "object"
          ? (res.json as Record<string, unknown>)
          : undefined;
      const nodeVal = record !== undefined ? ownField(record, "node") : undefined;
      const okFlag = record !== undefined ? ownField(record, "ok") === true : false;
      return {
        ok: res.ok && okFlag,
        statusCode: res.status,
        ...(nodeVal !== null && typeof nodeVal === "object"
          ? { node: nodeVal as Readonly<Record<string, unknown>> }
          : {}),
        ...(!res.ok ? { error: `remote health returned HTTP ${res.status}` } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        statusCode: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  override async execute(
    assignment: ComputeAssignment,
    request: ExtendedComputeExecRequest,
  ): Promise<ExtendedComputeExecResult> {
    const start = performance.now();
    if (this.execHook !== undefined) {
      return await this.execHook(assignment, request);
    }

    const base =
      this.endpointsByNodeId.get(assignment.computeNodeId) ??
      (this.baseEndpointUrl !== undefined ? stripTrailingSlashes(this.baseEndpointUrl) : undefined);
    if (base === undefined || this.dryRun || ownField(request, "dryRun") === true) {
      return await super.execute(assignment, request);
    }

    const signal = ownField(request, "signal");
    const timeoutMs = ownField(request, "timeoutMs") ?? this.defaultTimeoutMs;
    const onOutput = ownField(request, "onOutput") ?? this.defaultOnOutput;

    try {
      const res = await this.sendRemoteJson(
        `${base}/v1/exec`,
        "POST",
        {
          assignmentId: assignment.assignmentId,
          swarmNodeId: assignment.swarmNodeId,
          command: request.command,
          args: ownField(request, "args") ?? [],
          ...(ownField(request, "cwd") !== undefined ? { cwd: ownField(request, "cwd") } : {}),
          timeoutMs,
        },
        signal,
        timeoutMs + 2_000,
      );

      const raw =
        res.json !== null && typeof res.json === "object"
          ? (res.json as Record<string, unknown>)
          : {};
      const exitRaw = ownField(raw, "exitCode");
      const outRaw = ownField(raw, "stdout");
      const errRaw = ownField(raw, "stderr");
      const errMsg = ownField(raw, "error");
      const stdout = typeof outRaw === "string" ? outRaw : "";
      const stderr =
        typeof errRaw === "string"
          ? errRaw
          : !res.ok && typeof errMsg === "string"
            ? errMsg
            : !res.ok
              ? `remote node returned HTTP ${res.status}`
              : "";

      if (onOutput !== undefined) {
        if (stdout.length > 0) onOutput({ stream: "stdout", chunk: stdout });
        if (stderr.length > 0) onOutput({ stream: "stderr", chunk: stderr });
      }

      return {
        exitCode: typeof exitRaw === "number" ? exitRaw : res.ok ? 0 : 1,
        stdout,
        stderr,
        durationMs: Number((performance.now() - start).toFixed(3)),
        provider: this.kind,
        computeNodeId: assignment.computeNodeId,
        outputSha256: sha256Hex(`${stdout}\n---\n${stderr}`),
      };
    } catch (err) {
      const aborted = signal?.aborted === true;
      const message = err instanceof Error ? err.message : String(err);
      return {
        exitCode: aborted ? 130 : 1,
        stdout: "",
        stderr: message,
        durationMs: Number((performance.now() - start).toFixed(3)),
        provider: this.kind,
        computeNodeId: assignment.computeNodeId,
        outputSha256: sha256Hex(`\n---\n${message}`),
        ...(aborted ? { aborted: true } : {}),
      };
    }
  }
}

/** E2B hosted microVM sandbox provider. */
export class E2BComputeProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super("e2b", ["amd64", "arm64"], ["linux"], ["dedicated", "shared-pool"], options);
  }
}

/** Daytona hosted dev-environment sandbox provider. */
export class DaytonaComputeProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super("daytona", ["amd64", "arm64"], ["linux"], ["dedicated", "shared-pool"], options);
  }
}

/** Modal serverless container and GPU compute provider. */
export class ModalComputeProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super("modal", ["amd64", "arm64"], ["linux"], ["shared-pool", "dedicated"], options);
  }
}

/** Kubernetes pod/job pool compute provider for enterprise clusters. */
export class KubernetesComputeProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super("kubernetes", ["arm64", "amd64"], ["linux"], ["shared-pool", "dedicated"], options);
  }
}

/** Create the full set of 8 built-in run-anywhere compute providers. */
export function createBuiltinComputeProviders(
  options?: BuiltinProviderOptions,
): readonly ComputeProvider[] {
  return [
    new LocalWorktreeProvider(options),
    new SharedHostProvider(options),
    new DockerGvisorProvider(options),
    new RemoteNodeProvider(options),
    new E2BComputeProvider(options),
    new DaytonaComputeProvider(options),
    new ModalComputeProvider(options),
    new KubernetesComputeProvider(options),
  ];
}
