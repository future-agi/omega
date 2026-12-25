import { AsyncLocalStorage } from "node:async_hooks";
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, type ModelProvider } from "@omega/core";
import { insideBackgroundLane } from "./reduced-run-stop.js";
import { backgroundAgentsGoOn } from "./tui/live-activity.js";

interface HeldStart {
  readonly go: () => void;
  readonly drop: (reason: unknown) => void;
}

const runningTurn = new AsyncLocalStorage<TurnPause>();

/** One call of a provider with a time limit ({@link holdBeforeTimeLimit}). */
interface LimitedCall {
  /** Part of the answer is out, so the call cannot be asked again from the start. */
  answered: boolean;
  held: boolean;
}

const limitedCall = new AsyncLocalStorage<LimitedCall>();

/** Ends a call that waited behind its time limit, before anything was sent: it is asked again with a fresh limit. */
class HeldBehindTimeLimit extends Error {
  override readonly name = "HeldBehindTimeLimit";
}

/**
 * The pause of a chat's running turn (`/pause`, `/resume`).
 *
 * One gate, {@link holdPausedTurn}, stands in front of everything a turn starts: each physical model call
 * (model-call-meter.ts), each tool, each team and each background agent. While the turn is paused they wait there. What
 * already runs is never interrupted: a model call or a tool finishes, and a background agent goes on, with everything it
 * starts itself.
 */
export class TurnPause {
  #paused = false;
  #teams = 0;
  readonly #held = new Set<HeldStart>();

  get paused(): boolean {
    return this.#paused;
  }

  /** Teams the turn runs right now. Members work against a time limit of their own, so such a turn is not paused. */
  get teams(): number {
    return this.#teams;
  }

  /** Runs `turn`, and everything it starts, behind this gate. */
  run<T>(turn: () => T): T {
    return runningTurn.run(this, turn);
  }

  pause(): void {
    this.#paused = true;
  }

  /** Lets everything that waits start. */
  resume(): void {
    this.#release((start) => start.go());
  }

  /** The turn was stopped: nothing that waits may start any more. */
  stop(): void {
    const reason = new DOMException("The turn was stopped while it was paused.", "AbortError");
    this.#release((start) => start.drop(reason));
  }

  /** Resolves once the turn is not paused; rejects when `signal` aborts or the turn is stopped first. */
  async hold(signal?: AbortSignal): Promise<void> {
    while (this.#paused) {
      signal?.throwIfAborted();
      let onAbort: (() => void) | undefined;
      let start: HeldStart | undefined;
      try {
        await new Promise<void>((go, drop) => {
          this.#held.add((start = { go, drop }));
          signal?.addEventListener("abort", (onAbort = () => drop(signal.reason)), { once: true });
        });
      } finally {
        if (start !== undefined) this.#held.delete(start);
        if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
      }
    }
  }

  async runTeam<T>(team: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.hold(signal);
    this.#teams += 1;
    try {
      return await team();
    } finally {
      this.#teams -= 1;
    }
  }

  #release(settle: (start: HeldStart) => void): void {
    this.#paused = false;
    const waiting = [...this.#held];
    this.#held.clear();
    for (const start of waiting) settle(start);
  }
}

/** Whether this code runs as part of the turn of `pause`: not for a command the person typed, nor a background agent. */
export function runsInTurn(pause: TurnPause): boolean {
  return currentTurn() === pause;
}

/** The gate of the turn this code runs in. A background agent has none, also when a turn started it. */
function currentTurn(): TurnPause | undefined {
  return insideBackgroundLane() ? undefined : runningTurn.getStore();
}

/**
 * The one gate in front of whatever a turn starts. `undefined` when nothing has to wait; otherwise a promise that
 * resolves on `/resume` and rejects when the turn is stopped.
 */
export function holdPausedTurn(signal?: AbortSignal): Promise<void> | undefined {
  const turn = currentTurn();
  if (turn?.paused !== true) return undefined;
  const call = limitedCall.getStore();
  if (call === undefined || call.answered) return turn.hold(signal);
  call.held = true;
  return turn.hold(signal).then(() => {
    throw new HeldBehindTimeLimit("The turn was paused before this model call was sent.");
  });
}

/**
 * Puts the gate also in front of `bounded`, a provider with a time limit for each call, so that the limit does not run
 * out while the turn is paused. `bounded` must be a wrapper of the caller's own: it is changed in place.
 *
 * A call can still be held behind its limit, when the pause comes between two tries of it. Such a call has sent nothing
 * since, so it is asked again after `/resume` with the whole limit, and not with what the pause left of it.
 */
export function holdBeforeTimeLimit(
  bounded: ModelProvider,
  isTimeLimit: (error: unknown) => boolean,
): ModelProvider {
  const generate = bounded.generate.bind(bounded);
  const stream = bounded.stream?.bind(bounded);
  const map = bounded[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP];
  const asksAgain = (call: LimitedCall, error: unknown): boolean =>
    call.held && !call.answered && (error instanceof HeldBehindTimeLimit || isTimeLimit(error));
  bounded.generate = async (request) => {
    for (;;) {
      await holdPausedTurn(request.signal);
      const call: LimitedCall = { answered: false, held: false };
      try {
        return await limitedCall.run(call, () => generate(request));
      } catch (error) {
        if (!asksAgain(call, error)) throw error;
      }
    }
  };
  if (stream !== undefined) {
    bounded.stream = async function* (request) {
      for (;;) {
        await holdPausedTurn(request.signal);
        const call: LimitedCall = { answered: false, held: false };
        const events = limitedCall.run(call, () => stream(request)[Symbol.asyncIterator]());
        try {
          for (;;) {
            const next = await limitedCall.run(call, () => events.next());
            if (next.done === true) return;
            // A new try takes back what the try before it had answered.
            call.answered = next.value.kind !== "model.stream.retracted";
            yield next.value;
          }
        } catch (error) {
          if (!asksAgain(call, error)) throw error;
        } finally {
          await events.return?.();
        }
      }
    };
  }
  if (map !== undefined) {
    Object.defineProperty(bounded, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, {
      configurable: true,
      enumerable: true,
      value: (leaf: Parameters<typeof map>[0]) => holdBeforeTimeLimit(map(leaf), isTimeLimit),
    });
  }
  return bounded;
}

/** Runs a team of the current turn: it starts behind {@link holdPausedTurn}, and `/pause` knows that it runs. */
export function runTurnTeam<T>(team: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const turn = currentTurn();
  return turn === undefined ? team() : turn.runTeam(team, signal);
}

/** What `/pause` or `/resume` did, in words for the transcript. */
export interface TurnPauseAnswer {
  readonly paused: boolean;
  readonly text: string;
}

/** Runs `/pause` on the turn of `pause`; `turnRunning` is false between turns. */
export function pauseTurn(
  pause: TurnPause,
  turnRunning: boolean,
  backgroundAgents: number,
): TurnPauseAnswer {
  if (!turnRunning) {
    return { paused: false, text: "No turn is running, so there is nothing to pause." };
  }
  if (pause.teams > 0) {
    return {
      paused: false,
      text: "Not paused: a team of agents works on this turn, and a team cannot be held part-way. Let it finish, or end the turn with /stop; /continue then picks it up.",
    };
  }
  const already = pause.paused;
  pause.pause();
  return {
    paused: true,
    text: [
      already
        ? "The turn is already paused. /resume continues it."
        : "Turn paused. What runs right now finishes; the turn starts no other model call, tool or agent until /resume.",
      ...(backgroundAgents > 0
        ? [
            `${backgroundAgentsGoOn(backgroundAgents)} and ${backgroundAgents === 1 ? "is" : "are"} still charged; /ps shows ${backgroundAgents === 1 ? "it" : "them"}.`,
          ]
        : []),
    ].join("\n"),
  };
}
