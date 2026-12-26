import { cliVersion } from "../cli-version.js";
import { ownField, regExpTest } from "../own-fields.js";
/**
 * @module telemetry/client
 *
 * Non-blocking PostHog `/batch/` client for Omega CLI/TUI product analytics
 * and scrubbed crash reporting. Guarantees zero network calls and zero disk
 * writes when telemetry is disabled, caches resolved config (avoiding per-event
 * sync disk reads), persists crash events synchronously to the capped offline
 * queue so crashes survive abrupt exit, and uses unref'd timers. At exit it
 * never waits on the network: {@link TelemetryClient.flushDetached} queues the
 * events on disk and hands them to a detached flusher (detached-flush.ts).
 */
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { stat } from "node:fs/promises";
import os from "node:os";
import {
  maySendTelemetry,
  ensureTelemetryInstallId,
  getTelemetryConfigEpoch,
  isCiEnvironment,
  omegaHomeDirectory,
  resolveTelemetryConfig,
  type ResolvedTelemetryConfig,
  type ResolveTelemetryOptions,
} from "./config.js";
import { crashHookContext } from "./crash-hook.js";
import { buildScrubbedCrashReport, type CrashScrubOptions } from "./crash-scrub.js";
import {
  DETACHED_SEND_TIMEOUT_MS,
  fetchUntil,
  postTelemetryBatch,
  spawnDetachedFlush,
  type SpawnDetachedFlushOptions,
} from "./detached-flush.js";
import {
  appendToTelemetryQueue,
  loadTelemetryQueue,
  MAX_TELEMETRY_QUEUE_EVENTS,
  removeFromTelemetryQueue,
  removeQueueCopy,
  writeQueueCopy,
  type QueuedTelemetryEvent,
} from "./queue.js";
import { sanitizeTelemetryProperties, type TelemetryEventName } from "./schema.js";

export const DEFAULT_EXIT_FLUSH_TIMEOUT_MS = 500;
const AUTO_FLUSH_BATCH_SIZE = 20;
const AUTO_FLUSH_INTERVAL_MS = 30_000;
/** After failed sends in a row an open chat skips 0, 1, 3, 7 and then always this many runs of the timer (8 minutes). */
const MOST_TIMER_RUNS_SKIPPED = 15;
const MAX_BREADCRUMBS = 10;

export interface TelemetryClientOptions extends ResolveTelemetryOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly version?: string;
  readonly sessionId?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly isTty?: boolean;
  /** Starts the detached flusher at exit. Default: detached-flush.ts's spawnDetachedFlush. */
  readonly spawnDetachedFlush?: (options: SpawnDetachedFlushOptions) => Promise<boolean>;
  /** This process's pid and parent pid. Default: process.pid and process.ppid. */
  readonly processIds?: { readonly pid: number; readonly ppid: number };
}

export interface TelemetryClient {
  readonly isEnabled: () => boolean;
  /** Also obey `"telemetry": false` of the project in this folder, from now on. */
  readonly addWorkspaceRoot: (root: string) => void;
  readonly getConfig: () => ResolvedTelemetryConfig;
  readonly capture: (
    event: TelemetryEventName,
    properties?: Readonly<Record<string, unknown>>,
  ) => void;
  readonly captureCrash: (
    event: "tui_crash" | "cli_crash",
    error: unknown,
    extra?: Readonly<Record<string, unknown>>,
    scrubOptions?: CrashScrubOptions,
  ) => void;
  readonly flush: (options?: { readonly timeoutMs?: number }) => Promise<boolean>;
  /**
   * The exit path: write pending events to the disk queue and start a detached flusher to send them. Never
   * waits on the network, and starts nothing when telemetry is off. Resolves to whether a flusher started.
   */
  readonly flushDetached: () => Promise<boolean>;
  readonly dispose: () => void;
  readonly getPendingCount: () => number;
}

function detectInstallMethod(env: NodeJS.ProcessEnv): string {
  if (
    env["HOMEBREW_PREFIX"] ||
    process.argv[1]?.includes("/homebrew/") ||
    process.argv[1]?.includes("/Cellar/")
  ) {
    return "homebrew";
  }
  if (env["npm_execpath"]?.includes("npx") || env["npm_lifecycle_event"]) {
    return "npm";
  }
  if (process.argv[1]?.includes("node_modules")) {
    return "npm";
  }
  return "source";
}

function detectTerminalKind(env: NodeJS.ProcessEnv): string {
  const termProgram = env["TERM_PROGRAM"]?.trim();
  if (termProgram) return termProgram.slice(0, 48);
  const term = env["TERM"]?.trim();
  if (term) return term.slice(0, 48);
  return "unknown";
}

function detectTerminalSizeBucket(): string {
  const cols = typeof process.stdout.columns === "number" ? process.stdout.columns : undefined;
  const rows = typeof process.stdout.rows === "number" ? process.stdout.rows : undefined;
  if (cols === undefined || rows === undefined) return "unknown";
  if (cols < 90 || rows < 28) return "small";
  if (cols < 140) return "medium";
  return "large";
}

function detectSafeLocale(env: NodeJS.ProcessEnv): string {
  const raw = (env["LC_ALL"] || env["LC_MESSAGES"] || env["LANG"] || "").trim();
  const base = raw.split(".")[0]?.replace(/_/gu, "-") ?? "";
  return regExpTest(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u, base) ? base : "unknown";
}

export function createTelemetryClient(options: TelemetryClientOptions = {}): TelemetryClient {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const resolveOpts: ResolveTelemetryOptions = {
    ...(options.allowInTest !== undefined ? { allowInTest: options.allowInTest } : {}),
  };
  const workspaceRoots = new Set(options.workspaceRoot !== undefined ? [options.workspaceRoot] : []);

  let buffer: QueuedTelemetryEvent[] = [];
  const breadcrumbs: string[] = [];
  let flushTimer: ReturnType<typeof setInterval> | undefined;
  let flushing = false;
  /** Events of an open chat that are on their way or wait for the next send. `copy` is a file with the same events. */
  let unsent: QueuedTelemetryEvent[] = [];
  let copy: string | undefined;
  /** Ends the run of the timer that is under way: an exit does not wait for it. */
  let background: AbortController | undefined;
  let failedSends = 0;
  let timerRunsToSkip = 0;
  let cachedConfig: ResolvedTelemetryConfig | undefined;
  let cachedEpoch = -1;
  let cachedInstallId: string | undefined;

  const currentConfig = (): ResolvedTelemetryConfig => {
    const epoch = getTelemetryConfigEpoch();
    if (cachedConfig !== undefined && cachedEpoch === epoch) {
      return cachedConfig;
    }
    cachedConfig = resolveTelemetryConfig(env, { ...resolveOpts, workspaceRoots: [...workspaceRoots] });
    cachedEpoch = epoch;
    if (cachedConfig.installId !== undefined) {
      cachedInstallId = cachedConfig.installId;
    }
    return cachedConfig;
  };

  const addWorkspaceRoot = (root: string): void => {
    if (workspaceRoots.has(root)) return;
    workspaceRoots.add(root);
    cachedConfig = undefined; // this project may have telemetry off
  };

  const commonEnvelope = (): Record<string, unknown> => ({
    ...(options.version !== undefined ? { omega_version: options.version } : {}),
    os: process.platform,
    arch: os.arch(),
    node_version: process.version,
    install_method: detectInstallMethod(env),
    terminal_kind: detectTerminalKind(env),
    terminal_size_bucket: detectTerminalSizeBucket(),
    is_tty: options.isTty ?? process.stdout.isTTY === true,
    is_ci: isCiEnvironment(env),
    locale: detectSafeLocale(env),
    ...(() => {
      const sid = ownField(options, "sessionId");
      return sid !== undefined ? { session_id: sid } : {};
    })(),
  });

  const recordBreadcrumb = (name: string): void => {
    breadcrumbs.push(name);
    if (breadcrumbs.length > MAX_BREADCRUMBS) {
      breadcrumbs.splice(0, breadcrumbs.length - MAX_BREADCRUMBS);
    }
  };

  const ensureTimer = (): void => {
    if (flushTimer !== undefined) return;
    flushTimer = setInterval(() => {
      const isDue = timerRunsToSkip === 0;
      if (!isDue) timerRunsToSkip -= 1;
      sendInBackground(isDue);
    }, AUTO_FLUSH_INTERVAL_MS);
    if (typeof flushTimer.unref === "function") {
      flushTimer.unref();
    }
  };

  const enqueueItem = (
    event: TelemetryEventName,
    properties?: Readonly<Record<string, unknown>>,
  ): QueuedTelemetryEvent | undefined => {
    const cfg = currentConfig();
    // With no ingest key (a source build without OMEGA_POSTHOG_KEY) nothing could ever be sent, so
    // nothing is recorded either: no install id, no queue file.
    if (!cfg.enabled || !cfg.apiKey) return undefined;
    recordBreadcrumb(event);
    const installId = cachedInstallId ?? cfg.installId ?? ensureTelemetryInstallId(env);
    cachedInstallId = installId;
    const cleanProps = sanitizeTelemetryProperties(event, properties, commonEnvelope());
    const item: QueuedTelemetryEvent = {
      uuid: randomUUID(),
      event,
      distinct_id: installId,
      timestamp: new Date(now()).toISOString(),
      properties: {
        ...cleanProps,
        $process_person_profile: false,
      },
    };
    buffer.push(item);
    if (buffer.length > MAX_TELEMETRY_QUEUE_EVENTS) {
      buffer = buffer.slice(buffer.length - MAX_TELEMETRY_QUEUE_EVENTS);
    }
    return item;
  };

  const capture = (
    event: TelemetryEventName,
    properties?: Readonly<Record<string, unknown>>,
  ): void => {
    const item = enqueueItem(event, properties);
    if (item === undefined) return;
    ensureTimer();
    // After a failed send only the timer tries again.
    if (buffer.length >= AUTO_FLUSH_BATCH_SIZE) sendInBackground(failedSends === 0);
  };

  const captureCrash = (
    event: "tui_crash" | "cli_crash",
    error: unknown,
    extra?: Readonly<Record<string, unknown>>,
    scrubOptions?: CrashScrubOptions,
  ): void => {
    cachedConfig = undefined; // a crash goes to disk at once: read every off switch again
    const cfg = currentConfig();
    if (!cfg.enabled) return;
    const report = buildScrubbedCrashReport(error, {
      ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
      ...(scrubOptions ?? {}),
    });
    const item = enqueueItem(event, {
      ...(extra ?? {}),
      error_name: report.errorName,
      error_message: report.errorMessage,
      stack_trace: report.stackTrace,
      crash_fingerprint: report.crashFingerprint,
      breadcrumbs: [...breadcrumbs],
    });
    if (item === undefined) return;
    // Persist crashes synchronously to the bounded disk queue so abrupt process exit
    // (e.g. after uncaughtExceptionMonitor) never drops the scrubbed crash report.
    appendToTelemetryQueue([item], env, now());
    ensureTimer();
  };

  /** Whether a place is there. The settings are read at once, as everywhere: ask here first, where nothing waits for the drive. */
  const answers = (place: string): Promise<boolean> => stat(place).then(() => true, () => false);

  /**
   * One run while the program goes on. It asks the disk only in ways that hold nothing up: a drive that does not answer
   * costs events and never the chat. The events are sent from memory, with the flusher's time and not that of an exit, so a
   * slow line answers within it. Until they have arrived, a copy on disk outlives a chat that is killed. Each event keeps
   * its uuid, so one that arrived although its answer was lost counts once. True unless a send failed.
   */
  const sendOnce = async (isDue: boolean, stop: AbortSignal): Promise<boolean> => {
    const isCopyThere = await answers(copy ?? omegaHomeDirectory(env));
    if (stop.aborted) return true;
    if (copy !== undefined && !isCopyThere) unsent = []; // another process sends them now, or has deleted them
    cachedConfig = undefined; // telemetry may have been turned off since the events were kept
    const cfg = currentConfig();
    const isOn = cfg.enabled && cfg.apiKey !== "";
    if (isOn && !maySendTelemetry(cfg)) return true; // the events wait in memory until the person has been told
    const hasNew = isOn && buffer.length > 0;
    unsent = isOn ? [...unsent, ...buffer].slice(-MAX_TELEMETRY_QUEUE_EVENTS) : [];
    buffer = [];
    const events = unsent;
    const renewCopy = async (): Promise<void> => {
      const newCopy = await writeQueueCopy(events, env);
      if (newCopy === undefined) return;
      const old = stop.aborted ? newCopy : copy; // an exit has written these events to the disk queue
      if (!stop.aborted) copy = newCopy;
      await removeQueueCopy(old);
    };
    const [isSent] = await Promise.all([
      isDue && events.length > 0
        ? postTelemetryBatch(cfg, events, DETACHED_SEND_TIMEOUT_MS, fetchUntil(stop, fetchImpl))
        : undefined,
      hasNew ? renewCopy() : undefined,
    ]);
    if (isSent !== true) await answers(omegaHomeDirectory(env));
    if (stop.aborted) return true;
    cachedConfig = undefined;
    if (isSent !== true && currentConfig().enabled) return isSent === undefined;
    const old = copy;
    copy = undefined;
    unsent = [];
    await removeQueueCopy(old); // last: what follows a wait may belong to a later run
    return true;
  };

  const sendInBackground = (isDue: boolean): void => {
    if (background !== undefined || typeof fetchImpl !== "function") return;
    if (buffer.length === 0 && unsent.length === 0) return;
    const run = new AbortController();
    background = run;
    void sendOnce(isDue, run.signal)
      .catch(() => false)
      .then((isSent) => {
        if (run.signal.aborted) return;
        background = undefined;
        run.abort(); // the body of the reply is not read: left open, it would hold the exit
        if (!isDue) return;
        failedSends = isSent ? 0 : failedSends + 1;
        const pause = 2 ** (failedSends - 1) - 1;
        timerRunsToSkip = isSent ? 0 : Math.min(pause, MOST_TIMER_RUNS_SKIPPED);
      });
  };

  const flush = async (flushOpts?: { readonly timeoutMs?: number }): Promise<boolean> => {
    cachedConfig = undefined; // telemetry may have been turned off since the events were kept
    const cfg = currentConfig();
    if (!cfg.enabled) {
      buffer = [];
      return false;
    }
    if (buffer.length === 0) return true;
    // If no API key is configured (e.g. local dev checkout without build-injected key), do not make network requests.
    if (!cfg.apiKey || typeof fetchImpl !== "function") {
      buffer = [];
      return false;
    }
    if (flushing || !maySendTelemetry(cfg)) return false;
    flushing = true;
    const toSend = buffer;
    buffer = [];
    const timeoutMs = Math.min(
      Math.max(10, flushOpts?.timeoutMs ?? DEFAULT_EXIT_FLUSH_TIMEOUT_MS),
      5_000,
    );
    try {
      const ok = await postTelemetryBatch(cfg, toSend, timeoutMs, fetchImpl);
      // The disk queue belongs to the detached flusher: a sent crash (persisted when captured) leaves it, and
      // a failed batch joins it for the flusher to send.
      if (ok) removeFromTelemetryQueue(toSend, env, now());
      else appendToTelemetryQueue(toSend, env, now());
      return ok;
    } finally {
      flushing = false;
    }
  };

  const flushDetached = async (): Promise<boolean> => {
    background?.abort(); // what it was sending is still in `unsent`
    background = undefined;
    const mine = [...unsent, ...buffer];
    unsent = [];
    buffer = [];
    cachedConfig = undefined;
    const cfg = currentConfig();
    const isOn = maySendTelemetry(cfg);
    // Before any wait: after an uncaught error the process ends right after this call.
    if (isOn) appendToTelemetryQueue(mine, env, now());
    try {
      if (copy !== undefined) rmSync(copy, { force: true });
    } catch {
      // It stays, and a flusher finds each event twice under one id.
    }
    copy = undefined;
    if (!isOn) return false;
    // As a container's main process (pid 1, or the child of an init such as tini) or a service under systemd,
    // this exit takes the whole process tree down, the detached flusher with it: send here, bounded, instead,
    // with the offline queue (crash reports, earlier failed sends) included.
    const ids = options.processIds ?? { pid: process.pid, ppid: process.ppid };
    if (ids.pid === 1 || ids.ppid === 1) {
      const onDisk = loadTelemetryQueue(env, now());
      const saved = new Set(onDisk.map(({ uuid }) => uuid));
      buffer = [...onDisk, ...mine.filter(({ uuid }) => !saved.has(uuid))]; // not on disk: a home that cannot be written to
      await flush({ timeoutMs: DEFAULT_EXIT_FLUSH_TIMEOUT_MS });
      return false;
    }
    return await (options.spawnDetachedFlush ?? spawnDetachedFlush)({ env, nowMs: now() });
  };

  const dispose = (): void => {
    if (flushTimer !== undefined) {
      clearInterval(flushTimer);
      flushTimer = undefined;
    }
  };

  return {
    isEnabled: () => currentConfig().enabled,
    addWorkspaceRoot,
    getConfig: currentConfig,
    capture,
    captureCrash,
    flush,
    flushDetached,
    dispose,
    getPendingCount: () => buffer.length,
  };
}

let singletonClient: TelemetryClient | undefined;

export function getTelemetryClient(options?: TelemetryClientOptions): TelemetryClient {
  if (singletonClient === undefined) {
    // The first caller decides: in a chat that is not always one that names the version, and every event needs it.
    // Nor always one that names the project, whose `"telemetry": false` counts for each event: the hook knows it.
    const { workspaceRoot } = crashHookContext();
    singletonClient = createTelemetryClient({ version: cliVersion(), ...(workspaceRoot !== undefined ? { workspaceRoot } : {}), ...options });
  } else if (options?.workspaceRoot !== undefined) {
    singletonClient.addWorkspaceRoot(options.workspaceRoot);
  }
  return singletonClient;
}

export function resetTelemetryClientForTests(): void {
  singletonClient?.dispose();
  singletonClient = undefined;
}
