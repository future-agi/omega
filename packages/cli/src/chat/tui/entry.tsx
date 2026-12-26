import { createTuiExitLines } from "./exit-epilogue.js";
import { writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { render } from "ink";
import { stopStartupProgress } from "../../startup-progress.js"; import { isReaderGone, leaveExitToShutdown } from "../../broken-pipe.js";
import { createElement } from "react";
import { ChatApp, type ChatAppProps } from "./App.js";
import { TuiCrashBoundary } from "./components/TuiCrashBoundary.js";
import { getTelemetryClient, reportUnhandledRejection } from "../../telemetry/index.js";
import { formatChatClosedByCrash, formatTuiBackgroundError, formatTuiRenderCrash, namesResumeCommand } from "./turn-error-copy.js";
import {
  createLiveTuiController,
  TUI_TERMINAL_BENCH_RUNTIME_LIMITS_WITNESS_ENV,
  type LiveControllerLifecycleEvent,
} from "./live-controller.js";
import {
  createManagedTuiController,
  createManagedTuiUnavailableController,
  type ManagedTuiClient
} from "./managed-controller.js";
import {
  MANAGED_TUI_AUTH_CONFIGURATION_REQUIRED_MESSAGE,
  readManagedTuiBearer
} from "./managed-admission.js";
import { createDemoTuiController, DEMO_STATUS_LABEL } from "./mock-controller.js";
import { createWorkspaceTuiController, resolveWorkspaceTuiControllerSelection } from "./workspace-controller.js";
import { currentGitBranchAsync } from "../git-branch.js";
import { loadChatConfig, augmentArgsWithConfig } from "../config.js";
import { withConfiguredChatStateDirectory } from "../state-directory.js";
import { readOnboardingDismissal } from "../onboarding-persistence.js";
import { ensureWorkspaceOmegaDirGitignore } from "../omega-dir-gitignore.js";
import {
  buildTrustCeremony,
  directoryTrustAllowsRelaxations,
  resolveGitRootAsync,
} from "../directory-trust.js";
import { applyDirectoryTrustArgv, trustCeremonyNeededAfterArgv } from "../directory-trust-argv.js";
import { ciEnvironment } from "../ci-environment.js";
import { detectProviders } from "../onboarding-wizard.js";
import { requestIdeBridgeApproval } from "../../ide-command.js";
import { vendorForBackend } from "../../connect/backend.js";
import { fileTuiPreferencesStore, tuiPreferencesFilePath } from "./preferences.js";
import { chatLaunchWorkspaceRoot } from "../workspace-root.js";
import {
  nodeTerminalBackgroundIo,
  persistTerminalBackgroundProfile,
  registeredTerminalBackground, resolveTerminalBackground, shouldQueryTerminalBackground,
  terminalProfileKey,
} from "./terminal-background.js";
import { DEFAULT_TUI_THEME_NAME, resolveTuiTheme, setAutoThemeBackground } from "./theme.js";
import { configureInstalledThemes } from "./themes.js";
import { consumeKeyboardEnhanceRestore, KEYBOARD_ENHANCE_DISABLE } from "./terminal-input.js";
import { loadTuiLaunchPrerequisites } from "./startup-prerequisites.js";
import type { ChatCommandIo, ChatConfirmRequest } from "../types.js";
import type { ChatTuiController, TuiStatus } from "./types.js";
import { TERMINAL_BENCH_RELEASE_GATE_ENV } from "../../terminal-bench-release-policy.js";
import {
  TUI_RELEASE_STARTUP_DIAGNOSTIC_KIND,
  TUI_RELEASE_STARTUP_DIAGNOSTIC_SUFFIX,
  TUI_RELEASE_TURN_DIAGNOSTIC_KIND,
  TUI_RELEASE_TURN_DIAGNOSTIC_SUFFIX,
} from "./release-runtime-evidence.js";

export {
  TUI_RELEASE_STARTUP_DIAGNOSTIC_KIND as TUI_TERMINAL_BENCH_STARTUP_DIAGNOSTIC_KIND,
  TUI_RELEASE_STARTUP_DIAGNOSTIC_SUFFIX as TUI_TERMINAL_BENCH_STARTUP_DIAGNOSTIC_SUFFIX,
  TUI_RELEASE_TURN_DIAGNOSTIC_KIND as TUI_TERMINAL_BENCH_TURN_DIAGNOSTIC_KIND,
  TUI_RELEASE_TURN_DIAGNOSTIC_SUFFIX as TUI_TERMINAL_BENCH_TURN_DIAGNOSTIC_SUFFIX,
};

export const TUI_SIM_LIFECYCLE_DIAGNOSTIC_ENV = "TUI_SIM_LIFECYCLE_DIAGNOSTIC_PATH" as const;
export const TUI_SIM_LIFECYCLE_DIAGNOSTIC_KIND = "omega-tui-simulation-lifecycle-diagnostic/v0" as const;

/** Persist the controller's already-redacted failure cause for a local PTY simulation. */
export function createTuiSimulationLifecycleObserver(
  env: NodeJS.ProcessEnv,
): ((event: LiveControllerLifecycleEvent) => void) | undefined {
  const target = env[TUI_SIM_LIFECYCLE_DIAGNOSTIC_ENV]?.trim();
  if (target === undefined || target.length === 0 || !path.isAbsolute(target)) return undefined;
  return (event) => {
    if (event.stage !== "startup.error" && event.stage !== "turn.error") return;
    try {
      writeFileSync(target, `${JSON.stringify({
        kind: TUI_SIM_LIFECYCLE_DIAGNOSTIC_KIND,
        stage: event.stage,
        detail: event.detail ?? "TUI failed without a diagnostic detail.",
      })}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
    } catch {
      // The first redacted failure owns the immutable diagnostic.
    }
  };
}

/** Persist only the already-redacted controller cause, outside the model workspace. */
export function createTerminalBenchReleaseLifecycleObserver(
  env: NodeJS.ProcessEnv,
): ((event: LiveControllerLifecycleEvent) => void) | undefined {
  if (env[TERMINAL_BENCH_RELEASE_GATE_ENV] !== "1") return undefined;
  const runtimeWitness = env[TUI_TERMINAL_BENCH_RUNTIME_LIMITS_WITNESS_ENV]?.trim();
  if (runtimeWitness === undefined || runtimeWitness.length === 0 || !path.isAbsolute(runtimeWitness)) {
    return undefined;
  }
  return (event) => {
    const diagnostic = event.stage === "startup.error"
      ? {
          path: `${runtimeWitness}${TUI_RELEASE_STARTUP_DIAGNOSTIC_SUFFIX}`,
          kind: TUI_RELEASE_STARTUP_DIAGNOSTIC_KIND,
          fallback: "TUI startup failed without a diagnostic detail.",
        }
      : event.stage === "turn.error"
        ? {
            path: `${runtimeWitness}${TUI_RELEASE_TURN_DIAGNOSTIC_SUFFIX}`,
            kind: TUI_RELEASE_TURN_DIAGNOSTIC_KIND,
            fallback: "TUI turn failed without a diagnostic detail.",
          }
        : undefined;
    if (diagnostic === undefined) return;
    writeFileSync(diagnostic.path, `${JSON.stringify({
      kind: diagnostic.kind,
      stage: event.stage,
      detail: event.detail ?? diagnostic.fallback,
    })}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
  };
}

export interface ManagedTuiDaemonConfig {
  readonly baseUrl: string;
}

/** Match the desktop daemon policy: local development may use HTTP, but remote managed traffic is HTTPS-only. */
export function isManagedTuiLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  if (normalized === "localhost" || normalized === "::1" || normalized === "[::1]") return true;

  const octets = normalized.split(".");
  return octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

/** Reject syntax which WHATWG URL would silently normalize from a path/query into an origin. */
function hasExactManagedTuiOriginSyntax(value: string): boolean {
  const scheme = /^https?:\/\//iu.exec(value);
  if (scheme === null) return false;
  const remainder = value.slice(scheme[0].length);
  const suffixIndex = remainder.search(/[/?#\\]/u);
  const suffix = suffixIndex < 0 ? "" : remainder.slice(suffixIndex);
  return suffix === "" || suffix === "/";
}

/** Canonicalize the configured managed origin without accepting credentials, paths, or insecure remote HTTP. */
export function normalizeManagedTuiDaemonUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (value === undefined || value.length === 0 || !hasExactManagedTuiOriginSyntax(value)) return undefined;
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.hostname ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.pathname !== "/" ||
      url.search.length > 0 ||
      url.hash.length > 0 ||
      url.origin === "null" ||
      (url.protocol === "http:" && !isManagedTuiLoopbackHostname(url.hostname))
    ) {
      return undefined;
    }
    return url.origin;
  } catch {
    return undefined;
  }
}

function configuredManagedTuiDaemonUrl(env: NodeJS.ProcessEnv): string | undefined {
  return env.OMEGA_DAEMON_URL ?? env.OMEGA_MANAGED_DAEMON_URL ?? env.OMEGA_BASE_URL;
}

/** A configured managed URL remains authoritative even when invalid, preventing silent local execution. */
export function hasManagedTuiDaemonConfiguration(args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  const configuredUrl = configuredManagedTuiDaemonUrl(env);
  return !args.includes("--local") &&
    !args.includes("--in-process") &&
    configuredUrl !== undefined &&
    configuredUrl.trim().length > 0;
}

/** Whether the chat runs in this process. Only then its controller checks the start, and shows what that finds. */
export function isChatRunHere(args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  if (hasManagedTuiDaemonConfiguration(args, env)) return false;
  try {
    return resolveWorkspaceTuiControllerSelection(args, env) === undefined;
  } catch {
    return false; // the full screen says what is wrong with the flags
  }
}

/**
 * Managed transport is automatic only for an explicitly configured daemon. `--local`/`--in-process`
 * remain an intentional escape hatch to the existing in-process controller.
 */
export function resolveManagedTuiDaemon(
  args: readonly string[],
  env: NodeJS.ProcessEnv
): ManagedTuiDaemonConfig | undefined {
  if (!hasManagedTuiDaemonConfiguration(args, env)) return undefined;
  const baseUrl = normalizeManagedTuiDaemonUrl(configuredManagedTuiDaemonUrl(env));
  if (baseUrl === undefined) return undefined;
  assertLocalOnlyUrl(baseUrl, "A remote Omega server", env);
  return { baseUrl };
}

/** A bounded availability probe avoids replacing the proven local controller with a dead configured endpoint. */
export async function isManagedTuiDaemonAvailable(
  config: ManagedTuiDaemonConfig,
  fetchImpl: typeof fetch | undefined = globalThis.fetch
): Promise<boolean> {
  if (typeof fetchImpl !== "function") return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 750);
  try {
    const response = await fetchImpl(`${config.baseUrl}/healthz`, { signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

type OmegaSdkModule = {
  readonly OmegaClient: new (options: { readonly baseUrl: string; readonly bearer?: string; readonly fetch?: typeof fetch }) => ManagedTuiClient;
};

/**
 * Keep the SDK dynamically loaded so an unconfigured/local TUI does not need to load the managed client.
 * The explicit managed bearer is never added to args, messages, URLs, or persistent state.
 */
export async function createManagedTuiSdkClient(
  config: ManagedTuiDaemonConfig,
  bearer: string
): Promise<ManagedTuiClient> {
  const sdk = await import("@omega/managed-client") as unknown as OmegaSdkModule;
  return new sdk.OmegaClient({ baseUrl: config.baseUrl, bearer, fetch: localOnlyFetch(globalThis.fetch, "A remote Omega server") });
}

export interface ManagedTuiClientGateOptions {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly createClient?: (
    config: ManagedTuiDaemonConfig,
    bearer: string
  ) => Promise<ManagedTuiClient>;
}

/** Construct the typed client only after explicit credentials and endpoint health are both established. */
export async function createManagedTuiClientForHealthyEndpoint(
  config: ManagedTuiDaemonConfig | undefined,
  bearer: string | undefined,
  options: ManagedTuiClientGateOptions = {}
): Promise<ManagedTuiClient | undefined> {
  if (config === undefined || bearer === undefined) return undefined;
  if (!await isManagedTuiDaemonAvailable(config, options.fetchImpl)) return undefined;
  try {
    return await (options.createClient ?? createManagedTuiSdkClient)(config, bearer);
  } catch {
    return undefined;
  }
}

type TuiTerminationSignal = "SIGTERM" | "SIGHUP" | "disconnect";
/** The termination signals plus `exit`, which Node also emits after an uncaught exception. */
type TuiLifecycleEvent = TuiTerminationSignal | "exit";

interface TuiLifecycleProcess {
  on(event: TuiLifecycleEvent, listener: () => void): unknown; once(event: TuiLifecycleEvent, listener: () => void): unknown;
  removeListener(event: TuiLifecycleEvent, listener: () => void): unknown;
}

/**
 * Input modes the live TUI turns on: SGR mouse reporting, enhanced keyboard reporting (Kitty CSI-u
 * + xterm modifyOtherKeys), and bracketed paste, and the wrapping a cut frame left off. Restored synchronously on signal/crash because
 * React cleanups do not run there.
 */
export const TUI_INPUT_MODES_RESTORE = `\x1b[?7h\x1b[?1006l\x1b[?1000l${KEYBOARD_ENHANCE_DISABLE}\x1b[?2004l`;

interface TuiLifecycleOutput {
  write(value: string): unknown;
  /** Present on a real stdout; absent on the fake outputs the lifecycle tests pass. */
  readonly fd?: number; readonly writableLength?: number;
}

/**
 * Write a terminal-restoring escape sequence so that nothing can swallow it (GATE-CT-007).
 *
 * `stream.write` appends to the stream's own JS-side queue. During teardown that queue can already
 * hold a frame Ink could not flush — the TUI runs stdout non-blocking on purpose — and the
 * `process.exit` that ends a signal path discards the whole queue, restore sequence included.
 *
 * A direct `writeSync` to the file descriptor goes to the kernel ahead of anything still queued in
 * userspace, which is exactly right here: the queued frame belongs to a UI that is going away, and
 * the terminal has to come back either way. Falls back to the stream when there is no descriptor to
 * write to, which is the case for the fake outputs in tests.
 */
function writeTerminalRestore(output: TuiLifecycleOutput, sequence: string): void {
  const fd = output.fd;
  if (typeof fd === "number") {
    try {
      writeSync(fd, sequence);
      return;
    } catch { /* EIO/EBADF: the terminal is already gone, and the stream will not do better */ }
  }
  try { output.write(sequence); } catch { /* stdout may already be gone */ }
}

interface TuiLifecycleInput {
  setRawMode?(mode: boolean): unknown;
  pause?(): unknown; readonly isTTY?: boolean; on?: NodeJS.ReadStream["on"]; removeListener?: NodeJS.ReadStream["removeListener"];
}

export const TUI_SHUTDOWN_TIMEOUT_MS = 1_500; /** `/restart` comes back to this chat, so its saving is waited for. */ export const RESTART_SHUTDOWN_TIMEOUT_MS = 10_000;

/**
 * Keep the TUI event loop readable while Ink floods the PTY. A blocking stdout write during a live
 * society/stream turn prevents stdin (`/exit`) and JS timers from running, so busy-exit needed SIGTERM.
 * Best-effort: the public `setBlocking` is missing on some Node TTY streams; the libuv handle is not.
 */
export function setTuiStdoutNonBlocking(stream: object = process.stdout): boolean {
  return setTuiStdoutBlockingMode(stream, false);
}

/**
 * The symmetric counterpart, for the teardown path (GATE-CT-007).
 *
 * Non-blocking stdout is right while the TUI is live and wrong the instant it is exiting. On a
 * non-blocking fd a `write` that does not fit is QUEUED, and `process.exit` discards whatever is
 * still queued — so the alternate-screen restore could be written, accepted, and never reach the
 * terminal. That left the operator's terminal in the alternate screen after a plain `kill`:
 * scrollback hidden, shell prompt painting into a buffer that is about to vanish.
 *
 * Nothing about responsiveness matters once teardown has started, so the stream goes back to
 * blocking and the restore sequence is written synchronously. It is eight bytes to a terminal that
 * is by definition still being read, and every call site keeps its try/catch for the case where the
 * far end is already gone.
 */
export function setTuiStdoutBlocking(stream: object = process.stdout): boolean {
  return setTuiStdoutBlockingMode(stream, true);
}

/** Best-effort: the public `setBlocking` is missing on some Node TTY streams; the libuv handle is not. */
function setTuiStdoutBlockingMode(stream: object, blocking: boolean): boolean {
  try {
    const handle = (stream as { _handle?: { setBlocking?: (blocking: boolean) => void } })._handle;
    const setBlocking = handle?.setBlocking;
    if (typeof setBlocking !== "function") {
      return false;
    }
    setBlocking.call(handle, blocking);
    return true;
  } catch {
    return false;
  }
}

function awaitBounded(promise: Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve();
    };
    timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    void promise.then(finish, finish);
  });
}

export interface TuiLifecycleCleanupOptions {
  readonly controller: Pick<ChatTuiController, "stop" | "shutdown">;
  readonly output: TuiLifecycleOutput;
  readonly input: TuiLifecycleInput;
  readonly alternateScreen: boolean;
  /** Stop Ink while it still owns the alternate screen, before restoring the shell. */
  readonly freezeRenderer?: () => void;
  /** Print terminal-owned output after restoration, never through a live Ink renderer. */
  readonly afterRestore?: () => void; /** The last thing before the process ends, after the bounded shutdown when there is time for one. */ readonly beforeExit?: () => void; /** The saves that still run, or undefined. A slow disk gets more time for them than other shutdown work. */ readonly runningSaves?: () => Promise<void> | undefined; /** Called when the exit waits longer for them. */ readonly onSaveWait?: () => void;
  /** Also disable mouse reporting and bracketed paste ({@link TUI_INPUT_MODES_RESTORE}); set on a real TTY. */
  readonly restoreInputModes?: boolean; readonly restoreKeyboardEnhance?: () => boolean;
  readonly process?: TuiLifecycleProcess;
  /** Test seam; production exits after terminal cleanup has completed. */
  readonly terminate?: (code: number) => void;
  /** Signal handlers wait only this long for background teardown before process termination. Asked once teardown has started. */
  readonly shutdownTimeoutMs?: number | (() => number | undefined); /** Called at the end of that wait. */ readonly beforeTerminate?: () => void;
}

export interface TuiLifecycleCleanup {
  cleanup(): void;
  /** Await controller-owned async cleanup after `cleanup()` has restored the terminal. */
  shutdown(): Promise<void>;
  dispose(): void;
  /**
   * `/exit` and signal paths: restore the terminal, bound shutdown, then terminate the process so a
   * model socket that ignores abort cannot pin the event loop.
   */
  exitProcess(code?: number): number; // returns `code`, or 1 once the UI has crashed
}

/**
 * Restore terminal ownership exactly once. This runs before signal termination because Node does not run a
 * surrounding `finally` after `process.exit`; IPC `disconnect` covers parent loss for spawned PTTY harnesses.
 */
export function installTuiLifecycleCleanup(options: TuiLifecycleCleanupOptions): TuiLifecycleCleanup {
  const processRef = options.process ?? process;
  let cleaned = false;
  let terminating = false;
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise !== undefined) return shutdownPromise;
    try {
      shutdownPromise = Promise.resolve(options.controller.shutdown?.()).then(
        () => undefined,
        () => undefined
      );
    } catch {
      shutdownPromise = Promise.resolve();
    }
    return shutdownPromise;
  };
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    // The final Ink flush must also use blocking output, while the alternate screen is still owned.
    try { setTuiStdoutBlocking(options.output); } catch { /* not a TTY, or already detached */ }
    try { options.freezeRenderer?.(); } catch { /* restoration must survive a renderer failure */ }
    // Restore the terminal before synchronous controller teardown. A worktree removal can involve
    // git filesystem work; a signal must never leave the operator in raw/alternate-screen mode.
    try { options.input.setRawMode?.(false); } catch { /* stdin may already be detached */ }
    try { options.input.pause?.(); } catch { /* detached IPC/stdin is best-effort */ }
    // GATE-CT-007 — BEFORE the restore write, not after. The live TUI runs stdout non-blocking so a
    // PTY flood cannot stall stdin and timers; on a non-blocking fd a write that does not fit is
    // queued, and the `process.exit` at the end of `terminate` throws the queue away. That is how a
    // SIGTERM/SIGHUP could leave the terminal in the alternate screen: the sequence was written and
    // silently discarded. Blocking again makes this write land before anything can exit.
    const restore = `${options.restoreInputModes === true ? ((options.restoreKeyboardEnhance?.() ?? true) ? TUI_INPUT_MODES_RESTORE : "\x1b[?7h\x1b[?1006l\x1b[?1000l\x1b[?2004l") : ""}${options.alternateScreen ? "\x1b[?1049l" : ""}`;
    if (restore.length > 0) {
      writeTerminalRestore(options.output, restore);
    }
    try { options.controller.stop(); } catch { /* terminal restoration still takes priority */ }
    try { options.afterRestore?.(); } catch { /* a detached terminal must not prevent shutdown */ }
    void shutdown();
  };
  const lastWords = (): void => { try { options.beforeExit?.(); } catch { /* the terminal may already be gone */ } };
  const onExit = (): void => { cleanup(); lastWords(); };
  const dispose = (): void => {
    for (const [signal, listener] of Object.entries(listeners) as Array<[TuiTerminationSignal, () => void]>) {
      processRef.removeListener(signal, listener);
    }
    processRef.removeListener("exit", onExit); stopWatchingInput(); endOnClosedTerminal(undefined);
  };
  const terminate = (code: number): void => {
    if (terminating) return;
    terminating = true; leaveExitToShutdown(); if (options.output.writableLength) { void awaitBounded(lastFrameWritten(options.output), typeof options.shutdownTimeoutMs === "number" ? options.shutdownTimeoutMs : TUI_SHUTDOWN_TIMEOUT_MS).then(() => { leave(code); }); return; } leave(code);
  }; const leave = (code: number): void => { cleanup();
    const requestedTimeout = (typeof options.shutdownTimeoutMs === "function" ? options.shutdownTimeoutMs() : options.shutdownTimeoutMs) ?? (pendingChatRelaunch()?.restart !== undefined ? RESTART_SHUTDOWN_TIMEOUT_MS : TUI_SHUTDOWN_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(requestedTimeout) ? Math.max(0, requestedTimeout) : TUI_SHUTDOWN_TIMEOUT_MS;
    const boundMs = pendingChatRelaunch() === undefined ? timeoutMs : Math.max(timeoutMs, RELAUNCH_SHUTDOWN_TIMEOUT_MS);
    void awaitBounded(shutdown(), boundMs).then(() => waitForSaves(code, RESTART_SHUTDOWN_TIMEOUT_MS - boundMs)).then(() => {
      dispose(); try { options.beforeTerminate?.(); } catch { /* the process ends all the same */ } lastWords(); if (options.output.writableLength && !options.alternateScreen) writeTerminalRestore(options.output, "\r\n\x1b[J"); // the rest is dropped, so the shell's prompt would stand behind half a line
      (options.terminate ?? ((exitCode: number) => process.exit(exitCode === 0 ? relaunchChatAfterTuiExit() ?? exitCode : exitCode)))(code); // /cd restarts the chat in its new folder
    });
  };
  /** The chat is gone from the screen by now, so the person is told what the shell waits for; a hang-up has no reader. */
  const waitForSaves = (code: number, limitMs: number): Promise<void> | undefined => {
    const saves = limitMs > 0 ? options.runningSaves?.() : undefined;
    if (saves === undefined) return undefined;
    if (code !== 129) try { options.onSaveWait?.(); } catch { /* the terminal may be gone */ }
    return awaitBounded(saves, limitMs);
  };
  const listeners: Readonly<Record<TuiTerminationSignal, () => void>> = {
    SIGTERM: () => terminate(143),
    SIGHUP: () => terminate(129),
    disconnect: () => terminate(1)
  };
  for (const [signal, listener] of Object.entries(listeners) as Array<[TuiTerminationSignal, () => void]>) {
    processRef.on(signal, listener); // `once` is gone before the next listener runs, and Ink's exit hook then kills the process mid-save
  }
  // An uncaught exception skips every signal path but still emits `exit`; only synchronous work
  // runs there, which is exactly what the terminal restore is.
  processRef.once("exit", onExit); const stopWatchingInput = whenTerminalIsGone(options.input, listeners.SIGHUP); endOnClosedTerminal(listeners.SIGHUP); // a failed write can come before the signal, and more follow it
  return {
    cleanup,
    shutdown,
    dispose,
    exitProcess: (code: number = 0) => { terminate(code); return code; },
  };
}

interface TuiRejectionProcess {
  on(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
  removeListener(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
}

/**
 * A floating promise (an un-.catch'ed dynamic import, a fire-and-forget login flow) rejects AFTER its
 * caller moved on. Node's default answers with a hard crash dump mid-frame; the TUI answers with one
 * legible redacted line instead (same copy as a render crash) and keeps the session alive. Installed
 * for the life of the TUI only; the returned disposer restores the process's prior behavior on exit.
 */
export function installTuiUnhandledRejectionHandler(
  processRef: TuiRejectionProcess = process,
  write: (line: string) => void = (line) => { process.stderr.write(line); }, report: (reason: unknown) => void = reportUnhandledRejection,
): () => void {
  const listener = (reason: unknown): void => { report(reason);
    try {
      write(`${formatTuiBackgroundError(reason)}\n`);
    } catch {
      // The fallback reporter must never become the next unhandled failure.
    }
  };
  processRef.on("unhandledRejection", listener);
  return () => processRef.removeListener("unhandledRejection", listener);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  const value = i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  return value !== undefined && value.trim().length > 0 && !value.startsWith("-")
    ? value
    : undefined;
}

/**
 * Resolve the TUI's workspace root the SAME way line-mode does: an explicit `io.workspace`, else the
 * `--workspace <dir>` CLI arg, else the process cwd. Pure + exported so the flag wiring is tested without
 * mounting Ink. (Before this, the TUI ignored `--workspace` and silently used cwd — QA-confirmed.)
 */
export function resolveTuiWorkspaceRoot(args: readonly string[], workspace?: string): string {
  return chatLaunchWorkspaceRoot(args, workspace);
}

/**
 * Whether to open onboarding on launch. Explicit `--onboarding`/`--getstarted` always do. An explicit
 * `--backend` is also authoritative: the operator asked for a concrete route, so startup goes directly to
 * that route and lets its normal credential/error surface handle an unavailable provider. `--model` alone
 * only refines a route; it must not bypass onboarding when no backend/provider route was resolved. Otherwise
 * FIRST-RUN (no project `setup.completedAt`) auto-onboards even when an API key already exists, so a brand-new
 * `omega chat` greets the user with setup. A saved route that is ready, or a resumed session, is not a first run.
 * A missing provider credential also opens onboarding to avoid an unusable echo prompt.
 * `--demo`/`--no-onboarding` suppress it. W1-11 — a DECLINE sticks: leaving the wizard without finishing persists
 * `setup.dismissedAt`, and a dismissed setup never auto-opens again (the welcome hint still points
 * at /getstarted). Pure + exported for tests.
 */
export function shouldOnboard(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  demo: boolean,
  setupCompleted: boolean,
  setupDismissed = false,
  remoteWorkspace = false,
  globalCredentialStored = false,
  savedRoute?: { readonly backend?: string; readonly model?: string },
): boolean {
  if (args.includes("--onboarding") || args.includes("--getstarted")) { return true; }
  if (remoteWorkspace) { return false; }
  if (demo || args.includes("--no-onboarding")) { return false; }
  if (setupDismissed) { return false; }
  if (valueAfter(args, "--backend") !== undefined) { return false; }
  // GLOBAL FAST-PATH (owner request): a deliberate prior login lives machine-wide in
  // ~/.omega/connect.json, but `setup.completedAt` is PER-PROJECT — so a user who already connected a
  // model was being re-onboarded in every new repo. If a global credential is already stored, the user
  // is set up; don't force the wizard again. (Ambient env keys still fall through to the first-run
  // behavior below, preserving the "greet a brand-new project with setup" intent; `/getstarted` and
  // `--onboarding` always reopen it on demand.)
  if (globalCredentialStored) { return false; }
  // A saved local Claude Code route uses the user's own `claude` CLI auth (no connect.json secret).
  if (savedRoute?.backend === "claude-code") { return false; }
  if (!setupCompleted) { return !savedRouteOrResumeIsReady(args, env, savedRoute); }
  // A completed keyless local route does not need an environment credential.
  // Startup still resolves the saved route and reports its own connection failures.
  if ((savedRoute?.backend === "ollama" || savedRoute?.backend === "lmstudio")
    && savedRoute.model !== undefined && savedRoute.model.trim().length > 0) { return false; }
  return !launchProviderOptions(env).some((p) => p.configured);
}

/**
 * Launch the Ink chat TUI. `--tui --demo` runs the scripted mock (instant, offline — for seeing the UI);
 * otherwise a real streaming controller drives genuine model turns. Returns the process exit code.
 */
export interface PreparedChatTuiLaunch {
  readonly ChatAppComponent: typeof ChatApp;
  readonly CrashBoundaryComponent: typeof TuiCrashBoundary;
  readonly appProps: ChatAppProps;
  readonly lifecycle: TuiLifecycleCleanup;
  readonly disposeRejectionHandler: () => void;
  readonly bindUnmount: (unmount: () => void) => void;
  readonly openTerminalTitle: () => void;
  readonly exitOnCrash: (detail: string, error?: unknown, recoverable?: boolean) => void; readonly exitText: () => string;
}

export interface PrepareChatTuiHooks {
  readonly alreadyInAltScreen?: boolean;
  /** The caller left that screen itself. Leaving it twice moves the cursor back over what was printed since. */
  readonly leftAltScreen?: () => boolean;
  readonly existingUnmount?: () => void;
  readonly skipOsc11Probe?: boolean;
}

export interface TuiGitContext {
  readonly gitRoot?: string;
  readonly branch?: string;
}

export interface TuiGitContextDeps {
  readonly resolveGitRoot?: (workspaceRoot: string) => Promise<string | undefined>;
  readonly currentGitBranch?: (workspaceRoot: string) => Promise<string | undefined>;
}

/** Resolve launch git context concurrently without blocking stdin on child-process waits. */
export async function resolveTuiGitContext(
  workspaceRoot: string,
  demo: boolean,
  deps: TuiGitContextDeps = {},
): Promise<TuiGitContext> {
  const [gitRoot, branch] = await Promise.all([
    demo
      ? Promise.resolve(undefined)
      : (deps.resolveGitRoot ?? resolveGitRootAsync)(workspaceRoot),
    (deps.currentGitBranch ?? currentGitBranchAsync)(workspaceRoot),
  ]);
  return {
    ...(gitRoot !== undefined ? { gitRoot } : {}),
    ...(branch !== undefined ? { branch } : {}),
  };
}

export async function prepareChatTuiLaunch(
  args: readonly string[],
  io: ChatCommandIo = {},
  hooks?: PrepareChatTuiHooks,
): Promise<PreparedChatTuiLaunch> {
  // A floating promise that rejects after its caller moved on must not take the session down with
  // Node's default crash dump — log the legible redacted line and keep running (audit finding).
  const disposeRejectionHandler = installTuiUnhandledRejectionHandler();
  // Honor `--workspace` from the CLI args, matching line-mode startup (startup-runtime.ts). Without this the
  // TUI silently fell back to process.cwd() and scoped the config, session store, and memory to the wrong
  // project when a user passed `--workspace <dir>` (QA-confirmed 2026-07-02).
  const workspaceRoot = resolveTuiWorkspaceRoot(args, io.workspace);
  const demo = args.includes("--demo");
  // Load user and enabled-plugin themes before any launch seed or slash catalog is built.
  await configureInstalledThemes(io.env ?? process.env);
  // An `.omega/` left without its self-ignoring `.gitignore` (older Omega, or a non-chat writer) gets
  // one before this session adds transcripts to it, so `git status` never advertises private state.
  if (!demo) {
    ensureWorkspaceOmegaDirGitignore(workspaceRoot);
  }
  // Respect the saved chat config (backend/model) so the TUI opens on the user's CONNECTED provider rather
  // than flashing the offline "echo" default before async startup catches up. The live controller resolves
  // this again internally; doing it here keeps the very first status frame honest. Demo stays offline.
  const config = demo ? undefined : loadChatConfig(workspaceRoot, io.env);
  if (config !== undefined) io = withConfiguredChatStateDirectory(io, workspaceRoot, config.stateDir);
  const cfgArgs = config !== undefined ? [...augmentArgsWithConfig(argsWithNamedProvider(args, config.backend, io.env !== undefined ? { env: io.env } : {}), config, io.env)] : [...args]; const typedOver = config !== undefined ? typedOverSignIn(args, config.backend, { env: io.env ?? process.env }) : undefined;
  const remoteWorkspace = demo ? undefined : resolveWorkspaceTuiControllerSelection(args, io.env ?? process.env, io.fetch);
  let model = remoteWorkspace !== undefined ? "workspace" : valueAfter(cfgArgs, "--model") ?? "echo";
  let backend = remoteWorkspace !== undefined ? "workspace" : valueAfter(cfgArgs, "--backend");
  const managedEnv = io.env ?? process.env;
  const managedDaemonConfigured = !demo && remoteWorkspace === undefined && hasManagedTuiDaemonConfiguration(args, managedEnv);
  const managedConfig = demo || remoteWorkspace !== undefined ? undefined : resolveManagedTuiDaemon(args, managedEnv);
  const managedBearer = managedConfig === undefined ? undefined : readManagedTuiBearer(managedEnv);
  const { managedClient, connectConfig: savedVendors } = await loadTuiLaunchPrerequisites(
    () => createManagedTuiClientForHealthyEndpoint(
      managedConfig,
      managedBearer,
      io.fetch !== undefined ? { fetchImpl: io.fetch } : {}
    ),
    () => demo
      ? Promise.resolve(undefined)
      : storedChatVendors(managedEnv),
  );
  // A prior machine-wide login (a usable stored credential in ~/.omega/connect.json) means the user is
  // already set up — used both to skip re-onboarding in fresh projects AND to launch directly on that
  // stored provider when neither `--backend` nor `config.json` specifies one (Day-0 `omega setup` /
  // `omega login` -> `omega chat` must never fall back to offline `echo` + `offline echo — /login`).
  // `personChatChoice` picks among several the one used last, the same one line mode picks, and the
  // chat's first line says which. A chat somewhere else (a remote workspace, a managed daemon) keeps
  // the model of that place.
  let globalCredentialStored = false;
  let storedChoice: StoredChatChoice | undefined;
  if (savedVendors !== undefined) {
    globalCredentialStored = savedVendors.size > 0 || agreedEnvKey(managedEnv) !== undefined;
    // A provider named without a model runs on its default: show that, not the "echo" placeholder.
    const named = remoteWorkspace === undefined ? vendorForBackend(backend) : undefined;
    if (named !== undefined && valueAfter(cfgArgs, "--model") === undefined) {
      model = startModel(named, savedVendors.get(named), managedEnv);
    }
    if (remoteWorkspace === undefined && !managedDaemonConfigured) {
      storedChoice = await personChatChoice(cfgArgs, managedEnv);
    }
  }
  if (storedChoice !== undefined) {
    backend = storedChoice.vendor;
    model = startModel(storedChoice.vendor, storedChoice.authMode, managedEnv);
    cfgArgs.push("--backend", storedChoice.vendor);
  }
  // No provider was chosen for this chat, so the launch sends no key of the environment anywhere, not even for a list.
  const runsOnNoProvider = model === "echo" && (backend === undefined || backend === "echo") && !globalCredentialStored && !chatRouteNamed([], managedEnv);
  const onboarding = shouldOnboard(
    args,
    io.env ?? process.env,
    demo,
    config?.setup?.completedAt !== undefined,
    readOnboardingDismissal(workspaceRoot) !== undefined,
    remoteWorkspace !== undefined,
    globalCredentialStored,
    config,
  ) && !managedDaemonConfigured;

  // W3-05 — the directory trust ceremony: FIRST RUN PER DIRECTORY, gate before the first turn. It
  // composes with onboarding without double-prompting — each gate keys on its OWN persisted marker
  // (onboarding on `setup.dismissedAt`, trust on the per-directory decision log), and App mounts the
  // two overlays one-at-a-time (TUI-B08: trust FIRST, then setup). Demo stays offline; a directory
  // with a SAVED decision (trusted OR reduced) never re-prompts; Esc on the card saves nothing.
  const trustEnv = io.env ?? process.env;
  const gitContext = await resolveTuiGitContext(workspaceRoot, demo);
  const trustGitRoot = gitContext.gitRoot;
  // A session with no human cannot answer a security prompt, and the ceremony is deliberately
  // unanswerable by anything else (`consent-gesture.ts`). `--trust-directory` is the operator
  // answering in advance from argv — the one input a repo, a prompt and the model all cannot reach.
  // It writes through the same receipted log; TUI-B08: it may change a saved decision, and says so with
  // the receipt (widening `reduced` needs a terminal). A malformed assertion is reported and the ceremony
  // still runs, so a typo can never read as consent.
  // F29 — a VALID assertion whose receipt could not be saved (the store is machine-global and shared
  // by every running omega) still answers for THIS launch: it is held in hand, reported once on the
  // line below, and the ceremony is not mounted. Re-reading the store here is what used to strand a
  // `--trust-directory trusted` benchmark session in the modal after a concurrent launch clobbered it.
  const trustArgv = demo || remoteWorkspace !== undefined
    ? {}
    : applyDirectoryTrustArgv({
        args,
        workspaceRoot,
        env: trustEnv,
        ...(trustGitRoot !== undefined ? { gitRoot: trustGitRoot } : {}),
        // TUI-B08 — a recorded `reduced` may be re-decided `trusted` only by a person at a terminal. `--tui` forces
        // this interface without one, so the streams are checked rather than assumed.
        interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
      });
  // TUI-B08 — a line of ours wins the terminal, as a stdout write does (startup-progress.ts): stop the elapsed-time
  // line first, or the message lands on the end of it ("starting Omega… 2.1somega chat: …").
  if (trustArgv.error !== undefined || trustArgv.notice !== undefined) {
    stopStartupProgress();
  }
  if (trustArgv.error !== undefined) {
    process.stderr.write(`omega chat: ${trustArgv.error}\n`);
  }
  if (trustArgv.notice !== undefined) {
    process.stderr.write(`omega chat: ${trustArgv.notice}\n`);
  }
  // The launch card asks a person at a terminal only. With no terminal on stdin or stdout (a forced `--tui`), or in a CI
  // run, nobody answers: no card is mounted, and the directory stays undecided, which is reduced.
  const trustCardAnswerable = process.stdin.isTTY === true && process.stdout.isTTY === true && !ciEnvironment(trustEnv);
  const trustCeremony = !demo && remoteWorkspace === undefined && trustCardAnswerable && trustCeremonyNeededAfterArgv(trustArgv, { workspaceRoot, env: trustEnv })
    ? buildTrustCeremony({ workspaceRoot, ...(trustGitRoot !== undefined ? { gitRoot: trustGitRoot } : {}) })
    : undefined;

  const branch = gitContext.branch;
  const initialStatus: TuiStatus = {
    model: managedDaemonConfigured ? "managed" : model,
    workspacePath: path.resolve(workspaceRoot),
    // First-frame honesty: nothing requested a backend and the placeholder model is echo → this is the
    // implicit keyless fallback ("offline echo — /login"), not a real "echo" run. The live controller
    // re-derives and corrects this once startup resolves.
    ...(backend === undefined && model === "echo" && !demo && !managedDaemonConfigured ? { keylessFallback: true } : {}),
    ...(managedDaemonConfigured ? { providerId: "managed" } : backend !== undefined ? { providerId: backend } : {}),
    ...(branch !== undefined ? { branch } : {}),
    sandbox: true,
    turn: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costPriced: false,
    // Pre-start truth: no background lanes exist before the controller starts. This is NOT the
    // chip's data source — the live controller feeds `bgTasks` from its lane roster on every
    // status frame (W1-01), so the "N background" chip tracks real lanes from the first turn on.
    bgTasks: 0,
    busy: false,
    statusLabel: demo ? DEMO_STATUS_LABEL : "ready"
  };
  const lifecycleObservers = [
    createTerminalBenchReleaseLifecycleObserver(trustEnv),
    createTuiSimulationLifecycleObserver(trustEnv),
  ].filter((observer): observer is (event: LiveControllerLifecycleEvent) => void => observer !== undefined);
  const ideReviewEnabled = !demo && trustEnv.OMEGA_IDE_DIFF_REVIEW === "1";
  const controllerIo: ChatCommandIo = ideReviewEnabled
    ? {
        ...io,
        ideBridgeApproval: async (request: ChatConfirmRequest) => {
          // An editor may answer an approval card only in a workspace the user trusts.
          if (request.edit === undefined || !directoryTrustAllowsRelaxations({ workspaceRoot, env: trustEnv })) return undefined;
          return requestIdeBridgeApproval(workspaceRoot, request.edit, trustEnv, io.fetch);
        },
      }
    : io;

  const controller: ChatTuiController = demo
    ? createDemoTuiController()
    : remoteWorkspace !== undefined
      ? createWorkspaceTuiController(remoteWorkspace.options)
    : managedDaemonConfigured
      ? managedConfig !== undefined && managedClient !== undefined
        ? createManagedTuiController({
            client: managedClient,
            workspaceRoot: path.resolve(workspaceRoot),
            baseUrl: managedConfig.baseUrl
          })
        : createManagedTuiUnavailableController(
            MANAGED_TUI_AUTH_CONFIGURATION_REQUIRED_MESSAGE
          )
    : createLiveTuiController({
        io: controllerIo,
        args: cfgArgs, labelsDemo: true, showsUnsavedSignIn: true, ...(storedChoice !== undefined ? { storedChoice } : {}), ...(typedOver !== undefined ? { typedOver } : {}), ...(config !== undefined ? { leftProvider: savedProviderLeft(args, config.backend) } : {}),
        workspaceRoot: path.resolve(workspaceRoot),
        ...(lifecycleObservers.length > 0
          ? { onLifecycleEvent: (event: LiveControllerLifecycleEvent) => {
              for (const observer of lifecycleObservers) observer(event);
            } }
          : {}),
      }); if (!demo && remoteWorkspace === undefined && !managedDaemonConfigured && commandOwnsProcess()) trackTuiLiveSession(controller, path.resolve(workspaceRoot), io.env ?? process.env, !args.includes("--shared") && io.oneShot !== true && process.stdin.isTTY === true && process.stdout.isTTY === true); // the live view

  // W2-11 / X02 — resolve the terminal background BEFORE Ink attaches to stdin, so an OSC-11 answer
  // that arrives in time is read here and never reaches the composer as keystrokes (a late one is
  // dropped by the input guard, terminal-input.ts). Cheap sources (env override, COLORFGBG, the
  // persisted per-profile measurement) always run; the raw-tty round trip (OSC 11, then the DA1
  // sentinel) is spent on a real tty for every theme but plain, a fresh install's `auto` included,
  // and its measured result is persisted per TERM_PROGRAM profile. Nothing detected registers no
  // background: `auto` opens on the neutral palette, and an explicitly chosen (saved) theme is drawn
  // in full, fill included. Demo stays offline+instant.
  if (!demo) {
    const env = io.env ?? process.env;
    const preferencesStore = fileTuiPreferencesStore(tuiPreferencesFilePath(env), env);
    const preferences = preferencesStore.load();
    const wantsOsc11 = !hooks?.skipOsc11Probe && shouldQueryTerminalBackground({
      theme: preferences.theme,
      env,
      isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
    });
    const resolved = await resolveTerminalBackground({
      env,
      ...(preferences.backgrounds !== undefined ? { profiles: preferences.backgrounds } : {}),
      ...(wantsOsc11 ? { io: nodeTerminalBackgroundIo(process.stdin, process.stdout) } : {}),
    });
    setAutoThemeBackground(registeredTerminalBackground(resolved));
    if (resolved.source === "osc11") {
      // Only a REAL measurement is worth caching. Fail-soft: a failed save costs the next launch's
      // instant seed, never this session.
      persistTerminalBackgroundProfile(preferencesStore, terminalProfileKey(env), resolved.background);
    }
  }
  // X02 — a launch with no saved theme opens on `auto` (DEFAULT_TUI_THEME_NAME), resolved for the
  // background registered above; the App seeds it as the fallback palette.
  const launchTheme = resolveTuiTheme(DEFAULT_TUI_THEME_NAME);

  // R3 — full-screen app mode (opt-in `--fullscreen`): take over the terminal via the alternate-screen buffer so the
  // chat is a contained, immersive app (restored cleanly on exit). The App renders a fixed-height layout (header /
  // bounded transcript / pinned composer + status). Default stays the proven native-scrollback surface.
  const fullscreen = args.includes("--fullscreen");
  const plain = args.includes("--plain");
  const out = process.stdout;
  const altScreen = fullscreen && out.isTTY === true;
  if (altScreen && !hooks?.alreadyInAltScreen) { out.write("\x1b[?1049h\x1b[H"); } // enter alt-screen + cursor home
  setTuiStdoutNonBlocking(out);
  // The window/tab title: "omega · <task>" instead of "node" (terminal-title.ts). Off without a terminal, in CI, on
  // TERM=dumb and with OMEGA_NO_TERMINAL_TITLE set, and then notifications write no title either.
  const terminalTitle = terminalTitleEnabled({ isTTY: out.isTTY === true, env: io.env ?? process.env })
    ? createTerminalTitle({ write: (sequence) => { out.write(sequence); }, project: path.basename(path.resolve(workspaceRoot)) })
    : undefined;
  if (terminalTitle !== undefined) attachTerminalTitle(controller, terminalTitle);
  else silenceTerminalTitle();
  const originalStop = controller.stop.bind(controller);
  let unmountRenderer: (() => void) | undefined = hooks?.existingUnmount;
  const exitLines = createTuiExitLines(controller, (text) => { out.write(text); }, () => { const live = currentLiveChatSessionRef(); return live !== undefined && (transcriptSaveIsOpen(live.recordId) || olderWindowExitNote(live.sessionId) !== ""); }); const savesOfThisChat = (): Promise<void> | undefined => { const live = currentLiveChatSessionRef(); return live === undefined ? undefined : runningTranscriptSaves(live.recordId); };
  // Set when the UI has crashed for good. Several paths then ask to exit: the crashed App stops its controller
  // as it unmounts, and Ink's exit settles. None of them may report success, whichever comes first.
  // It holds what is printed above the exit lines: nothing where the crash card stays in the terminal.
  let crashText: string | undefined;
  const terminalLifecycle = installTuiLifecycleCleanup({
    controller: { stop: originalStop, ...(controller.shutdown !== undefined ? { shutdown: controller.shutdown.bind(controller) } : {}) }, shutdownTimeoutMs: () => controller.exitLimitMs?.(), beforeTerminate: () => controller.nameLanesLeft?.(),
    freezeRenderer: () => {
      try {
        if (pendingChatRelaunch()?.restart === undefined) exitLines.hold(); // a restart comes right back
        unmountRenderer?.();
      } finally { terminalTitle?.close((sequence) => writeTerminalRestore(out, sequence)); } // every exit path (/exit, Ctrl-C, a signal, a crash) gets the terminal's own title back, even when the renderer throws
    },
    afterRestore: () => {
      if (crashText) out.write(crashText); // first: it names the resume command below it
      exitLines.printSettled(); void savesOfThisChat()?.then(exitLines.printSettled);
    },
    beforeExit: exitLines.print, runningSaves: savesOfThisChat, onSaveWait: () => { if (out.isTTY === true) out.write("saving the chat…\n"); },
    output: out,
    input: process.stdin,
    get alternateScreen() { return altScreen && hooks?.leftAltScreen?.() !== true; },
    restoreInputModes: out.isTTY === true,
    restoreKeyboardEnhance: consumeKeyboardEnhanceRestore
  });
  const lifecycle: TuiLifecycleCleanup = {
    ...terminalLifecycle,
    exitProcess: (code = 0) => terminalLifecycle.exitProcess(code === 0 && crashText !== undefined ? 1 : code),
  };
  let exitArmed = false;
  controller.stop = () => {
    if (exitArmed) return;
    exitArmed = true; leaveErrorsToNode();
    // Stop rendering before controller callbacks can schedule another frame, then restore and
    // print the saved-session epilogue. Bounded shutdown still defeats a stuck model socket.
    lifecycle.exitProcess(0);
  };

  const exitOnCrash = (detail: string, error?: unknown, recoverable = false): void => {
    if (!recoverable && crashText === undefined) {
      // The crashed chat is about to be taken down. Its own clean-up calls stop(), which must not end the process before the
      // report is handed over, and what the chat prints on exit goes with it, so hold that now.
      exitArmed = true;
      let exitText = "";
      try { exitText = exitLines.hold(); } catch { /* the chat cannot say how it is opened again */ }
      // The card stays in the terminal; the alternate screen takes it along.
      crashText = altScreen ? `✗ omega chat crashed\n${formatChatClosedByCrash(detail, namesResumeCommand(exitText))}\n` : "";
    }
    // Capture scrubbed crash metadata and hand it to the detached flusher. The exit below never depends on it.
    let reported: Promise<void> = Promise.resolve();
    try {
      const telemetry = getTelemetryClient({ env: process.env });
      telemetry.captureCrash("tui_crash", error instanceof Error ? error : new Error(detail), { surface: "tui_render" });
      reported = telemetry.flushDetached().then(() => undefined, () => undefined);
    } catch { /* a report that cannot be made */ }
    if (recoverable) {
      return;
    }
    void awaitBounded(reported, CRASH_REPORT_WAIT_MS).then(() => {
      // The card is committed by the time this fires; give Ink a tick to flush the frame to the
      // terminal, then take the bounded-exit path with a failure code.
      setTimeout(() => lifecycle.exitProcess(1), 0);
    });
  }; const leaveErrorsToNode = closeOnUncaughtError({ atTerminal: out.isTTY === true && process.stdin.isTTY === true, exitText: () => exitLines.hold(), close: (text) => { if (!exitArmed) { exitArmed = true; crashText = text; } lifecycle.exitProcess(1); } });

  return {
    ChatAppComponent: ChatApp,
    CrashBoundaryComponent: TuiCrashBoundary,
    appProps: {
      controller,
      initialStatus,
      theme: launchTheme,
      onboarding, fromTerminal: true, ...(runsOnNoProvider ? { modelListEnv: withoutProviderKeys(managedEnv) } : {}),
      // First run with nothing to talk to: the login menu opens by itself once trust is answered.
      ...(launchAutoOpensLoginMenu({ onboarding, args, env: io.env ?? process.env, savedRoute: config })
        ? { autoOpenLoginMenu: true }
        : {}), ...(initialStatus.keylessFallback === true && remoteWorkspace === undefined && !chatRouteNamed(args, io.env ?? process.env) ? { launchedWithoutModel: true } : {}),
      ...(trustCeremony !== undefined ? { trustCeremony } : {}),
      workspaceRoot: path.resolve(workspaceRoot),
      speechArgs: cfgArgs,
      ...(io.fetch !== undefined ? { speechFetch: io.fetch } : {}),
      ...(fullscreen ? { fullscreen: true } : {}),
      ...(plain ? { plain: true } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}), ...launchMotionProps(io.env ?? process.env, process.stdout.isTTY === true),
      onRenderCrash: exitOnCrash,
    },
    lifecycle,
    disposeRejectionHandler: () => { disposeRejectionHandler(); leaveErrorsToNode(); },
    bindUnmount: (unmount) => { unmountRenderer = unmount; },
    openTerminalTitle: () => { terminalTitle?.open(); },
    exitOnCrash, exitText: () => exitLines.hold(),
  };
}

export async function runChatTui(args: readonly string[], io: ChatCommandIo = {}): Promise<number> {
  const prepared = await prepareChatTuiLaunch(args, io);
  // GATE-CT-004 — the startup indicator has done its job the moment the UI is about to paint. Erase
  // it deterministically here rather than relying on the stdout guard, so no frame can contain a
  // stale elapsed figure above the banner.
  stopStartupProgress();
  prepared.openTerminalTitle();
  const { waitUntilExit, unmount } = render(
    // Audit fix: the app tree sits behind an error boundary so a component throw renders an error
    // card (and exits non-zero via onCrash) instead of vanishing into a silent exit-0.
    createElement(prepared.CrashBoundaryComponent, {
      onCrash: prepared.exitOnCrash, exitText: prepared.exitText
    }, createElement(prepared.ChatAppComponent, prepared.appProps)),
    { exitOnCtrlC: false, stdout: changedRowsStdout(process.stdout) }
  );
  prepared.bindUnmount(unmount);
  let exitCode = 0;
  try {
    await waitUntilExit();
  } catch (error) {
    // Ink rejects waitUntilExit on a render error that escaped the boundary (e.g. thrown outside the
    // tree). A crashed UI must never read as a clean exit: say what happened and exit non-zero.
    exitCode = 1;
    try {
      process.stderr.write(`${formatTuiRenderCrash(error)}\n`);
    } catch {
      // stderr may already be gone; the non-zero exit still tells the truth.
    }
  } finally {
    prepared.disposeRejectionHandler();
    exitCode = prepared.lifecycle.exitProcess(exitCode);
  } if (commandOwnsProcess() && pendingChatRelaunch() !== undefined) await awaitBounded(prepared.lifecycle.shutdown(), pendingChatRelaunch()?.restart !== undefined ? RESTART_SHUTDOWN_TIMEOUT_MS : RELAUNCH_SHUTDOWN_TIMEOUT_MS); // the caller starts the next chat as soon as this returns; a program that calls main() goes on by itself
  return exitCode;
}

// (appended so no line above moves): the live session view and the `/cd` relaunch.
import { anotherChatNotice, liveSessionMessagingEnabled, olderWindowExitNote, registerLiveSession } from "../live-sessions.js";
import { createOperatorChannel, operatorSocketPath, type OperatorChannel } from "./operator-channel.js";
import { pendingChatRelaunch, runChatRelaunchSync, takeChatRelaunch } from "../chat-relaunch.js";
import { commandOwnsProcess } from "../../bin-process.js";
import { runningTranscriptSaves, transcriptSaveIsOpen } from "../session-saves.js";
import { currentLiveChatSessionRef } from "../session-switch.js";

/** The live entry of this full-screen chat, closed before a `/cd` relaunch so the old folder's row is gone first. */
let tuiLiveSession: ReturnType<typeof registerLiveSession> | undefined;

/** After a clean exit that `/cd` asked for, run the chat again in its new folder (only when this process owns the terminal). */
function relaunchChatAfterTuiExit(): number | undefined {
  if (!commandOwnsProcess()) return undefined; // the request stays for main(), which says how to go on
  const request = takeChatRelaunch();
  if (request === undefined) return undefined;
  tuiLiveSession?.close();
  return runChatRelaunchSync(request);
}

/**
 * Keep this chat's live entry (`omega sessions --live`, `/sessions live`) current from what the controller already
 * reports: busy/idle and cost from status updates, and the approval cards it raises until each is answered. With
 * `sayOtherChat`, the chat opens with one line when another chat can change the same files.
 */
export function trackTuiLiveSession(controller: ChatTuiController, workspaceRoot: string, env: NodeJS.ProcessEnv, sayOtherChat = false): void {
  const controlSocket = operatorSocketPath(env);
  const live = registerLiveSession({ sessionId: controller.currentSessionId?.() ?? "starting", workspace: workspaceRoot, surface: "fullscreen", env, controlSocket, messaging: liveSessionMessagingEnabled(env), messageRefusal: () => controller.externalRefusal?.() });
  live.onMessage((message) => {
    // The path for text from outside the composer: it shows the message in the chat. What it refuses goes to submit, which says why.
    const text = `[message from session ${message.fromSessionId}]\n${message.text}`;
    if (controller.submitExternal?.(text).accepted !== true) controller.submit(text);
  });
  tuiLiveSession = live;
  const otherChat = sayOtherChat ? anotherChatNotice(workspaceRoot, { env, ownSession: controller.currentSessionId?.() }) : undefined;
  const operatorChannel: OperatorChannel | undefined = controller.submitExternal === undefined
    ? undefined
    : createOperatorChannel({
        env,
        sessionId: () => controller.currentSessionId?.(),
        submit: (text) => controller.submitExternal!(text), refusal: () => { const why = controller.externalRefusal?.(); return why === null ? "the chat is not ready for a prompt: it is starting, waits for its setup, or has no working model. Look at its window" : why; }
      });
  // The text of a deleted session leaves the live entry too, where `omega sessions inspect` reads it.
  controller.subscribeSessionDeleted?.((event) => {
    if (event.sessionId === controller.currentSessionId?.()) live.update({ lastPrompt: "", lastReply: "" });
  });
  const pending = new Set<string>();
  const sessionId = (): { readonly sessionId?: string } => {
    const id = controller.currentSessionId?.();
    return id !== undefined && id.length > 0 ? { sessionId: id } : {};
  };
  if (typeof controller.start !== "function") return;
  const start = controller.start.bind(controller);
  controller.start = (handlers) => start({
    ...handlers,
    onMessage: (message) => {
      handlers.onMessage(message);
      if (message.role === "user") live.update({ lastPrompt: message.text });
      if (message.role === "assistant" && message.text.length > 0) live.update({ lastReply: message.text });
    },
    onStatus: (status) => {
      handlers.onStatus(status);
      live.update({
        ...sessionId(),
        ...(status.busy !== undefined ? { state: status.busy ? "working" as const : "idle" as const } : {}),
        ...(typeof status.costUsd === "number" ? { costUsd: status.costUsd } : {}),
        ...(typeof status.costPriced === "boolean" ? { costPriced: status.costPriced } : {}),
        ...(typeof status.model === "string" && status.model.length > 0 ? { model: status.model } : {})
      });
    },
    onApproval: (request) => {
      handlers.onApproval(request);
      pending.add(request.id);
      live.update({ ...sessionId(), pendingApprovals: pending.size });
    },
    ...(handlers.onApprovalResolved !== undefined ? {
      onApprovalResolved: (id: string) => {
        handlers.onApprovalResolved?.(id);
        pending.delete(id);
        live.update({ pendingApprovals: pending.size });
      }
    } : {})
  });
  if (otherChat !== undefined) {
    const startChat = controller.start;
    controller.start = (handlers) => {
      const started = startChat(handlers);
      const say = (): void => handlers.onMessage({ id: "another-chat", role: "system", text: otherChat });
      void Promise.resolve(started).then(say, say); // below a resumed conversation, not above it
      return started;
    };
  }
  if (typeof controller.resolveApproval === "function") {
    const resolveApproval = controller.resolveApproval.bind(controller);
    controller.resolveApproval = (id, decision, cause) => {
      pending.delete(id);
      live.update({ pendingApprovals: pending.size });
      return resolveApproval(id, decision, cause);
    };
  }
  const stop = controller.stop.bind(controller);
  controller.stop = () => {
    operatorChannel?.close();
    live.close();
    stop();
  };
  process.once("exit", () => {
    operatorChannel?.close();
    live.close();
  });
}

/**
 * Whether this launch opens the login menu by itself (`first-run-login.ts`): it already opens setup, and
 * nothing is usable — no provider in the environment, no saved route, no login on this machine to reuse.
 */
function launchAutoOpensLoginMenu(input: {
  readonly onboarding: boolean;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly savedRoute: { readonly backend?: string; readonly model?: string } | undefined;
}): boolean {
  if (!input.onboarding) return false;
  let providerConfigured = true;
  let reusableLoginDetected = true;
  try {
    providerConfigured = detectProviders(input.env).some((provider) => provider.configured);
    reusableLoginDetected = foundLoginOnLaunch(input.env);
  } catch {
    // A failed read must never open a menu over a setup that could have used it: stay closed.
  }
  return shouldAutoOpenLoginMenu({
    onboarding: input.onboarding,
    args: input.args,
    providerConfigured,
    reusableLoginDetected,
    ...(input.savedRoute !== undefined ? { savedRoute: input.savedRoute } : {}),
  });
}

/**
 * Every provider this launch could use: the built-in vendors plus the ones the user added (`omega providers
 * add`, `providers.json`). An unreadable provider file leaves the built-in vendors; startup reports the file.
 */
function launchProviderOptions(env: NodeJS.ProcessEnv): readonly { readonly vendor: string; readonly configured: boolean }[] {
  try {
    return detectAllProviderOptions(env);
  } catch {
    return detectProviders(env);
  }
}

/**
 * Whether a project whose setup was never completed can still go straight to the composer: the route saved
 * by `/model` (or by hand) has its credential, or the launch resumes a session and some provider does.
 */
function savedRouteOrResumeIsReady(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  savedRoute: { readonly backend?: string } | undefined,
): boolean {
  const resuming = ["--continue", "--session", "--resume"].some((flag) => args.includes(flag));
  const saved = savedRoute?.backend === undefined ? undefined : chatProviderBackendId(savedRoute.backend);
  if (!resuming && saved === undefined) return false;
  return launchProviderOptions(env).some((option) =>
    option.configured && (resuming || option.vendor.toLowerCase() === saved));
}

/** `OMEGA_REDUCED_MOTION=1` or a non-TTY stdout starts the session still (see `launchMotionOverride`). */
function launchMotionProps(env: NodeJS.ProcessEnv, stdoutIsTTY: boolean): { readonly motionOverride?: MotionLevel } {
  const motionOverride = launchMotionOverride(env, stdoutIsTTY);
  return motionOverride !== undefined ? { motionOverride } : {};
}

// Imported last (imports are hoisted) so the cited line numbers above keep their place.
import { foundLoginOnLaunch } from "./found-login-rows.js";
import { shouldAutoOpenLoginMenu } from "./first-run-login.js";
import { launchMotionOverride, type MotionLevel } from "./motion.js"; import { endOnClosedTerminal } from "../../closed-terminal.js";
import { detectAllProviderOptions } from "../custom-providers/options.js";
import { chatProviderBackendId } from "../provider-catalog-data.js";
import { attachTerminalTitle, createTerminalTitle, silenceTerminalTitle, terminalTitleEnabled } from "./terminal-title.js";

/**
 * A terminal can go away without a SIGHUP (its host closes it, or the chat is not in the session it controls). Then the
 * only sign is that its input ends: an idle chat writes nothing, so no write fails, and it ran on without a terminal.
 */
function whenTerminalIsGone(input: TuiLifecycleInput, hangUp: () => void): () => void {
  if (input.isTTY !== true || input.on === undefined) return () => {};
  const onError = (error: NodeJS.ErrnoException): void => {
    if (!isReaderGone(error)) throw error;
    hangUp();
  };
  input.on("end", hangUp);
  input.on("error", onError);
  return () => {
    input.removeListener?.("end", hangUp);
    input.removeListener?.("error", onError);
  };
}

/**
 * On a slow line the last frame may still be on its way. The restore does not wait in that queue: it would pass the
 * frame, which then landed on the shell's screen.
 */
function lastFrameWritten(output: TuiLifecycleOutput): Promise<void> {
  return new Promise((resolve) => {
    (output.write as (value: string, written: () => void) => unknown).call(output, "", resolve);
  });
}

/**
 * How long a `/cd` waits for the old chat's commands to end; the wait is over as soon as they have. This process then
 * stands still for as long as the next chat runs, so a command that ignores SIGTERM has to be gone before.
 */
const RELAUNCH_SHUTDOWN_TIMEOUT_MS = 6_000;

import { agreedEnvKey, chatRouteNamed, personChatChoice, storedChatVendors, withoutProviderKeys, type StoredChatChoice } from "../unnamed-model.js";

import { startModel } from "../start-default-model.js";
import { closeOnUncaughtError } from "./uncaught-error-exit.js";

/** How long a closing chat waits until its crash report is handed over. */
const CRASH_REPORT_WAIT_MS = 2_000;
import { changedRowsStdout } from "./changed-rows-stdout.js";
import { assertLocalOnlyUrl, localOnlyFetch } from "@omega/core";
import { argsWithNamedProvider, savedProviderLeft, typedOverSignIn } from "../line-model-target.js";
