/**
 * The managed sandbox BECOMES the runtime sandbox.
 *
 * Runtime tools speak the `Sandbox` interface (`run`/`readFile`/`writeFile`/`listFiles`/`deleteFile`);
 * the managed layer exposes `ManagedAgentSandboxPort` (`exec`/`collectArtifacts`/...). This adapter
 * bridges the gap so every command a runtime tool runs flows through `ctx.sandbox.exec` bound to the
 * task's governed workspace — inheriting the managed sandbox's secret broker, output metering, live
 * tail, and idle/hibernation lifecycle for free. Normal file reads/writes/lists are served directly against
 * the workspace root only when the provider explicitly declares it host-visible, confined by
 * {@link LocalSandbox}'s realpath guard. Explicit machine filesystem capability instead uses bounded,
 * descriptor-relative operations through the same governed exec. Isolated verifier attempts never dereference their host clone:
 * their file operations are routed through provider-native, container-scoped primitives.
 *
 * PROVIDER CAVEAT (design §3.1 sub-decision 3): providers must advertise
 * `supportsHostWorkspaceFilesystem`. A container/microVM provider whose workspace is NOT host-visible
 * fails these filesystem calls closed unless it exposes the explicit exec-filesystem capability.
 * `run` already routes through `ctx.sandbox.exec`, so command execution is provider-correct today.
 */

import path from "node:path";
import { realpath } from "node:fs/promises";

import { LocalSandbox } from "../../../sandbox.js";
import type {
  Sandbox,
  SandboxCommandResult,
  SandboxExecutedVerificationAttempt,
  SandboxExecutedVerificationAttemptOptions,
  SandboxMoveOptions,
  SandboxRunCommand
} from "../../../types.js";
import type { ManagedTaskExecutionContext } from "../types.js";
import { ManagedAgentError } from "../errors.js";
import { createExecWorkspaceFilesystem } from "./provider-filesystem.js";
import type { SandboxEffectBroker } from "../../syscall/sandbox-broker.js";
import {
  supportsIsolatedVerificationAttempts,
  type SandboxIsolatedVerificationAttempt,
  type SandboxWorkspace
} from "../../../harness-os-sandbox.js";

/** A per-stream sink for a command's live output, wired by the executor to `ctx.reportStepOutput`. */
export type ExecOutputSink = (stream: "stdout" | "stderr", data: string) => void;

/**
 * Stable implementation identity for a managed container-workspace verifier attempt.
 *
 * It is a DIFFERENT name from `OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION` because it is
 * different code: {@link createManagedRuntimeSandbox} stages the attempt through the managed sandbox
 * provider's own container snapshot, not through core's Docker workspace snapshot. Before this
 * constant existed no attestation field could express that, so managed's verifier and the TUI's
 * compared equal while running different implementations.
 */
export const OMEGA_MANAGED_CONTAINER_EXECUTED_VERIFIER_IMPLEMENTATION =
  "omega-managed-container-workspace-snapshot/v1" as const;

/**
 * Whether {@link createManagedRuntimeSandbox} will expose `beginExecutedVerificationAttempt` for this
 * task context — the exact predicate `runtime.ts` evaluates before it decides between a real
 * executed verifier and the always-accepting verdict stub.
 *
 * Exported so the surface declaration reads the SAME predicate the runtime does. Deriving it from the
 * PRESENCE of an `executedVerifierSandboxFactory` (managed always passes one) would report a real
 * verifier while the stub runs — a visible abstain converted into an invisible one.
 */
export function managedRuntimeSandboxSupportsIsolatedVerification(
  ctx: Pick<ManagedTaskExecutionContext, "sandbox">
): boolean {
  return ctx.sandbox.kind === "container" && supportsIsolatedVerificationAttempts(ctx.sandbox);
}

export interface ManagedRuntimeSandboxOptions {
  /** Optional live-output sink (the executor forwards this to the managed live-tail registry). */
  readonly onExecOutput?: ExecOutputSink;
  /** Default per-command timeout (ms), from the agent's sandbox policy. */
  readonly defaultTimeoutMs?: number;
  /** Max captured output bytes per command, from the agent's sandbox policy. */
  readonly maxOutputBytes?: number;
  /** Host env keys the agent's commands may pass through (allowlist). */
  readonly envPassthrough?: readonly string[];
  /** Per-runtime invocation signal, combined with the managed root and command-level signals. */
  readonly signal?: AbortSignal;
  /**
   * INTERPOSITION (P-14): when set, every command exec + filesystem write/delete/read is authorized + receipted
   * through the syscall table BEFORE it happens — so the ACTUAL effect is gated, not the tool's self-declared
   * permissions. A denied effect throws {@link SyscallDenied}. Absent ⇒ ungated (legacy/library default).
   */
  readonly broker?: SandboxEffectBroker;
}

/** Stable failure for direct runtime filesystem calls on a non-host-visible sandbox provider. */
export class ManagedRuntimeSandboxFilesystemUnsupportedError extends Error {
  readonly code = "filesystem_unsupported" as const;
  readonly providerKind: string;

  constructor(providerKind: string) {
    super(
      `Direct filesystem operations are unsupported for sandbox provider '${providerKind}'; use sandbox.run until provider-native filesystem primitives exist.`
    );
    this.name = "ManagedRuntimeSandboxFilesystemUnsupportedError";
    this.providerKind = providerKind;
  }
}

/** Require the runtime provider selected by the host to match the agent's declared sandbox policy. */
export function assertManagedRuntimeSandboxBinding(
  ctx: Pick<ManagedTaskExecutionContext, "task" | "spec" | "sandbox">
): void {
  const rawRequestedSandboxKind = (ctx.spec.sandboxPolicy as { readonly kind?: unknown }).kind;
  const requestedSandboxKind = typeof rawRequestedSandboxKind === "string"
    ? rawRequestedSandboxKind
    : "invalid";
  const providedSandboxKind = ctx.sandbox.kind;
  if (
    (requestedSandboxKind !== "local" && requestedSandboxKind !== "container") ||
    providedSandboxKind !== requestedSandboxKind
  ) {
    throw new ManagedAgentError(
      "sandbox_policy_mismatch",
      "Managed agent-loop execution requires the bound sandbox provider to match the declared sandbox policy.",
      {
        taskId: ctx.task.id,
        requestedSandboxKind,
        providedSandboxKind
      }
    );
  }
}

/**
 * Build a runtime `Sandbox` backed by the managed task context. `run` execs through the governed
 * managed sandbox; direct fs ops are confined to the workspace root via {@link LocalSandbox} only
 * for a provider that explicitly declares a host-visible workspace. Machine filesystem operations
 * require their own explicit capability and never dereference the workspace path on the host.
 */
export function createManagedRuntimeSandbox(
  ctx: ManagedTaskExecutionContext,
  options: ManagedRuntimeSandboxOptions = {}
): Sandbox {
  const fs = ctx.sandbox.kind === "local" || ownField(ctx.sandbox, "supportsHostWorkspaceFilesystem") === true
    ? new LocalSandbox(ctx.workspace.rootDir)
    : undefined;
  const passthrough = ownField(options, "envPassthrough") ?? [];
  const filesystemSignal = combineSignals(ownField(ctx, "signal"), ownField(options, "signal"));
  const providerFs = fs === undefined && ownField(ctx.sandbox, "supportsExecWorkspaceFilesystem") === true
    ? createExecWorkspaceFilesystem(ctx.workspace.rootDir, async command => {
        throwIfAborted(filesystemSignal);
        // This fixed transport implements the already-brokered filesystem effect. User commands still
        // take the independent exec broker below; no raw provider handle or host path is used here.
        const result = await ctx.sandbox.exec(ctx.workspace, {
          command: command.command,
          ...(ownField(command, "args") !== undefined ? { args: ownField(command, "args")! } : {}),
          ...(ownField(command, "cwd") !== undefined ? { cwd: ownField(command, "cwd")! } : {}),
          ...(ownField(command, "stdin") !== undefined ? { stdin: ownField(command, "stdin")! } : {}),
          timeoutMs: ownField(options, "defaultTimeoutMs") ?? 30_000, maxOutputBytes: command.maxOutputBytes,
          ...(filesystemSignal !== undefined ? { signal: filesystemSignal } : {})
        });
        throwIfAborted(filesystemSignal);
        return result;
      })
    : undefined;

  const localFilesystem = (): LocalSandbox | NonNullable<typeof providerFs> => {
    if (fs !== undefined) {
      return fs;
    }
    if (providerFs !== undefined) return providerFs;
    throw new ManagedRuntimeSandboxFilesystemUnsupportedError(ctx.sandbox.kind);
  };

  const withHostWorkspaceOperation = async <T>(operation: () => Promise<T>): Promise<T> => {
    const candidate = ctx.sandbox as Partial<HostWorkspaceOperationFence>;
    if (fs === undefined || typeof candidate.withHostWorkspaceOperation !== "function") {
      return operation();
    }
    return candidate.withHostWorkspaceOperation(ctx.workspace, operation);
  };

  const broker = ownField(options, "broker");
  const beginExecutedVerificationAttempt = managedRuntimeSandboxSupportsIsolatedVerification(ctx)
    ? (attemptOptions: SandboxExecutedVerificationAttemptOptions = {}): Promise<SandboxExecutedVerificationAttempt> =>
        beginManagedExecutedVerificationAttempt(ctx, options, attemptOptions)
    : undefined;
  return {
    mode: "local",
    async run(request: SandboxRunCommand): Promise<SandboxCommandResult> {
      const command = ownRunCommand(request);
      // INTERPOSITION: gate + receipt the ACTUAL command execution before it runs (deny throws SyscallDenied).
      await broker?.({ kind: "exec", detail: [command.command, ...(command.args ?? [])].join(" ") });
      const onExecOutput = ownField(options, "onExecOutput"), { onStdoutChunk, onStderrChunk } = command;
      const onOutput = onExecOutput !== undefined || onStdoutChunk !== undefined || onStderrChunk !== undefined
        ? (chunk: { stream: "stdout" | "stderr"; data: string }): void => {
            if (onExecOutput !== undefined) Reflect.apply(onExecOutput, options, [chunk.stream, chunk.data]);
            if (chunk.stream === "stdout") {
              if (onStdoutChunk !== undefined) void Reflect.apply(onStdoutChunk, request, [chunk.data]);
            } else {
              if (onStderrChunk !== undefined) void Reflect.apply(onStderrChunk, request, [chunk.data]);
            }
          }
        : undefined;
      const timeoutMs = command.timeoutMs ?? ownField(options, "defaultTimeoutMs");
      // Resolve a relative cwd against the workspace root (the command-plan executor's convention).
      const cwd = resolveManagedCommandCwd(command.cwd, ctx.workspace.rootDir);
      // Signal Delivery (P-2): thread the drive's abort signal (combined with any command-level signal)
      // into the exec so a kill/cancel terminates this command's child/container mid-flight. `ctx.signal`
      // is the per-drive cancel channel; the runtime rarely sets `command.signal`, but honor both if present.
      const execSignal = combineSignals(combineSignals(ownField(ctx, "signal"), ownField(options, "signal")), command.signal);
      const exec = await ctx.sandbox.exec(
        ctx.workspace,
        {
          command: command.command,
          ...(command.args !== undefined ? { args: [...command.args] } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(command.env !== undefined ? { env: command.env } : {}),
          ...(passthrough.length > 0 ? { envPassthrough: [...passthrough] } : {}),
          ...(command.stdin !== undefined ? { stdin: command.stdin } : {}),
          ...(ownField(options, "maxOutputBytes") !== undefined ? { maxOutputBytes: ownField(options, "maxOutputBytes")! } : {}),
          ...(execSignal !== undefined ? { signal: execSignal } : {})
        },
        onOutput
      );
      return {
        exitCode: exec.exitCode,
        stdout: exec.stdout,
        stderr: exec.stderr,
        timedOut: exec.timedOut,
        ...(exec.timedOut && timeoutMs !== undefined ? { timeoutMs } : {})
      };
    },
    // INTERPOSITION: each supported fs effect is gated + receipted before it touches disk (deny throws SyscallDenied).
    readFile: async (filePath: string) => {
      throwIfAborted(ownField(options, "signal"));
      const localFs = localFilesystem();
      await broker?.({ kind: "fs-read", detail: filePath });
      throwIfAborted(ownField(options, "signal"));
      return withHostWorkspaceOperation(() => localFs.readFile(filePath));
    },
    readFileBytes: async (filePath: string, maxBytes?: number) => {
      throwIfAborted(ownField(options, "signal"));
      const localFs = localFilesystem();
      await broker?.({ kind: "fs-read", detail: filePath });
      throwIfAborted(ownField(options, "signal"));
      return withHostWorkspaceOperation(() => localFs.readFileBytes(filePath, maxBytes));
    },
    writeFile: async (filePath: string, content: string) => {
      throwIfAborted(ownField(options, "signal"));
      const localFs = localFilesystem();
      await broker?.({ kind: "fs-write", detail: filePath });
      throwIfAborted(ownField(options, "signal"));
      return withHostWorkspaceOperation(() => localFs.writeFile(filePath, content));
    },
    writeFileBytes: async (filePath: string, content: Uint8Array) => {
      throwIfAborted(ownField(options, "signal"));
      const localFs = localFilesystem();
      await broker?.({ kind: "fs-write", detail: filePath });
      throwIfAborted(ownField(options, "signal"));
      return withHostWorkspaceOperation(() => localFs.writeFileBytes(filePath, content));
    },
    listFiles: async (dirPath: string) => {
      throwIfAborted(ownField(options, "signal"));
      const localFs = localFilesystem();
      await broker?.({ kind: "fs-read", detail: dirPath });
      throwIfAborted(ownField(options, "signal"));
      return withHostWorkspaceOperation(() => localFs.listFiles(dirPath));
    },
    deleteFile: async (filePath: string) => {
      throwIfAborted(ownField(options, "signal"));
      const localFs = localFilesystem();
      await broker?.({ kind: "fs-delete", detail: filePath });
      throwIfAborted(ownField(options, "signal"));
      return withHostWorkspaceOperation(() => localFs.deleteFile(filePath));
    },
    // Byte-preserving move/copy, only where the workspace is host-visible (the confinement is
    // LocalSandbox's: both endpoints inside the root, no symlink escape). BOTH endpoints are effects:
    // a move writes the source (it disappears) and the destination; a copy reads one and writes one.
    ...(fs !== undefined
      ? {
          moveFile: async (from: string, to: string, moveOptions?: SandboxMoveOptions) => {
            throwIfAborted(ownField(options, "signal"));
            await broker?.({ kind: "fs-write", detail: from });
            await broker?.({ kind: "fs-write", detail: to });
            throwIfAborted(ownField(options, "signal"));
            return withHostWorkspaceOperation(() => fs.moveFile(from, to, moveOptions));
          },
          copyFile: async (from: string, to: string, copyOptions?: SandboxMoveOptions) => {
            throwIfAborted(ownField(options, "signal"));
            await broker?.({ kind: "fs-read", detail: from });
            await broker?.({ kind: "fs-write", detail: to });
            throwIfAborted(ownField(options, "signal"));
            return withHostWorkspaceOperation(() => fs.copyFile(from, to, copyOptions));
          }
        }
      : {}),
    ...(beginExecutedVerificationAttempt !== undefined ? { beginExecutedVerificationAttempt } : {})
  };
}

/** Optional concrete-provider fence for host-visible bind sources. */
interface HostWorkspaceOperationFence {
  withHostWorkspaceOperation<T>(workspace: SandboxWorkspace, operation: () => Promise<T>): Promise<T>;
}

/** Open only a provider-owned verifier transaction; a host copy alone is never an acceptable fallback. */
async function beginManagedExecutedVerificationAttempt(
  ctx: ManagedTaskExecutionContext,
  runtimeOptions: ManagedRuntimeSandboxOptions,
  attemptOptions: SandboxExecutedVerificationAttemptOptions
): Promise<SandboxExecutedVerificationAttempt> {
  if (ctx.sandbox.kind !== "container" || !supportsIsolatedVerificationAttempts(ctx.sandbox)) {
    throw new Error("Managed sandbox provider does not support isolated verification attempts.");
  }
  const signal = combineSignals(combineSignals(ownField(ctx, "signal"), ownField(runtimeOptions, "signal")), ownField(attemptOptions, "signal"));
  throwIfAborted(signal);
  const attempt = await ctx.sandbox.beginIsolatedVerificationAttempt(ctx.workspace, {
    ...(signal !== undefined ? { signal } : {})
  });
  try {
    if (attempt.workspaceRoot !== "/workspace") {
      throw new Error("Isolated verifier provider did not expose the required /workspace mount.");
    }
    if (!hasIsolatedVerifierFilesystem(attempt)) {
      throw new Error("Isolated verifier provider did not expose container-scoped filesystem primitives.");
    }
    throwIfAborted(signal);
    if (await verifierRootsMatch(attempt.workspace.rootDir, ctx.workspace.rootDir)) {
      throw new Error("Isolated verifier provider returned the solver workspace instead of a disposable clone.");
    }
    // A cancellation that races successful staging must not leak a now-unreachable clone.
    throwIfAborted(signal);
  } catch (error) {
    await throwAfterAttemptCleanup(error, () => attempt.dispose());
  }

  const lifecycle = new ManagedVerifierAttemptLifecycle();
  let disposePromise: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    if (disposePromise !== undefined) return disposePromise;
    lifecycle.beginDisposal();
    const pending = (async () => {
      await lifecycle.waitForOperations();
      await attempt.dispose();
      lifecycle.completeDisposal();
    })();
    disposePromise = pending.then(
      () => undefined,
      (error: unknown) => {
        disposePromise = undefined;
        throw error;
      }
    );
    return disposePromise;
  };
  return {
    sandbox: createIsolatedVerifierSandbox(attempt, lifecycle, {
      ...(ownField(runtimeOptions, "defaultTimeoutMs") !== undefined ? { defaultTimeoutMs: ownField(runtimeOptions, "defaultTimeoutMs")! } : {}),
      ...(ownField(runtimeOptions, "maxOutputBytes") !== undefined ? { maxOutputBytes: ownField(runtimeOptions, "maxOutputBytes")! } : {}),
      ...(signal !== undefined ? { signal } : {})
    }),
    workspaceRoot: attempt.workspaceRoot,
    dispose
  };
}

function createIsolatedVerifierSandbox(
  attempt: SandboxIsolatedVerificationAttempt,
  lifecycle: ManagedVerifierAttemptLifecycle,
  options: Pick<ManagedRuntimeSandboxOptions, "defaultTimeoutMs" | "maxOutputBytes" | "signal">
): Sandbox {
  const withOperation = async <T>(operation: () => Promise<T>): Promise<T> => {
    const release = lifecycle.beginOperation();
    try {
      return await operation();
    } finally {
      release();
    }
  };
  return {
    mode: "local",
    run: (request) => withOperation(async () => {
      throwIfAborted(ownField(options, "signal"));
      const command = ownRunCommand(request), timeoutMs = command.timeoutMs ?? ownField(options, "defaultTimeoutMs");
      const signal = combineSignals(ownField(options, "signal"), command.signal);
      const result = await attempt.exec({
        command: command.command,
        ...(command.args !== undefined ? { args: [...command.args] } : {}),
        cwd: verifierCommandCwd(command.cwd, attempt.workspaceRoot),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(command.env !== undefined ? { env: command.env } : {}),
        ...(command.stdin !== undefined ? { stdin: command.stdin } : {}),
        ...(ownField(options, "maxOutputBytes") !== undefined ? { maxOutputBytes: ownField(options, "maxOutputBytes")! } : {}),
        ...(signal !== undefined ? { signal } : {})
      });
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
        ...(result.timedOut && timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(result.cancelled === true ? { cancelled: true } : {})
      };
    }),
    readFile: (filePath) => withOperation(async () => {
      throwIfAborted(ownField(options, "signal"));
      return attempt.readFile(verifierFilesystemPath(filePath, attempt.workspaceRoot));
    }),
    writeFile: (filePath, content) => withOperation(async () => {
      throwIfAborted(ownField(options, "signal"));
      return attempt.writeFile(verifierFilesystemPath(filePath, attempt.workspaceRoot), content);
    }),
    listFiles: (dirPath) => withOperation(async () => {
      throwIfAborted(ownField(options, "signal"));
      return [...await attempt.listFiles(verifierFilesystemPath(dirPath, attempt.workspaceRoot))];
    }),
    deleteFile: (filePath) => withOperation(async () => {
      throwIfAborted(ownField(options, "signal"));
      return attempt.deleteFile(verifierFilesystemPath(filePath, attempt.workspaceRoot));
    })
  };
}

/** One lifecycle fence for command and host-visible clone filesystem operations. */
class ManagedVerifierAttemptLifecycle {
  private acceptingOperations = true;
  private disposed = false;
  private activeOperations = 0;
  private readonly idleWaiters = new Set<() => void>();

  beginOperation(): () => void {
    if (!this.acceptingOperations) {
      throw new Error(this.disposed
        ? "Isolated verification attempt is disposed."
        : "Isolated verification attempt disposal is in progress.");
    }
    this.activeOperations += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeOperations -= 1;
      if (this.activeOperations !== 0) return;
      const waiters = [...this.idleWaiters];
      this.idleWaiters.clear();
      for (const resolve of waiters) resolve();
    };
  }

  beginDisposal(): void {
    this.acceptingOperations = false;
  }

  waitForOperations(): Promise<void> {
    if (this.activeOperations === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.add(resolve));
  }

  completeDisposal(): void {
    this.disposed = true;
  }
}

/** Convert verifier-visible paths only; source host paths and `..` escapes are refused before the provider sees them. */
function verifierWorkspaceRelative(inputPath: string | undefined, workspaceRoot: string): string {
  if (inputPath === undefined) return ".";
  const resolved = path.posix.isAbsolute(inputPath)
    ? path.posix.normalize(inputPath)
    : path.posix.resolve(workspaceRoot, inputPath);
  const relative = path.posix.relative(workspaceRoot, resolved);
  if (relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative)) {
    throw new Error(`Verifier path escapes ${workspaceRoot}: ${inputPath}`);
  }
  return relative.length === 0 ? "." : relative;
}

function verifierCommandCwd(inputPath: string | undefined, workspaceRoot: string): string {
  const relative = verifierWorkspaceRelative(inputPath, workspaceRoot);
  return relative === "." ? workspaceRoot : path.posix.join(workspaceRoot, relative);
}

function verifierFilesystemPath(inputPath: string, workspaceRoot: string): string {
  return verifierCommandCwd(inputPath, workspaceRoot);
}

/** Never downgrade an isolated verifier to host clone access when a provider implementation is incomplete. */
function hasIsolatedVerifierFilesystem(
  attempt: SandboxIsolatedVerificationAttempt
): attempt is SandboxIsolatedVerificationAttempt {
  const candidate = attempt as Partial<SandboxIsolatedVerificationAttempt>;
  return (
    typeof candidate.readFile === "function" &&
    typeof candidate.writeFile === "function" &&
    typeof candidate.listFiles === "function" &&
    typeof candidate.deleteFile === "function"
  );
}

/** A differently spelled symlink to the solver workspace is still an in-place verifier and is refused. */
async function verifierRootsMatch(left: string, right: string): Promise<boolean> {
  const [leftRoot, rightRoot] = await Promise.all([
    realpath(path.resolve(left)),
    realpath(path.resolve(right))
  ]);
  return leftRoot === rightRoot;
}

async function throwAfterAttemptCleanup(primaryError: unknown, cleanup: () => Promise<void>): Promise<never> {
  try {
    await cleanup();
  } catch (cleanupError) {
    throw new AggregateError(
      [primaryError, cleanupError],
      "Isolated verifier staging failed and its disposable workspace could not be cleaned up."
    );
  }
  throw primaryError;
}

function resolveManagedCommandCwd(
  cwd: string | undefined,
  workspaceRoot: string
): string | undefined {
  if (cwd === undefined) {
    return undefined;
  }
  if (!path.isAbsolute(cwd)) {
    return path.join(workspaceRoot, cwd);
  }
  return cwd;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return;
  const reason = signal.reason;
  const error = new Error(
    reason instanceof Error
      ? reason.message
      : typeof reason === "string"
        ? reason
        : "Sandbox operation aborted."
  );
  error.name = "AbortError";
  throw error;
}

/** Combine the per-drive cancel signal with an optional command-level signal (either aborting cancels). */
function combineSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (a === undefined) {
    return b;
  }
  if (b === undefined) {
    return a;
  }
  // Node 20+/modern runtimes provide AbortSignal.any; fall back to the drive signal if unavailable.
  const anyFn = (AbortSignal as unknown as { any?: (signals: readonly AbortSignal[]) => AbortSignal }).any;
  return typeof anyFn === "function" ? anyFn([a, b]) : a;
}

// PPOLL-SANDBOX: the command request, the options and the provider's capability flags are read as the caller set them
// (sandbox-request.ts). Imports are hoisted; they sit here so the change leaves every earlier line where it was.
import { ownField } from "../../../own-fields.js";
import { ownRunCommand } from "../../../sandbox-request.js";
