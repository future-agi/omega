/**
 * @module telemetry/detached-flush
 *
 * Delivery of queued telemetry without holding the CLI's exit. At exit the client writes its events to the disk
 * queue and starts this same program again as a detached background process (the flusher), which sends the queue
 * with a generous timeout and exits on its own. The command the user ran never waits on the network.
 *
 * A lock file next to the queue lets only one flusher run at a time, so a burst of short commands starts at most
 * one process; a lock older than {@link FLUSH_LOCK_STALE_MS} (a flusher that was killed) is taken over. The flusher
 * claims the queue by renaming it, so events added while it sends are never deleted with the sent batch.
 */
import { spawn, type ChildProcess } from "../own-programs.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  omegaHomeDirectory,
  resolveTelemetryConfig,
  type ResolvedTelemetryConfig,
} from "./config.js";
import {
  claimTelemetryQueue,
  claimedTelemetryQueues,
  readClaimedTelemetryQueue,
  returnClaimedTelemetryQueue,
  telemetryQueuePath,
  type QueuedTelemetryEvent,
} from "./queue.js";

/** The hidden argument that starts the program as the flusher (packages/cli/src/index.ts). */
export const TELEMETRY_FLUSH_ARG = "--omega-internal-telemetry-flush";
/** Set in the flusher's environment: the lock it owns. Its presence also stops a flusher from starting another. */
export const TELEMETRY_FLUSH_TOKEN_ENV = "OMEGA_TELEMETRY_FLUSH_TOKEN";
/** How long one send may take in the flusher. Nobody waits on it, so it can cover a slow cold connection. */
export const DETACHED_SEND_TIMEOUT_MS = 5_000;
/** The flusher exits by itself after this long, whatever it is waiting on. */
export const FLUSH_CHILD_DEADLINE_MS = 30_000;
/** A lock older than this belongs to a flusher that died; the next exit takes it over. */
export const FLUSH_LOCK_STALE_MS = 60_000;
/** Queue files the flusher sends per run: one, plus what other commands queued while it sent. */
const MAX_SEND_ROUNDS = 6;

export function telemetryFlushLockPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(omegaHomeDirectory(env), "telemetry-flush.lock");
}

/** Take the flusher lock. Returns its token, or undefined when a live flusher holds it. */
export function acquireFlushLock(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): string | undefined {
  const lockPath = telemetryFlushLockPath(env);
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
      writeFileSync(lockPath, token, { encoding: "utf8", mode: 0o600, flag: "wx" });
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
      let ageMs: number;
      try {
        ageMs = nowMs - statSync(lockPath).mtimeMs;
      } catch {
        continue; // released between the two calls: try again
      }
      if (ageMs < FLUSH_LOCK_STALE_MS) return undefined;
      try {
        rmSync(lockPath, { force: true });
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** Release the lock, only if it is still the one `token` took (a stale lock may have been taken over). */
export function releaseFlushLock(token: string, env: NodeJS.ProcessEnv = process.env): void {
  const lockPath = telemetryFlushLockPath(env);
  try {
    if (readFileSync(lockPath, "utf8") === token) rmSync(lockPath, { force: true });
  } catch {
    // already gone
  }
}

/** What child_process.spawn takes: the command that runs this program again. */
export interface FlusherCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface SpawnDetachedFlushOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly nowMs?: number;
  /** The command that runs this program with `args`. Default: module-scope.ts's currentProcessCommand. */
  readonly processCommand?: (args: readonly string[]) => FlusherCommand | Promise<FlusherCommand>;
  readonly spawnImpl?: (
    command: string,
    args: readonly string[],
    options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  ) => ChildProcess;
}

async function currentProcessCommand(args: readonly string[]): Promise<FlusherCommand> {
  // The one module that may decide how omega starts itself (scripts/release/load-sites.mjs). Loaded only here,
  // when a flusher is about to start, so other commands never load it.
  const scope = await import("@omega/studio/module-scope");
  return scope.currentProcessCommand(args);
}

function spawnDetached(
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): ChildProcess {
  return spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
}

/**
 * Start a detached flusher when the disk queue holds events and no flusher is running. Never waits for it. The
 * caller has already checked that telemetry is on and has a key. Returns whether a flusher was started.
 */
export async function spawnDetachedFlush(options: SpawnDetachedFlushOptions): Promise<boolean> {
  const { env } = options;
  if (env[TELEMETRY_FLUSH_TOKEN_ENV] !== undefined) return false;
  if (!existsSync(telemetryQueuePath(env))) return false;
  let again: FlusherCommand;
  try {
    again = await (options.processCommand ?? currentProcessCommand)([TELEMETRY_FLUSH_ARG]);
  } catch {
    return false;
  }
  // Taken only now, after the await: a process that dies meanwhile (a crash) leaves no lock behind.
  const token = acquireFlushLock(env, options.nowMs ?? Date.now());
  if (token === undefined) return false;
  try {
    const child = (options.spawnImpl ?? spawnDetached)(again.command, again.args, {
      cwd: omegaHomeDirectory(env),
      env: { ...env, [TELEMETRY_FLUSH_TOKEN_ENV]: token },
    });
    child.on("error", () => releaseFlushLock(token, env));
    child.unref();
    return true;
  } catch {
    releaseFlushLock(token, env);
    return false;
  }
}

/** POST one batch to PostHog's `/batch/` endpoint. True on a 2xx reply; false on any error or timeout. */
export async function postTelemetryBatch(
  cfg: Pick<ResolvedTelemetryConfig, "host" | "apiKey">,
  batch: readonly QueuedTelemetryEvent[],
  timeoutMs: number,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  try {
    const response = await fetchImpl(`${cfg.host}/batch/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: cfg.apiKey, batch }),
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface TelemetryFlushChildOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly allowInTest?: boolean;
  readonly nowMs?: () => number;
}

/**
 * The flusher's work: send the disk queue, then release the lock its parent took. Sends nothing when telemetry
 * has been turned off since the parent queued the events. Returns the number of events delivered.
 */
export async function runTelemetryFlushChild(options: TelemetryFlushChildOptions): Promise<number> {
  const { env } = options;
  const now = options.nowMs ?? (() => Date.now());
  let token = env[TELEMETRY_FLUSH_TOKEN_ENV];
  let delivered = 0;
  try {
    const resolveOptions = { allowInTest: options.allowInTest ?? false };
    const cfg = resolveTelemetryConfig(env, resolveOptions);
    if (!cfg.enabled || !cfg.apiKey) return 0;
    for (const orphan of claimedTelemetryQueues(env)) {
      returnClaimedTelemetryQueue(orphan, env, now());
    }
    for (let round = 0; round < MAX_SEND_ROUNDS; round += 1) {
      // `omega telemetry off` while this runs stops the next send.
      if (round > 0 && !resolveTelemetryConfig(env, resolveOptions).enabled) break;
      const claimed = claimTelemetryQueue(env);
      if (claimed === undefined) {
        // A command that exits while this flusher holds the lock queues its events and starts nothing. So release
        // the lock, then look once more: events queued before the release are found here, and a command that
        // queues after it takes the lock and starts its own flusher.
        if (token !== undefined) releaseFlushLock(token, env);
        token = undefined;
        if (!existsSync(telemetryQueuePath(env))) break;
        token = acquireFlushLock(env, now());
        if (token === undefined) break; // another flusher has started
        continue;
      }
      const events = readClaimedTelemetryQueue(claimed, now());
      if (
        events.length > 0 &&
        !(await postTelemetryBatch(cfg, events, DETACHED_SEND_TIMEOUT_MS, options.fetchImpl))
      ) {
        returnClaimedTelemetryQueue(claimed, env, now());
        break;
      }
      rmSync(claimed, { force: true });
      delivered += events.length;
    }
    return delivered;
  } finally {
    if (token !== undefined) releaseFlushLock(token, env);
  }
}

/** The flusher process's entry (packages/cli/src/index.ts): bounded by {@link FLUSH_CHILD_DEADLINE_MS}. */
export async function telemetryFlushChildMain(): Promise<void> {
  const deadline = setTimeout(() => process.exit(0), FLUSH_CHILD_DEADLINE_MS);
  deadline.unref();
  try {
    await runTelemetryFlushChild({ env: process.env });
  } catch {
    // Telemetry never reports its own failures.
  }
}

/** `fetchImpl` until `stop` is aborted: from then on a send fails at once, also one that is under way. */
export function fetchUntil(stop: AbortSignal, fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const signal = init?.signal ? AbortSignal.any([init.signal, stop]) : stop;
    signal.throwIfAborted();
    let end = (): void => undefined;
    const ended = new Promise<never>((_, reject) => {
      end = () => reject(signal.reason);
      signal.addEventListener("abort", end, { once: true });
    });
    try {
      return await Promise.race([fetchImpl(input, { ...init, signal }), ended]);
    } finally {
      signal.removeEventListener("abort", end);
    }
  };
}

/**
 * Sends the disk queue from a process that goes on running, as the flusher does and under its lock, so only one process
 * sends it. False when events are left there because the send failed.
 */
export async function sendQueueWhileRunning(options: TelemetryFlushChildOptions): Promise<boolean> {
  const { env } = options;
  if (env[TELEMETRY_FLUSH_TOKEN_ENV] !== undefined) return true;
  if (!existsSync(telemetryQueuePath(env))) return true;
  const token = acquireFlushLock(env, options.nowMs?.() ?? Date.now());
  if (token === undefined) return true; // another process is sending it
  await runTelemetryFlushChild({ ...options, env: { ...env, [TELEMETRY_FLUSH_TOKEN_ENV]: token } });
  return !existsSync(telemetryQueuePath(env));
}
