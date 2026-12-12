// Scheduled & idle-time Memory Dreaming host runner for `omega serve` (C0125).
// Wires `@omega/core`'s `DreamingEngine` + `DreamScheduler` into the agent-server lifecycle so saved
// schedules (`omega memory dream schedule --enable`) genuinely fire on cron and idle triggers,
// reset their idle window on live server activity, and stop cleanly on drain/shutdown.

import { existsSync } from "node:fs";
import path from "node:path";
import {
  DreamingEngine,
  DreamScheduler,
  FileMemoryStore,
  type DreamReceipt,
  type DreamSchedulerOptions,
  type DreamStatus,
  type DreamTickResult,
  type MemoryStore
} from "@omega/core";

/** Configuration for background memory dreaming inside `omega serve`. */
export interface ServeMemoryDreamingOptions {
  /** Explicitly disable scheduled memory dreaming when `false`. */
  readonly enabled?: boolean;
  /** Optional explicit memory store (overrides `projectMemory` / `omegaMemoryStore` / `.omega/memory.json`). */
  readonly store?: MemoryStore;
  /** Optional file path for a FileMemoryStore (derives `<storeFilePath>.dream-schedule.json`). */
  readonly storeFilePath?: string;
  /** Optional explicit persisted schedule JSON path. */
  readonly configPath?: string;
  /** Optional state directory for receipts & single-flight locks. */
  readonly stateDir?: string;
  /** Initial schedule config (overridden if `configPath` exists on disk during `loadConfig`). */
  readonly initialConfig?: DreamSchedulerOptions["initialConfig"];
  /** Background polling interval in ms (default: 60_000). */
  readonly pollIntervalMs?: number;
  /** Deterministic clock for testing (default: wall clock ISO). */
  readonly now?: () => string;
  /** Optional error observer for failed scheduled ticks. */
  readonly onError?: (error: unknown) => void;
  /** Optional completion observer invoked whenever a scheduled/idle dream cycle completes. */
  readonly onDreamCompleted?: (result: { readonly reason: "cron" | "idle"; readonly receipt: DreamReceipt }) => void;
}

/** Lifecycle controller wrapping a project's background {@link DreamScheduler}. */
export interface ServeMemoryDreaming {
  readonly scheduler: DreamScheduler;
  /** Start the background polling loop (idempotent; no-op in check containers). */
  start(): void;
  /** Stop the background polling loop and wait for any in-flight dream cycle to settle. */
  stop(): Promise<void>;
  /** Record live server/memory activity to reset the idle-time trigger window. */
  recordActivity(atIso?: string): void;
  /** Trigger an immediate schedule check (useful for tests and manual pokes). */
  checkAndRun(nowIso?: string): Promise<DreamTickResult>;
  /** Current dreaming scheduler status snapshot. */
  status(nowIso?: string): Promise<DreamStatus>;
}

/** Dependencies and project paths required to wire background memory dreaming for `omega serve`. */
export interface CreateServeMemoryDreamingInput {
  readonly projectRoot: string;
  readonly storePath: string;
  readonly projectMemory?: MemoryStore | undefined;
  readonly projectMemoryStorePath?: string | undefined;
  readonly omegaMemoryStore?: MemoryStore | undefined;
  readonly checkRun: boolean;
  readonly options?: ServeMemoryDreamingOptions | undefined;
}

function own<T, K extends keyof T>(obj: T | undefined, key: K): T[K] | undefined {
  if (obj === undefined || obj === null || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/**
 * Resolve and prepare the `DreamScheduler` for an agent server instance, returning `undefined`
 * when dreaming is explicitly disabled, running inside a check container, or no memory store /
 * saved dream schedule is configured for this project.
 */
export async function createServeMemoryDreaming(
  input: CreateServeMemoryDreamingInput
): Promise<ServeMemoryDreaming | undefined> {
  if (input.checkRun) return undefined;
  const opts = input.options;
  if (own(opts, "enabled") === false) return undefined;

  const explicitStore = own(opts, "store");
  const explicitStoreFilePath = own(opts, "storeFilePath");
  const explicitConfigPath = own(opts, "configPath");
  const explicitStateDir = own(opts, "stateDir");
  const defaultProjectMemoryFile = path.join(input.projectRoot, ".omega", "memory.json");
  const defaultProjectScheduleFile = `${defaultProjectMemoryFile}.dream-schedule.json`;
  const serveStateDir = path.dirname(path.resolve(input.storePath));

  let store: MemoryStore | undefined = explicitStore;
  let storeFilePath: string | undefined = explicitStoreFilePath !== undefined ? path.resolve(explicitStoreFilePath) : undefined;
  let stateDir: string | undefined = explicitStateDir !== undefined ? path.resolve(explicitStateDir) : undefined;
  let configPath: string | undefined = explicitConfigPath !== undefined ? path.resolve(explicitConfigPath) : undefined;

  if (store === undefined) {
    if (storeFilePath !== undefined) {
      store = new FileMemoryStore(storeFilePath, { graph: true });
    } else if (input.projectMemory !== undefined) {
      store = input.projectMemory;
      if (input.projectMemoryStorePath !== undefined) {
        storeFilePath = path.resolve(input.projectMemoryStorePath);
      } else {
        stateDir ??= serveStateDir;
      }
    } else if (input.omegaMemoryStore !== undefined) {
      const hostSchedulePath = configPath ?? path.join(serveStateDir, "memory-dream-schedule.json");
      if (opts !== undefined || existsSync(hostSchedulePath)) {
        store = input.omegaMemoryStore;
        stateDir ??= serveStateDir;
        configPath ??= hostSchedulePath;
      }
    } else if (opts !== undefined || existsSync(defaultProjectScheduleFile)) {
      storeFilePath = defaultProjectMemoryFile;
      store = new FileMemoryStore(storeFilePath, { graph: true });
    }
  } else if (storeFilePath === undefined && stateDir === undefined) {
    stateDir = serveStateDir;
  }

  if (store === undefined) return undefined;

  const engine = new DreamingEngine({
    store,
    ...(storeFilePath !== undefined ? { storeFilePath } : {}),
    ...(stateDir !== undefined ? { stateDir } : {})
  });
  const initialConfig = own(opts, "initialConfig");
  const pollIntervalMs = own(opts, "pollIntervalMs");
  const now = own(opts, "now");
  const onError = own(opts, "onError");
  const onDreamCompleted = own(opts, "onDreamCompleted");

  const scheduler = new DreamScheduler({
    engine,
    ...(configPath !== undefined ? { configPath } : {}),
    ...(initialConfig !== undefined ? { initialConfig } : {}),
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
    ...(now !== undefined ? { now } : {}),
    ...(onDreamCompleted !== undefined ? { onDreamCompleted } : {}),
    onError: (error) => {
      if (onError !== undefined) {
        onError(error);
      } else {
        process.stderr.write(`omega serve: scheduled memory dreaming tick failed: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
  });
  await scheduler.loadConfig();

  return {
    scheduler,
    start: () => {
      scheduler.start();
    },
    stop: async () => {
      scheduler.stop();
      await scheduler.waitForInflight();
    },
    recordActivity: (atIso?: string) => {
      scheduler.recordActivity(atIso);
    },
    checkAndRun: (nowIso?: string) => scheduler.checkAndRun(nowIso),
    status: (nowIso?: string) => scheduler.status(nowIso)
  };
}
