import { createTuiExitText, readTuiExitEpilogue } from "./exit-epilogue.js"; import { knowKeys, leaveUnsentWords, wordsBelongTo } from "./unsent-words.js"; import { inputTurn } from "./load-app.js"; import { asItIsKept } from "./kept-words.js"; import { terminalGuard } from "./terminal-guard.js"; import { messageBoxAtBottom } from "./message-box.js"; import { sessionLineOnExit } from "../session-saves.js"; import { currentLiveChatSessionRef } from "../session-switch.js";
import { startNews } from "./start-news.js"; import { keepMemorySmall } from "./less-memory.js";
import { writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { render } from "ink"; import { inkCountsWideSigns } from "./ink-widths.js"; import { askingWidthsToo, expectWideSigns, startAsksWidths } from "./sign-widths.js";
import { stopStartupProgress } from "../../startup-progress.js"; import { isTerminalGone, leaveExitToShutdown, onReaderGoneShutDown } from "../../broken-pipe.js";
import { createElement } from "react";
import { ChatApp, type ChatAppProps } from "./App.js";
import { crashWayBack, crashWayBackIs, START_AGAIN, TuiCrashBoundary } from "./components/TuiCrashBoundary.js";
import { getTelemetryClient, reportUnhandledRejection } from "../../telemetry/index.js";
import { keepProgramWarnings, makeRoomForExitListeners } from "../../exit-listeners.js";
import { formatTuiBackgroundError, formatTuiRenderCrash } from "./turn-error-copy.js";
import {
  createLiveTuiController,
  TUI_TERMINAL_BENCH_RUNTIME_LIMITS_WITNESS_ENV,
  type LiveControllerLifecycleEvent,
} from "./live-controller.js";
import type { ManagedTuiClient } from "./managed-controller.js";
import {
  DEPRECATED_MANAGED_TUI_ACCOUNT_BEARER_ENV,
  MANAGED_TUI_AUTH_CONFIGURATION_REQUIRED_MESSAGE,
  MANAGED_TUI_BEARER_ENV,
  readManagedTuiBearer
} from "./managed-admission.js";
import { createDemoTuiController, DEMO_STATUS_LABEL } from "./mock-controller.js";
import { attachesToWorkspaceServer } from "../workspace-launch-flags.js"; // the controller for one is loaded only then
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
import { applyDirectoryTrustArgv, trustCeremonyNeededAfterArgv } from "../directory-trust-argv.js"; import { chatBegins } from "../far-start.js"; import { staysUnasked } from "../left-open-folder.js";
import { ciEnvironment } from "../directory-trust-line-card.js";
import { resolveGatewayLaunchModel } from "../backend-resolution.js";
import { requestIdeBridgeApproval } from "../../ide-command.js";
import { vendorForBackend } from "../../connect/backend.js";
import { fileTuiPreferencesStore, tuiPreferencesFilePath } from "./preferences.js"; import { keptLevelAtOnce } from "../kept-level.js"; import { hasManagedSettingsPresent } from "./fast-boot-start.js";
import { chatLaunchWorkspaceRoot } from "../workspace-root.js";
import {
  backgroundFromEnvOverride, nodeTerminalBackgroundIo,
  persistTerminalBackgroundProfile,
  backgroundWithoutAsking, queryTerminalBackground, registerAutoThemeBackgroundApplier, registeredTerminalBackground, resolveTerminalBackground, shouldQueryTerminalBackground,
  terminalProfileKey,
} from "./terminal-background.js";
import { DEFAULT_TUI_THEME_NAME, goByGroundOf, resolveTuiTheme, setAutoThemeBackground, setTuiColourDepth, terminalHasSaid, withGround } from "./theme.js"; import { drawnColourDepth } from "./drawn-colour-depth.js";
import { configureInstalledThemes } from "./themes.js";
import { consumeKeyboardEnhanceRestore, enableKeyboardEnhance, KEYBOARD_ENHANCE_DISABLE, writeBehindQueue, writeTtyControlSequence, type TtyControlStream } from "./terminal-input.js";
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
  readonly OmegaClient: new (options: { readonly baseUrl: string; readonly bearer?: string }) => ManagedTuiClient;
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
  return new sdk.OmegaClient({ baseUrl: config.baseUrl, bearer });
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
  once(event: TuiLifecycleEvent, listener: () => void): unknown;
  removeListener(event: TuiLifecycleEvent, listener: () => void): unknown;
}

/**
 * Input modes the live TUI turns on: SGR mouse reporting, enhanced keyboard reporting (Kitty CSI-u
 * + xterm modifyOtherKeys), and bracketed paste. Restored synchronously on signal/crash because
 * React cleanups do not run there.
 */
export const TUI_INPUT_MODES_RESTORE = `\x1b[?1004l\x1b[?1006l\x1b[?1000l${KEYBOARD_ENHANCE_DISABLE}\x1b[?2004l`;

/** Bracketed paste on (DECSET 2004); the App's unmount turns it off. */
export const TUI_BRACKETED_PASTE_ENABLE = "\x1b[?2004h";

/**
 * Turn the terminal modes on before Ink's first frame, while stdout is still blocking and holds no
 * frame. Written from the App's mount effect they went to the descriptor while part of that frame was
 * still queued, and landed inside an SGR sequence (`;246m│  try` on the welcome box).
 */
export function enterTuiTerminalModes(output: TtyControlStream & { readonly isTTY?: boolean }, alternateScreen: boolean): boolean {
  if (alternateScreen) writeTtyControlSequence(output, "\x1b[?1049h\x1b[H"); // enter alt-screen + cursor home
  if (output.isTTY !== true) return false;
  writeTtyControlSequence(output, TUI_BRACKETED_PASTE_ENABLE);
  enableKeyboardEnhance(output);
  return true;
}

interface TuiLifecycleOutput {
  write(value: string): unknown;
  /** Present on a real stdout; absent on the fake outputs the lifecycle tests pass. */
  readonly fd?: number;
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
 *
 * Only while a part of a frame is still on its way it goes behind that: in the middle of it, it would cut a colour, and the rest of it
 * stood as letters in the shell. When the process ends before that, it is written directly, as said above.
 */
function writeTerminalRestore(output: TuiLifecycleOutput, sequence: string): void {
  const fd = output.fd;
  if (typeof fd === "number") {
    try {
      if (writeBehindQueue(output, sequence, () => { try { writeSync(fd, sequence); } catch { /* it is gone */ } })) return;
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

export const TUI_SHUTDOWN_TIMEOUT_MS = 1_500;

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
  readonly freezeRenderer?: (isCrash: boolean) => void;
  /** Print terminal-owned output after restoration, never through a live Ink renderer. */
  readonly afterRestore?: () => void;
  /** Also disable mouse reporting and bracketed paste ({@link TUI_INPUT_MODES_RESTORE}); set on a real TTY. */
  readonly restoreInputModes?: boolean; readonly restoreKeyboardEnhance?: () => boolean;
  readonly process?: TuiLifecycleProcess;
  /** Test seam; production exits after terminal cleanup has completed. */
  readonly terminate?: (code: number) => void;
  /** Signal handlers wait only this long for background teardown before process termination. Asked once teardown has started. */
  readonly shutdownTimeoutMs?: number | (() => number | undefined); /** Called at the end of that wait. */ readonly beforeTerminate?: () => void;
  /** The last thing before the process ends, after the bounded shutdown. */
  readonly beforeExit?: () => void;
  /** Before a signal ends the chat: what was typed while the program was busy is read, so that it can be kept. */
  readonly readsFirst?: () => Promise<void>;
}

export interface TuiLifecycleCleanup {
  cleanup(): void;
  /** Await controller-owned async cleanup after `cleanup()` has restored the terminal. */
  shutdown(): Promise<void>;
  dispose(): void;
  /**
   * `/exit` and signal paths: restore the terminal, bound shutdown, then terminate the process so a
   * model socket that ignores abort cannot pin the event loop. Returns the code the process ends with.
   */
  exitProcess(code?: number): number;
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
    if (shutdownPromise !== undefined) {
      return shutdownPromise;
    }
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
  const cleanup = (isCrash = false): void => {
    if (cleaned) return;
    cleaned = true;
    // The final Ink flush must also use blocking output, while the alternate screen is still owned.
    try { setTuiStdoutBlocking(options.output); } catch { /* not a TTY, or already detached */ }
    try { options.freezeRenderer?.(isCrash); } catch { /* restoration must survive a renderer failure */ }
    // Restore the terminal before synchronous controller teardown. A worktree removal can involve
    // git filesystem work; a signal must never leave the operator in raw/alternate-screen mode.
    try { options.input.setRawMode?.(false); } catch { /* stdin may already be detached */ }
    try { options.input.pause?.(); } catch { /* detached IPC/stdin is best-effort */ }
    // GATE-CT-007 — BEFORE the restore write, not after. The live TUI runs stdout non-blocking so a
    // PTY flood cannot stall stdin and timers; on a non-blocking fd a write that does not fit is
    // queued, and the `process.exit` at the end of `terminate` throws the queue away. That is how a
    // SIGTERM/SIGHUP could leave the terminal in the alternate screen: the sequence was written and
    // silently discarded. Blocking again makes this write land before anything can exit.
    const restore = `${options.restoreInputModes === true && options.alternateScreen ? "\x1b[?1003l\x1b[?1002l" : ""}${options.restoreInputModes === true ? ((options.restoreKeyboardEnhance?.() ?? true) ? TUI_INPUT_MODES_RESTORE : "\x1b[?1006l\x1b[?1000l\x1b[?2004l") : ""}${options.alternateScreen ? `\x1b[H\x1b[J${leaveScreen()}` : ""}`;
    if (restore.length > 0) {
      writeTerminalRestore(options.output, restore);
    }
    terminalGuard().end();
    try { options.controller.stop(); } catch { /* terminal restoration still takes priority */ }
    try { options.afterRestore?.(); } catch { /* a detached terminal must not prevent shutdown */ }
    void shutdown();
  };
  const beforeExit = (): void => {
    try { options.beforeExit?.(); } catch { /* the process ends either way */ }
  };
  const onProcessExit = (): void => { cleanup(!terminating); beforeExit(); };
  const dispose = (): void => {
    for (const [signal, listener] of Object.entries(listeners) as Array<[TuiTerminationSignal, () => void]>) {
      processRef.removeListener(signal, listener);
    }
    processRef.removeListener("exit", onProcessExit); stopWatchingInput(); stopWatchingOutput();
  };
  const terminate = (code: number): void => {
    if (terminating) return;
    terminating = true; leaveExitToShutdown();
    cleanup();
    const requestedTimeout = (typeof options.shutdownTimeoutMs === "function" ? options.shutdownTimeoutMs() : options.shutdownTimeoutMs) ?? TUI_SHUTDOWN_TIMEOUT_MS;
    const timeoutMs = Number.isFinite(requestedTimeout) ? Math.max(0, requestedTimeout) : TUI_SHUTDOWN_TIMEOUT_MS;
    void awaitBounded(shutdown(), timeoutMs).then(() => {
      dispose(); try { options.beforeTerminate?.(); } catch { /* the process ends all the same */ }
      beforeExit();
      (options.terminate ?? endTuiProcess)(code); // /cd restarts the chat in its new folder
    });
  };
  /**
   * Still there for a second signal while the shutdown saves: closing a terminal can end its input or output first and
   * send SIGHUP after that. With no listener left the signal would end the process in the middle of the save.
   */
  const staying = (signal: TuiTerminationSignal, code: number): (() => void) => {
    const listener = (): void => {
      processRef.once(signal, listener);
      const end = (): void => terminate(code);
      if (options.readsFirst === undefined) end();
      else void options.readsFirst().then(end, end);
    };
    return listener;
  };
  const listeners: Readonly<Record<TuiTerminationSignal, () => void>> = {
    SIGTERM: staying("SIGTERM", 143),
    SIGHUP: staying("SIGHUP", 129),
    disconnect: staying("disconnect", 1)
  };
  for (const [signal, listener] of Object.entries(listeners) as Array<[TuiTerminationSignal, () => void]>) {
    processRef.once(signal, listener);
  }
  // An uncaught exception skips every signal path but still emits `exit`; only synchronous work
  // runs there, which is exactly what the terminal restore is.
  processRef.once("exit", onProcessExit); const hangUp = (): void => terminate(129), stopWatchingInput = whenTerminalIsGone(options.input, hangUp), stopWatchingOutput = onReaderGoneShutDown(hangUp);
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
 * The model the first status frame shows before the live controller is ready: on a gateway launch (explicit or
 * auto-routed) the id that route sends (backend-resolution.ts `resolveGatewayLaunchModel`), else `--model`, else `echo`.
 */
export function resolveFirstFrameModel(args: readonly string[], env: NodeJS.ProcessEnv): string {
  return resolveGatewayLaunchModel(args, env) ?? valueAfter(args, "--model") ?? "echo";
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
 * Whether the first questions open at a start: when they are asked for (`--onboarding`, `--getstarted`), and else only while Omega is not
 * set up (`isSetUp`, set-up.ts). Who left them with Esc in this folder is not asked again there (W1-11: `setup.dismissedAt`), and
 * neither is who passes `--no-onboarding` or `--demo`, or chats in a workspace that is somewhere else. Pure + exported for tests.
 */
export function shouldOnboard(
  args: readonly string[],
  at: { readonly isSetUp: boolean; readonly wasLeft?: boolean; readonly isElsewhere?: boolean; readonly demo?: boolean },
): boolean {
  if (args.includes("--onboarding") || args.includes("--getstarted")) return true;
  if (at.isElsewhere === true || at.demo === true || args.includes("--no-onboarding")) return false;
  return !at.isSetUp && at.wasLeft !== true;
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
  readonly exitOnCrash: (detail: string, error?: unknown, recoverable?: boolean) => void;
}

export interface PrepareChatTuiHooks {
  readonly alreadyInAltScreen?: boolean;
  /** Ink is already drawing a frame (fast boot), so the terminal modes are left to the App's mount. */
  readonly framePainted?: boolean;
  /** The caller left that screen itself. Leaving it twice moves the cursor back over what was printed since. */
  readonly leftAltScreen?: () => boolean;
  readonly existingUnmount?: () => void;
  readonly skipOsc11Probe?: boolean;
  /** What was typed at a start that does not come through chat-command.ts. The commands that go on with the chat repeat it. */
  readonly typedArgs?: readonly string[];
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
  keepMemorySmall(); knowKeys(asItIsKept); const whose = parseChatUserId(args); wordsBelongTo(whose.ok ? whose.userId : undefined); makeRoomForExitListeners(); keepProgramWarnings(true); // here too: a plain start does not come through chat-command.ts
  if (hooks?.typedArgs !== undefined) rememberLaunch(hooks.typedArgs, io.env ?? process.env); chatBegins(io.env); // A floating promise that rejects after its caller moved on must not take the session down with
  // Node's default crash dump — log the legible redacted line and keep running (audit finding).
  const disposeRejectionHandler = installTuiUnhandledRejectionHandler();
  // Honor `--workspace` from the CLI args, matching line-mode startup (startup-runtime.ts). Without this the
  // TUI silently fell back to process.cwd() and scoped the config, session store, and memory to the wrong
  // project when a user passed `--workspace <dir>` (QA-confirmed 2026-07-02).
  const workspaceRoot = resolveTuiWorkspaceRoot(args, io.workspace);
  const demo = args.includes("--demo");
  if (!demo) void inputTurn().then(() => prepareSandboxProbes()); // the answers are there when the session makes its sandbox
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
  const cfgArgs = config !== undefined ? [...augmentArgsWithConfig(startedWithArgs(argsWithNamedProvider(args, config.backend, io.env !== undefined ? { env: io.env } : {})), config)] : [...args]; const payerLine = config !== undefined ? savedSignInLine(args, config.backend, { env: io.env ?? process.env }) : undefined;
  const ofWorkspace = demo || !attachesToWorkspaceServer(args, io.env ?? process.env) ? undefined : await import("./workspace-controller.js"); const remoteWorkspace = ofWorkspace?.resolveWorkspaceTuiControllerSelection(args, io.env ?? process.env, io.fetch);
  let model = remoteWorkspace !== undefined ? "workspace" : resolveFirstFrameModel(cfgArgs, io.env ?? process.env);
  let backend = remoteWorkspace !== undefined ? "workspace" : valueAfter(cfgArgs, "--backend");
  const managedEnv = io.env ?? process.env;
  const managedDaemonConfigured = !demo && remoteWorkspace === undefined && hasManagedTuiDaemonConfiguration(args, managedEnv);
  const ofDaemon = managedDaemonConfigured ? await import("./managed-controller.js") : undefined;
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
  ); const historyRead = demo ? undefined : readHistoryAhead(tuiInputHistoryFilePath(managedEnv), inputTurn);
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
    // Its model is only being looked for: the name of the address stands there meanwhile.
    if (backend !== undefined && model === "echo" && unlistedProvider(backend, managedEnv) !== undefined) model = backend;
    if (remoteWorkspace === undefined && !managedDaemonConfigured) {
      storedChoice = await personChatChoice(cfgArgs, managedEnv) ?? await addedEndpointChoice(cfgArgs, managedEnv);
    }
  }
  if (storedChoice !== undefined) {
    backend = storedChoice.vendor;
    model = "endpointModel" in storedChoice ? storedChoice.endpointModel : startModel(storedChoice.vendor, storedChoice.authMode, managedEnv);
    cfgArgs.push("--backend", storedChoice.vendor);
  }
  // No provider was chosen for this chat, so the launch sends no key of the environment anywhere, not even for a list.
  const runsOnNoProvider = model === "echo" && (backend === undefined || backend === "echo") && !globalCredentialStored && !chatRouteNamed([], managedEnv);
  const isElsewhere = remoteWorkspace !== undefined || managedDaemonConfigured;
  const bringOver = demo || isElsewhere ? undefined : bringOverLine(managedEnv);
  const onboarding = shouldOnboard(args, {
    isSetUp: demo || isElsewhere || storedChoice !== undefined || await isSetUp({ args, env: managedEnv, saved: config, stored: savedVendors }),
    wasLeft: readOnboardingDismissal(workspaceRoot) !== undefined,
    isElsewhere,
    demo,
  }) && !managedDaemonConfigured;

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
  const trustCeremony = !demo && remoteWorkspace === undefined && trustCardAnswerable && trustCeremonyNeededAfterArgv(trustArgv, { workspaceRoot, env: trustEnv }) && !(await staysUnasked({ workspaceRoot, env: trustEnv }))
    ? buildTrustCeremony({ workspaceRoot, ...(trustGitRoot !== undefined ? { gitRoot: trustGitRoot } : {}) })
    : undefined;

  const branch = gitContext.branch;
  // The level of the last chat stands there from the first picture on; the controller says it for good.
  const levelAtOnce = demo || remoteWorkspace !== undefined || managedDaemonConfigured || !trustCardAnswerable ? undefined
    : keptLevelAtOnce({ workspaceRoot, env: trustEnv }, { args, inSettings: config?.permissionMode, hasCompanyRules: hasManagedSettingsPresent(trustEnv) });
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
    statusLabel: demo ? DEMO_STATUS_LABEL : "ready",
    ...(levelAtOnce === undefined ? {} : { mode: levelAtOnce })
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

  await inputTurn();
  const controller: ChatTuiController = demo
    ? createDemoTuiController()
    : ofWorkspace !== undefined && remoteWorkspace !== undefined
      ? ofWorkspace.createWorkspaceTuiController({ ...remoteWorkspace.options, workspaceRoot: path.resolve(workspaceRoot) })
    : ofDaemon !== undefined
      ? managedConfig !== undefined && managedClient !== undefined
        ? ofDaemon.createManagedTuiController({
            client: managedClient,
            workspaceRoot: path.resolve(workspaceRoot),
            baseUrl: managedConfig.baseUrl,
            credential: { reference: managedEnv[MANAGED_TUI_BEARER_ENV]?.trim() ? MANAGED_TUI_BEARER_ENV : DEPRECATED_MANAGED_TUI_ACCOUNT_BEARER_ENV }
          })
        : ofDaemon.createManagedTuiUnavailableController(
            MANAGED_TUI_AUTH_CONFIGURATION_REQUIRED_MESSAGE
          )
    : createLiveTuiController({
        io: controllerIo,
        args: cfgArgs, typedArgs: args, labelsDemo: true, showsUnsavedSignIn: true, ...(storedChoice !== undefined ? { storedChoice } : {}), ...(payerLine !== undefined ? { payerLine } : {}), ...(bringOver !== undefined ? { bringOver } : {}), ...(config !== undefined ? { leftProvider: savedProviderLeft(args, config.backend) } : {}),
        workspaceRoot: path.resolve(workspaceRoot), keepsLevel: trustCardAnswerable, ...(branch !== undefined ? { branchAtStart: branch } : {}),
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
  await inputTurn();
  registerAutoThemeBackgroundApplier(setAutoThemeBackground);
  inkCountsWideSigns();
  let savedThemeName: string | undefined;
  if (!demo) {
    const env = io.env ?? process.env;
    const isTTY = process.stdin.isTTY === true && process.stdout.isTTY === true;
    if (isTTY && !hooks?.skipOsc11Probe) expectWideSigns(env);
    const preferencesStore = fileTuiPreferencesStore(tuiPreferencesFilePath(env), env);
    const preferences = preferencesStore.load();
    const asksWidths = !hooks?.skipOsc11Probe && startAsksWidths({ env, isTTY, isPlain: args.includes("--plain") || preferences.theme === "plain" });
    const wantsOsc11 = !hooks?.skipOsc11Probe && shouldQueryTerminalBackground({
      theme: preferences.theme,
      env,
      isTTY,
    });
    const ownIo = nodeTerminalBackgroundIo(process.stdin, process.stdout);
    // For the widths alone, when nobody asks for the background.
    if (asksWidths && (!wantsOsc11 || backgroundFromEnvOverride(env) !== undefined)) await queryTerminalBackground(askingWidthsToo(ownIo, true));
    // fast-boot.tsx asked already and waits for nothing: its answer when it is there, and nobody asks twice.
    const answer = hooks?.skipOsc11Probe ? askedBackground()?.answer() : undefined;
    const resolved = answer !== undefined ? { ...answer, source: "osc11" as const } : await resolveTerminalBackground({
      env,
      ...(preferences.backgrounds !== undefined ? { profiles: preferences.backgrounds } : {}),
      ...(wantsOsc11 ? { io: asksWidths ? askingWidthsToo(ownIo) : ownIo } : {}),
    });
    const measured = resolved.colour === undefined || resolved.luma === undefined ? undefined : { background: resolved.background, colour: resolved.colour, luma: resolved.luma };
    const offered = answer !== undefined ? (askedBackground()?.takesGround() === true ? answer.colour : undefined) : wantsOsc11 && resolved.source === "osc11" && measured !== undefined ? await groundOffered(ownIo, measured) : undefined;
    savedThemeName = preferences.theme;
    if (resolved.source === "osc11") setAutoThemeBackground(backgroundWithoutAsking(env, preferences.backgrounds), undefined, backgroundWithoutAsking(env, undefined) === undefined);
    else setAutoThemeBackground(registeredTerminalBackground(resolved), resolved.colour, resolved.source === "profile");
    setTuiColourDepth(drawnColourDepth());
    if (resolved.source === "osc11" && measured !== undefined) terminalHasSaid(measured, offered !== undefined);
    groundIsOffered(offered);
    goByGroundOf(savedThemeName ?? DEFAULT_TUI_THEME_NAME);
    lookIsOn(savedThemeName ?? DEFAULT_TUI_THEME_NAME);
    if (resolved.source === "osc11" && answer === undefined && offered !== undefined) { // an ordinary start writes nothing
      // Only a REAL measurement is worth caching. Fail-soft: a failed save costs the next launch's
      // instant seed, never this session.
      persistTerminalBackgroundProfile(preferencesStore, terminalProfileKey(env), resolved.background);
    }
  }
  // X02 — a launch with no saved theme opens on `auto` (DEFAULT_TUI_THEME_NAME), resolved for the
  // background registered above; the App seeds it as the fallback palette.
  setTuiColourDepth(drawnColourDepth()); const launchTheme = resolveTuiTheme(DEFAULT_TUI_THEME_NAME);

  // R3 — full-screen app mode (message-box.ts): take over the terminal via the alternate-screen buffer so the
  // chat is a contained, immersive app (restored cleanly on exit). The App renders a fixed-height layout (header /
  // bounded transcript / pinned composer + status).
  // The first screen has decided already when it runs; it and this one must open the same way.
  const fullscreen = hooks?.alreadyInAltScreen ?? messageBoxAtBottom(args, demo ? undefined : fileTuiPreferencesStore(tuiPreferencesFilePath(io.env ?? process.env), io.env ?? process.env).load(), process.stdout, io.env ?? process.env);
  const plain = args.includes("--plain");
  const out = process.stdout;
  const altScreen = fullscreen && out.isTTY === true;
  forgetChatScreen();
  // Fast boot (fast-boot.tsx) already has Ink drawing, so a direct TTY write now could land inside a queued
  // frame; there the App's mount turns the input modes on, as before. Otherwise they go on before the first frame.
  const framePainted = hooks?.framePainted === true;
  // GATE-CT-004 — erase the startup indicator before any mode write: those go to the TTY past its stdout guard.
  stopStartupProgress();
  if (altScreen && !hooks?.alreadyInAltScreen) { // enter alt-screen, with the ground of the look, + cursor home
    wearGround(withGround(launchTheme, savedThemeName ?? DEFAULT_TUI_THEME_NAME, true).ground);
    out.write(`${enterScreen()}\x1b[H`);
  }
  const inputModesEnabled = !framePainted && enterTuiTerminalModes(out, false);
  setTuiStdoutNonBlocking(out);
  // The window/tab title: "omega · <task>" instead of "node" (terminal-title.ts). Off without a terminal, in CI, on
  // TERM=dumb and with OMEGA_NO_TERMINAL_TITLE set, and then notifications write no title either.
  const terminalTitle = terminalTitleEnabled({ isTTY: out.isTTY === true, env: io.env ?? process.env })
    ? createTerminalTitle({ write: (sequence) => { out.write(sequence); }, project: nameOnScreen(path.basename(path.resolve(workspaceRoot))) })
    : undefined;
  if (terminalTitle !== undefined) attachTerminalTitle(controller, terminalTitle);
  else silenceTerminalTitle();
  if (altScreen) saysWhatCameBefore(controller);
  else nothingIsKept();
  const originalStop = controller.stop.bind(controller);
  let unmountRenderer: (() => void) | undefined = hooks?.existingUnmount;
  // Set when the screen broke off for good. Several paths then ask for an exit: the broken chat stops its controller while it is
  // taken down, and Ink ends. None of them may report success, whichever comes first.
  let crashText: string | undefined;
  /** The sentence with the command that opens this very chat, once a turn of it is saved. */
  const wayBack = (): string | undefined => {
    const live = currentLiveChatSessionRef();
    const isSaved = /^Saved\b/mu.test(readTuiExitEpilogue(controller)) && sessionLineOnExit(live, true)?.startsWith("Saved") === true;
    return isSaved && live !== undefined ? goesOnHere(live.sessionId, true) : undefined;
  };
  crashWayBackIs(wayBack);
  const hasOwnScreen = (): boolean => viewHasOwnScreen() || ((chatHasOwnScreen() ?? altScreen) && hooks?.leftAltScreen?.() !== true);
  const exitText = createTuiExitText(controller, (text) => { out.write(text); }, (save) => sessionLineOnExit(currentLiveChatSessionRef(), save === "saved", (ownSession) => crashText !== undefined || anotherChatNotice(workspaceRoot, { env: io.env ?? process.env, ownSession }) !== undefined));
  let notSent = "";
  const terminalLifecycle = installTuiLifecycleCleanup({
    controller: { stop: originalStop, ...(controller.shutdown !== undefined ? { shutdown: controller.shutdown.bind(controller) } : {}) }, shutdownTimeoutMs: () => controller.exitLimitMs?.(), beforeTerminate: () => controller.nameLanesLeft?.(),
    freezeRenderer: (isCrash) => {
      try {
        notSent = leaveUnsentWords(managedEnv, { isCrash }); // before the terminal is touched: it can be gone
        if (crashText === undefined) exitText.read();
        unmountRenderer?.();
      } finally { terminalTitle?.close((sequence) => writeTerminalRestore(out, sequence)); } // every exit path (/exit, Ctrl-C, a signal, a crash) gets the terminal's own title back, even when the renderer throws
    },
    afterRestore: () => {
      if (notSent !== "") out.write(notSent);
      if (crashText !== undefined) out.write(crashText);
      exitText.print();
    },
    beforeExit: exitText.flush,
    readsFirst: () => inputTurn().then(inputTurn),
    output: out,
    input: process.stdin,
    get alternateScreen() { return hasOwnScreen(); },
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
    exitArmed = true;
    // Stop rendering before controller callbacks can schedule another frame, then restore and
    // print the saved-session epilogue. Bounded shutdown still defeats a stuck model socket.
    lifecycle.exitProcess(0);
  };

  const exitOnCrash = (detail: string, error?: unknown, recoverable = false): void => {
    if (!recoverable && crashText === undefined) {
      // The card goes away with a screen of its own. The line about the session comes below, once the last save has ended.
      crashText = hasOwnScreen() ? `${formatTuiRenderCrash(error ?? detail, crashWayBack() === START_AGAIN ? START_AGAIN : "")}\n` : "";
      try { exitText.read(); } catch { /* it comes from the chat that broke */ } // now: the chat withdraws it while it is taken down
    }
    // Capture scrubbed crash metadata and hand it to the detached flusher without blocking exit.
    let sent: Promise<unknown> = Promise.resolve();
    try {
      const telemetry = getTelemetryClient({ env: process.env });
      telemetry.captureCrash("tui_crash", error instanceof Error ? error : new Error(detail), { surface: "tui_render" });
      sent = telemetry.flushDetached();
    } catch { /* a report that cannot be made does not keep the chat open */ }
    if (recoverable) {
      sent.catch(() => {});
      return;
    }
    void awaitBounded(sent.then(() => undefined), TUI_SHUTDOWN_TIMEOUT_MS).then(() => {
      // The card is committed by the time this fires; give Ink a tick to flush the frame to the
      // terminal, then take the bounded-exit path with a failure code.
      setTimeout(() => lifecycle.exitProcess(1), 0);
    });
  };

  await historyRead;
  await patternsAhead();
  return {
    ChatAppComponent: ChatApp,
    CrashBoundaryComponent: TuiCrashBoundary,
    appProps: {
      ...(demo ? {} : startNews(io.env ?? process.env, args)),
      controller,
      initialStatus,
      theme: launchTheme,
      onboarding, fromTerminal: true, ...(runsOnNoProvider ? { modelListEnv: withoutProviderKeys(managedEnv) } : {}),
      // First run with nothing to talk to: the login menu opens by itself once trust is answered.
      ...(shouldAutoOpenLoginMenu({ onboarding, args }) ? { autoOpenLoginMenu: true } : {}),
      ...(trustCeremony !== undefined ? { trustCeremony } : {}), ...(io.firstMessage !== undefined ? { initialSubmits: [{ text: io.firstMessage }] } : {}), ...(io.draft !== undefined ? { initialDraft: io.draft } : {}), ...(io.chatList === true ? { opensChatList: true } : {}),
      workspaceRoot: path.resolve(workspaceRoot),
      speechArgs: cfgArgs,
      ...(io.fetch !== undefined ? { speechFetch: io.fetch } : {}),
      ...(fullscreen ? { fullscreen: true, ...(args.includes("--fullscreen") ? { fullscreenByFlag: true } : {}) } : {}),
      ...(plain ? { plain: true } : {}),
      ...(inputModesEnabled ? { inputModesEnabled: true } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}), ...launchMotionProps(io.env ?? process.env, process.stdout.isTTY === true),
      onRenderCrash: exitOnCrash,
    },
    lifecycle,
    disposeRejectionHandler,
    bindUnmount: (unmount) => { unmountRenderer = unmount; },
    openTerminalTitle: () => { terminalTitle?.open(); },
    exitOnCrash,
  };
}

export async function runChatTui(args: readonly string[], io: ChatCommandIo = {}): Promise<number> {
  const first = firstScreen();
  const prepared = await prepareChatTuiLaunch(args, io, first?.hooks);
  if (first !== undefined) return await first.show(prepared); // it is up already, and takes the chat in
  // GATE-CT-004 — the startup indicator has done its job the moment the UI is about to paint. Erase
  // it deterministically here rather than relying on the stdout guard, so no frame can contain a
  // stale elapsed figure above the banner.
  stopStartupProgress();
  prepared.openTerminalTitle();
  const { waitUntilExit, unmount } = render(
    // Audit fix: the app tree sits behind an error boundary so a component throw renders an error
    // card (and exits non-zero via onCrash) instead of vanishing into a silent exit-0.
    createElement(prepared.CrashBoundaryComponent, {
      onCrash: prepared.exitOnCrash
    }, createElement(prepared.ChatAppComponent, prepared.appProps)),
    { exitOnCtrlC: false }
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
      process.stderr.write(`${formatTuiRenderCrash(error, crashWayBack())}\n`);
    } catch {
      // stderr may already be gone; the non-zero exit still tells the truth.
    }
  } finally {
    prepared.disposeRejectionHandler();
    exitCode = prepared.lifecycle.exitProcess(exitCode);
  }
  return exitCode;
}

// (appended so no line above moves): the live session view and the `/cd` relaunch.
import { anotherChatNotice, liveSessionMessagingEnabled, registerLiveSession } from "../live-sessions.js";
import { createOperatorChannel, operatorSocketPath, type OperatorChannel } from "./operator-channel.js";
import { chatRelaunchUnderWay, runChatRelaunch, takeChatRelaunch } from "../chat-relaunch.js"; import { rememberLaunch } from "../go-on-command.js";
import { commandOwnsProcess } from "../../bin-process.js";

/** The live entry of this full-screen chat, closed before a `/cd` relaunch so the old folder's row is gone first. */
let tuiLiveSession: ReturnType<typeof registerLiveSession> | undefined;

/** After a clean exit that `/cd` asked for, run the chat again in its new folder (only when this process owns the terminal). */
function relaunchChatAfterTuiExit(): Promise<number> | undefined {
  const request = takeChatRelaunch();
  if (request === undefined || !commandOwnsProcess()) return chatRelaunchUnderWay();
  tuiLiveSession?.close();
  return runChatRelaunch(request);
}

function endTuiProcess(code: number): void {
  const nextChat = code === 0 ? relaunchChatAfterTuiExit() : undefined;
  if (nextChat === undefined) process.exit(code);
  else void nextChat.then((exitCode) => process.exit(exitCode));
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
  const otherChat = sayOtherChat ? anotherChatNotice(workspaceRoot, { env, ownSession: controller.currentSessionId?.() }) : undefined; // the same chat in two windows has a notice of its own
  const operatorChannel: OperatorChannel | undefined = controller.submitExternal === undefined
    ? undefined
    : createOperatorChannel({
        env,
        sessionId: () => controller.currentSessionId?.(),
        submit: (text) => controller.submitExternal!(text), refusal: () => { const why = controller.externalRefusal?.(); return why === null ? "the chat is not ready for a prompt: it is starting, waits for its setup, or has no working model. Look at its window" : why; }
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
      const say = (): void => handlers.onMessage({ id: "another-chat", role: "system", text: otherChat.replace(/\. Both can change the same files\.[^]*$/u, ". Both can change the same files.") });
      void Promise.resolve(started).then(say, say); // below a resumed conversation, not above it
      return started;
    };
  }
  if (typeof controller.resolveApproval === "function") {
    const resolveApproval = controller.resolveApproval.bind(controller);
    controller.resolveApproval = (id, decision, cause, words) => {
      pending.delete(id);
      live.update({ pendingApprovals: pending.size });
      return resolveApproval(id, decision, cause, words);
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

/** The second screen covers what the start has written (before-chat.ts): the chat says it, below a conversation that is opened again. */
function saysWhatCameBefore(controller: ChatTuiController): void {
  if (typeof controller.start !== "function") return;
  const start = controller.start.bind(controller);
  controller.start = (handlers) => {
    const started = start(handlers);
    let line = 0;
    const say = (): void =>
      chatTells((text) => {
        const words = sanitizeExternalTerminalText(redactSensitiveText(text.replace(/^omega chat: /u, "")));
        handlers.onMessage({ id: `before-chat-${(line += 1)}`, role: "system", text: words });
      });
    void Promise.resolve(started).then(say, say);
    return started;
  };
}

/** `OMEGA_REDUCED_MOTION=1` or a non-TTY stdout starts the session still (see `launchMotionOverride`). */
function launchMotionProps(env: NodeJS.ProcessEnv, stdoutIsTTY: boolean): { readonly motionOverride?: MotionLevel } {
  const motionOverride = launchMotionOverride(env, stdoutIsTTY);
  return motionOverride !== undefined ? { motionOverride } : {};
}

// Imported last (imports are hoisted) so the cited line numbers above keep their place.
import { prepareSandboxProbes } from "@omega/core";
import { patternsAhead } from "./patterns-ahead.js";
import { shouldAutoOpenLoginMenu } from "./first-run-login.js";
import { isSetUp } from "../set-up.js";
import { bringOverLine } from "../bring-over-line.js";
import { launchMotionOverride, type MotionLevel } from "./motion.js";
import { attachTerminalTitle, createTerminalTitle, silenceTerminalTitle, terminalTitleEnabled } from "./terminal-title.js";

/**
 * A terminal can go away without a SIGHUP (its host closes it, or the chat is not in the session it controls). Then the
 * only sign is that its input ends: an idle chat writes nothing, so no write fails, and it ran on without a terminal.
 */
function whenTerminalIsGone(input: TuiLifecycleInput, hangUp: () => void): () => void {
  if (input.isTTY !== true || input.on === undefined) return () => {};
  const onError = (error: NodeJS.ErrnoException): void => {
    if (!isTerminalGone(error)) throw error;
    hangUp();
  };
  input.on("end", hangUp);
  input.on("error", onError);
  return () => {
    input.removeListener?.("end", hangUp);
    input.removeListener?.("error", onError);
  };
}
import { addedEndpointChoice, agreedEnvKey, chatRouteNamed, personChatChoice, storedChatVendors, withoutProviderKeys, type StoredChatChoice } from "../unnamed-model.js";
import { startModel } from "../start-default-model.js";
import { startedWithArgs } from "../kept-backend.js"; import { argsWithNamedProvider, savedProviderLeft, savedSignInLine } from "../line-model-target.js";
import { chatHasOwnScreen, forgetChatScreen, viewHasOwnScreen } from "./use-own-screen.js";
import { firstScreen } from "../first-screen.js";
import { goesOnHere } from "../chat-to-copy.js";
import { chatTells, nothingIsKept } from "../before-chat.js";
import { redactSensitiveText } from "../local-diagnostics.js";
import { nameOnScreen, sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import { unlistedProvider } from "../../connect/model-registry-providers.js";
import { askedBackground, groundOffered } from "./background-question.js"; import { parseChatUserId } from "../chat-user-id.js";
import { enterScreen, groundIsOffered, leaveScreen, lookIsOn, wearGround } from "./own-ground.js";
import { readHistoryAhead, tuiInputHistoryFilePath } from "./input-history-store.js";
