/**
 * Settle lane — the work that follows a model turn's settle frame.
 *
 * The `busy:false` + `settledTurn` status frame is the one event that hands the composer back to
 * the user and drains ONE queued follow-up (App.tsx drain effect). It used to be emitted at the very
 * end of the turn's `finally`, AFTER four awaited steps: the background-merge receipt write, the
 * transcript checkpoint, governed RSI, and the 70/90% auto-compaction stage. None of that tail could
 * be interrupted — the turn had already dropped `modelTurnActive`, so Esc/Ctrl-C hit interrupt()'s
 * early return while the composer still promised "Esc to interrupt" — and two of the steps had no
 * catch. A failed receipt write, or a provider 429 during the 90% fold, rejected the `finally`
 * before the frame: busy stayed true forever, the queue never drained, and only /exit escaped.
 *
 * The rule now: the settle frame is emitted from a `finally` of its own, and everything after it
 * is contained by the pieces below.
 *
 *   - `runPostTurnSteps` runs ordered bookkeeping; a step's failure is reported, never skips the
 *     next step, and never escapes.
 *   - `createSerialLane` keeps transcript checkpoints landing in submit order even though they no
 *     longer block the next turn: an earlier checkpoint can never overwrite a later one.
 *   - `createPostTurnFoldTracker` owns the ONE post-turn step that must hold the HUD. The 90%
 *     context fold rewrites the shared history in place, so a turn started under it could be folded
 *     away. The turn claims the fold's slot BEFORE its frame, so that frame already reads
 *     "compacting context" (a settle followed by a busy frame relied on the App batching both into
 *     one render). Esc can release the HUD from the fold (`disown`), and input that arrives while a
 *     released fold is still in flight is held (not run) until it lands.
 *
 * One rule ties the owners of a busy period together — a model turn, backend commands and `!cmd`
 * runs (not serialised), and the fold: exactly ONE frame ends the period with `busy:false` +
 * `settledTurn`, emitted by whichever owner finishes last (`BusyPeriodOwnerOutcome`).
 */

/** The HUD label while the post-turn 90% context fold holds the busy period. */
export const AUTO_COMPACT_BUSY_LABEL = "compacting context";

/**
 * What an owner of the busy period (a command, a `!cmd`, the fold) saw when it finished:
 *   - `turn`: a model turn is live and owns the HUD (its own settle drains the queue);
 *   - `held`: another command or the fold still holds the period (the HUD shows its label);
 *   - `fold-landing`: a fold Esc released is still landing; input waits for it, so no drain yet;
 *   - `ended`: this owner was the last — it emitted the one settle frame that drains the queue;
 *   - `stopped`: the controller stopped; nothing was emitted.
 * A slash command that converts into a model turn submits it only on `ended`; otherwise the turn
 * waits in the queue for the frame that really ends the period.
 */
export type BusyPeriodOwnerOutcome = "turn" | "held" | "fold-landing" | "ended" | "stopped";

/** One named post-turn step. `run` may be sync or async; its failure is contained. */
export interface PostTurnStep {
  readonly name: string;
  readonly run: () => unknown;
}

/**
 * Run `steps` strictly in order. A step that throws or rejects is reported through `onStepError`
 * and the next step still runs; nothing escapes (a throwing reporter included), so a caller can
 * `void` the returned promise without an unhandled rejection.
 */
export async function runPostTurnSteps(
  steps: readonly PostTurnStep[],
  onStepError: (name: string, error: unknown) => void,
): Promise<void> {
  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      try {
        onStepError(step.name, error);
      } catch {
        // A reporter that fails must not strand the remaining steps.
      }
    }
  }
}

/** Tasks that must land one at a time, in the order they were queued. */
export interface SerialLane {
  /**
   * Queue `task` behind every earlier task. Resolves with its value once it ran; a rejection is
   * contained (resolves `undefined`) so one failed write never poisons the lane for the next.
   */
  run<T>(task: () => Promise<T>): Promise<T | undefined>;
  /** Resolves once every task queued so far has finished (successfully or not). */
  idle(): Promise<void>;
  /** A task is running or waits for its turn. */
  busy(): boolean;
}

export function createSerialLane(): SerialLane {
  let tail: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  return {
    run<T>(task: () => Promise<T>): Promise<T | undefined> {
      waiting += 1;
      const next = tail
        .then(task)
        .then(
          (value) => value,
          () => undefined,
        )
        .finally(() => {
          waiting -= 1;
        });
      tail = next;
      return next;
    },
    idle(): Promise<void> {
      return tail.then(() => undefined);
    },
    busy: () => waiting > 0,
  };
}

/** How the newest write that ended went; true before the first one. */
export interface SaveRecord {
  /** Runs one write and keeps its outcome. A write that throws was not saved. */
  watch<T extends { readonly saved: boolean }>(write: () => Promise<T>): Promise<T>;
  saved(): boolean;
}

/**
 * Whoever waits for one write reads its outcome right after it, when the next write may just have started. So a start
 * changes nothing here; {@link SerialLane.busy} tells whether a write is still under way.
 */
export function createSaveRecord(): SaveRecord {
  let saved = true;
  return {
    async watch(write) {
      try {
        const result = await write();
        saved = result.saved;
        return result;
      } catch (error) {
        saved = false;
        throw error;
      }
    },
    saved: () => saved,
  };
}

/** Identifies one fold run; a stale ticket (from a fold that already ended) is ignored. */
export interface PostTurnFoldTicket {
  readonly id: number;
}

export interface PostTurnFoldEnd {
  /** True when Esc released the HUD from this fold before it finished. */
  readonly disowned: boolean;
}

export interface PostTurnFoldTracker {
  /** Claim the fold slot. Undefined while another fold is in flight — never two folds at once. */
  begin(): PostTurnFoldTicket | undefined;
  /** A fold is running, owned or released: the shared history may still be rewritten under it. */
  inFlight(): boolean;
  /** A fold is running AND still holds the HUD (Esc has not released it). */
  holdsHud(): boolean;
  /** Esc: release the HUD from the running fold. True only when there was an owned fold to release. */
  disown(): boolean;
  /** The fold finished (landed or failed). Undefined for a stale ticket. */
  end(ticket: PostTurnFoldTicket): PostTurnFoldEnd | undefined;
}

export function createPostTurnFoldTracker(): PostTurnFoldTracker {
  let nextId = 1;
  let active: { readonly id: number; disowned: boolean } | undefined;
  return {
    begin() {
      if (active !== undefined) {
        return undefined;
      }
      active = { id: nextId, disowned: false };
      nextId += 1;
      return { id: active.id };
    },
    inFlight() {
      return active !== undefined;
    },
    holdsHud() {
      return active !== undefined && !active.disowned;
    },
    disown() {
      if (active === undefined || active.disowned) {
        return false;
      }
      active.disowned = true;
      return true;
    },
    end(ticket) {
      if (active === undefined || active.id !== ticket.id) {
        return undefined;
      }
      const ended = { disowned: active.disowned };
      active = undefined;
      return ended;
    },
  };
}
