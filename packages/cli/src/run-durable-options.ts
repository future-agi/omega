/**
 * `omega run --durable --retries N --retry-backoff-ms N`: the run-level retry policy (`DurableRunRetryOptions`)
 * a durable run stores on its record, and the loop that keeps a run started at once in this process while
 * core schedules another attempt for it.
 */
import { DurableRunClaimError } from "@omega/core";
import type {
  AgentSpec,
  DurableRunController,
  DurableRunRecord,
  DurableRunRetryOptions,
  DurableRunSubmitOptions,
  RunInput
} from "@omega/core";

/** Core's default `maxBackoffMs` (runs.ts `initialRetryState`): a `--retry-backoff-ms` above it raises the cap to the value given. */
const CORE_MAX_BACKOFF_MS = 60_000;

/** The longest single timer Node.js sets; a longer wait is slept in steps. */
const MAX_TIMER_MS = 2_147_483_647;

/** How many times one attempt's wait is resumed when the claim is refused because the wait ended a little early. */
const EARLY_WAKE_WAITS = 3;

/** The value after the first `flag` token, the way `valueAfter` and the strict parser read it. */
function valueAfter(args: readonly string[], flag: string): { readonly given: boolean; readonly value?: string } {
  const index = args.indexOf(flag);
  if (index < 0) return { given: false };
  const value = args[index + 1];
  return value === undefined ? { given: true } : { given: true, value };
}

/** A non-negative decimal integer written with digits only, as a safe integer; `undefined` for any other text. */
function digitsOnly(value: string): number | undefined {
  if (!/^[0-9]+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * Reads `--retries N` (N further attempts after the first, at most 10: `maxAttempts` N + 1) and `--retry-backoff-ms N`
 * (`backoffMs` N, at most 600000; above 60000 it is also `maxBackoffMs`, so the first wait is N) from `omega run`'s arguments.
 * `--retries 0` and no `--retries` give no policy. Both flags need `--durable`, and `--retry-backoff-ms` needs
 * `--retries` 1 or more. A refusal is one line that starts `omega run:` and names the flag.
 */
export function durableRetryFromArgs(
  args: readonly string[]
): { ok: true; retry?: DurableRunRetryOptions } | { ok: false; message: string } {
  const durable = args.includes("--durable");
  const retries = valueAfter(args, "--retries");
  const backoff = valueAfter(args, "--retry-backoff-ms");
  let attempts: number | undefined;
  if (retries.given) {
    if (!durable) return { ok: false, message: "omega run: --retries needs --durable." };
    if (retries.value === undefined || retries.value.length === 0) return { ok: false, message: "omega run: --retries needs a value." };
    const further = digitsOnly(retries.value);
    if (further === undefined || !Number.isSafeInteger(further + 1) || further > MAX_RETRIES) {
      return { ok: false, message: further !== undefined && further > MAX_RETRIES ? `omega run: --retries takes at most ${MAX_RETRIES} further attempts (got ${retries.value}).` : `omega run: --retries takes a whole number of further attempts, 0 or more (got ${retries.value}).` };
    }
    attempts = further + 1;
  }
  let backoffMs: number | undefined;
  if (backoff.given) {
    if (!durable) return { ok: false, message: "omega run: --retry-backoff-ms needs --durable." };
    if (backoff.value === undefined || backoff.value.length === 0) return { ok: false, message: "omega run: --retry-backoff-ms needs a value." };
    backoffMs = digitsOnly(backoff.value);
    if (backoffMs === undefined || backoffMs > MAX_RETRY_BACKOFF_MS) {
      return { ok: false, message: backoffMs === undefined ? `omega run: --retry-backoff-ms takes a whole number of milliseconds, 0 or more (got ${backoff.value}).` : `omega run: --retry-backoff-ms takes at most ${MAX_RETRY_BACKOFF_MS} milliseconds (got ${backoff.value}).` };
    }
    if (attempts === undefined || attempts < 2) return { ok: false, message: "omega run: --retry-backoff-ms needs --retries 1 or more." };
  }
  if (attempts === undefined || attempts < 2) return { ok: true };
  return {
    ok: true,
    retry: {
      maxAttempts: attempts,
      ...(backoffMs !== undefined ? { backoffMs } : {}),
      ...(backoffMs !== undefined && backoffMs > CORE_MAX_BACKOFF_MS ? { maxBackoffMs: backoffMs } : {})
    }
  };
}

/** The retry state core stores on a run (`durableRunRetry`): the attempt and the time the next one may start. */
function scheduledRetry(record: DurableRunRecord): { readonly attempt: unknown; readonly at: number } | undefined {
  if (record.status !== "queued") return undefined;
  const metadata = record.metadata;
  if (metadata === undefined || metadata === null || typeof metadata !== "object" || !Object.hasOwn(metadata, "durableRunRetry")) return undefined;
  const state = metadata.durableRunRetry;
  if (state === null || typeof state !== "object" || Array.isArray(state) || !Object.hasOwn(state, "notBefore")) return undefined;
  const notBefore = (state as { readonly notBefore?: unknown }).notBefore;
  const at = typeof notBefore === "string" ? Date.parse(notBefore) : Number.NaN;
  if (!Number.isFinite(at)) return undefined;
  return { attempt: Object.hasOwn(state, "attempt") ? (state as { readonly attempt?: unknown }).attempt : undefined, at };
}

/** Waits for `at` (epoch ms), in steps no timer overflows. */
async function waitFor(at: number, sleep: (ms: number) => Promise<void>): Promise<void> {
  let remaining = at - new Date().getTime();
  while (remaining > 0) {
    const step = Math.min(remaining, MAX_TIMER_MS);
    await sleep(step);
    remaining -= step;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * `omega run --durable` without `--queued` or `--paused`: starts the run, and while core hands it back `queued`
 * for another attempt (a retryable failure under the stored retry policy), waits for that attempt's `notBefore`
 * and dispatches it again in this process. Stops at any other status, and after `maxAttempts` dispatches.
 *
 * In a shared run store a worker can claim the run during the wait. When the stored run has moved on (another
 * attempt, another status) or the claim is refused, this writes one stderr line that another worker took the run
 * and returns the record as the store holds it, without throwing; `takenByAnotherWorker` reports such a record.
 */
export async function startDurableRunInProcess(
  controller: DurableRunController,
  agent: AgentSpec,
  input: RunInput,
  options: DurableRunSubmitOptions,
  sleep: (ms: number) => Promise<void> = defaultSleep
): Promise<DurableRunRecord> {
  let record = await controller.start(agent, input, options);
  const maxAttempts = options.retry?.maxAttempts ?? 1;
  const tookIt = async (id: string, fallback: DurableRunRecord): Promise<DurableRunRecord> => {
    const current = (await controller.store.get(id)) ?? fallback;
    process.stderr.write(`omega run: another worker took durable run ${id} while this process waited to retry it (status ${current.status}).\n`);
    TAKEN_BY_ANOTHER_WORKER.add(current); return current; // the caller exits non-zero for it: `takenByAnotherWorker`
  };
  let dispatches = 1;
  let earlyWakes = 0;
  while (dispatches < maxAttempts) {
    const scheduled = scheduledRetry(record);
    if (scheduled === undefined) return record;
    await waitFor(scheduled.at, sleep);
    const current = await controller.store.get(record.id);
    const stillOurs = current === undefined ? undefined : scheduledRetry(current);
    if (current === undefined || stillOurs === undefined || stillOurs.attempt !== scheduled.attempt || stillOurs.at !== scheduled.at) {
      return tookIt(record.id, current ?? record);
    }
    try {
      record = await controller.dispatch(record.id);
    } catch (error) {
      if (!(error instanceof DurableRunClaimError)) throw error;
      const after = await controller.store.get(record.id);
      const waiting = after === undefined ? undefined : scheduledRetry(after);
      // The same attempt, still scheduled ahead: the wait ended before `notBefore` by the clock core reads.
      if (after !== undefined && waiting !== undefined && waiting.attempt === scheduled.attempt && waiting.at === scheduled.at &&
          waiting.at > new Date().getTime() && earlyWakes < EARLY_WAKE_WAITS) {
        earlyWakes += 1;
        record = after;
        continue;
      }
      return tookIt(record.id, after ?? record);
    }
    dispatches += 1;
    earlyWakes = 0;
  }
  return record;
}

/** The most further attempts `--retries` takes: a run gets at most 11 dispatches. */
const MAX_RETRIES = 10;

/** The longest first wait `--retry-backoff-ms` takes: 10 minutes. */
const MAX_RETRY_BACKOFF_MS = 600_000;

/** Records `startDurableRunInProcess` returned because another worker took the run during a retry wait. */
const TAKEN_BY_ANOTHER_WORKER = new WeakSet<DurableRunRecord>();

/**
 * Whether `startDurableRunInProcess` returned `record` because another worker took the run while this process
 * waited to retry it. `omega run` exits 1 for such a run, whatever status the store holds: this process did not
 * finish it.
 */
export function takenByAnotherWorker(record: DurableRunRecord): boolean {
  return TAKEN_BY_ANOTHER_WORKER.has(record);
}
