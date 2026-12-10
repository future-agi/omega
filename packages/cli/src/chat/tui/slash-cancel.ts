/**
 * slash-cancel — Esc, Ctrl-C and /stop must be able to stop a running BACKEND slash command.
 *
 * THE DEFECT. `dispatchSlash` claimed the HUD (`busy:true`, "running /compact") and awaited the
 * registry with no AbortSignal and no timeout, while `interrupt()` returned early unless a MODEL turn
 * was in flight. So for the whole life of `/compact`, `/plan`, `/delegate`, `/task-tree run`, `/run`,
 * `/doctor`, `/mcp add` … every stop key was a silent no-op under a footer that said "⌃C stop". A
 * slow provider or a hung network probe held the session until the command chose to return; the
 * only way out was typing `/exit`.
 *
 * THE MECHANISM. One AbortController per dispatch, owned here:
 *
 *   - the signal is handed to the command (the composition's `getSignal`), and the commands that
 *     spend real time forward it to their model calls, tool bodies and sandboxed processes;
 *   - a cancel DISOWNS the dispatch at once, so its late settle can never post output, an error, a
 *     pending model turn, or a "ready" frame over whatever the user does next;
 *   - the HUD is released immediately by the caller — nobody waits on a command to agree to stop;
 *   - a short VERIFICATION then says what really happened, in one line: the command stopped, it had
 *     already finished, or it ignored the stop and is being left to finish on its own ("stopped
 *     waiting for /x — it may still finish in the background"). A command that cannot be aborted is
 *     therefore DETACHED rather than allowed to hold the session.
 *
 * Pure state + copy + one verifier whose clock is injected; no engine imports. The live controller
 * owns the wiring (see `dispatchSlash` and `interrupt()` in live-controller.ts).
 */

/** One in-flight backend slash dispatch. */
export interface SlashDispatchTicket {
  /** Registration id (unique per registry). */
  readonly id: number;
  /** The command token, e.g. `/compact` (receipt text). */
  readonly command: string;
  /** The whole dispatched line (a failure card names what ran). */
  readonly line: string;
  /** Hand to the command: aborting it is the stop. */
  readonly signal: AbortSignal;
  /**
   * True for a command the user dispatched: it holds a share of the busy period — the HUD it claimed,
   * or the one it inherits when the turn it ran beside settles first. False for the controller's own
   * post-turn `/compact` runs, whose busy period (if any) the fold's slot owns.
   */
  readonly holdsHud: boolean;
}

/** How a cancelled dispatch ended, as far as the verification could see. */
export type SlashCancelOutcome =
  /** It honoured the stop (rejected with the abort) inside the grace window. */
  | "stopped"
  /** It resolved normally inside the grace window (it wound down on the stop, or was already done):
   *  its own final output speaks for it — see {@link formatSlashLateResult}. */
  | "finished"
  /** It did not settle inside the grace window: detached, it may still finish in the background. */
  | "detached"
  /** It rejected inside the grace window for a reason that is NOT the stop (a network error, a bad
   *  config): the real failure is shown, never dressed up as "stopped". */
  | "failed";

/** The verification's verdict: a `failed` one carries the real error to show. */
export type SlashCancelVerdict =
  | { readonly outcome: Exclude<SlashCancelOutcome, "failed"> }
  | { readonly outcome: "failed"; readonly error: unknown };

/** What one cancel cancelled. */
export interface SlashCancellation {
  readonly tickets: readonly SlashDispatchTicket[];
  /** True when at least one cancelled dispatch held (a share of) the busy period. */
  readonly releasedHud: boolean;
}

export interface SlashDispatchRegistry {
  /** Register a dispatch about to start; hand `ticket.signal` to the command. */
  begin(line: string, options: { readonly holdsHud: boolean }): SlashDispatchTicket;
  /** Attach the dispatch's settlement so a cancel can verify what happened. */
  attach(ticket: SlashDispatchTicket, settlement: Promise<unknown>): void;
  /** False once a cancel has disowned this dispatch: its late settle must touch nothing. */
  owns(ticket: SlashDispatchTicket): boolean;
  /** The dispatch settled; drop it. */
  end(ticket: SlashDispatchTicket): void;
  /** Dispatches still in flight (and still owned). */
  live(): readonly SlashDispatchTicket[];
  /** Is any in-flight dispatch other than `except` holding the HUD? */
  holdsHud(except?: SlashDispatchTicket): boolean;
  /** Abort + disown every in-flight dispatch. Undefined when nothing was running. */
  cancelAll(): SlashCancellation | undefined;
  /** The settlement attached to a ticket (for the verification). */
  settlementOf(ticket: SlashDispatchTicket): Promise<unknown> | undefined;
}

/** `/compact --dry-run` → `/compact`. */
export function slashCommandToken(line: string): string {
  return line.trim().split(/\s+/)[0] ?? line.trim();
}

export function createSlashDispatchRegistry(): SlashDispatchRegistry {
  interface LiveDispatch {
    readonly ticket: SlashDispatchTicket;
    readonly controller: AbortController;
  }
  const live = new Map<number, LiveDispatch>();
  const disowned = new Set<number>();
  const settlements = new Map<number, Promise<unknown>>();
  let nextId = 1;
  return {
    begin(line, options) {
      const controller = new AbortController();
      const ticket: SlashDispatchTicket = {
        id: nextId,
        command: slashCommandToken(line),
        line,
        signal: controller.signal,
        holdsHud: options.holdsHud,
      };
      nextId += 1;
      live.set(ticket.id, { ticket, controller });
      return ticket;
    },
    attach(ticket, settlement) {
      settlements.set(ticket.id, settlement);
    },
    owns(ticket) {
      return !disowned.has(ticket.id);
    },
    end(ticket) {
      live.delete(ticket.id);
      disowned.delete(ticket.id);
      settlements.delete(ticket.id);
    },
    live() {
      return [...live.values()].map((entry) => entry.ticket);
    },
    holdsHud(except) {
      for (const entry of live.values()) {
        if (entry.ticket.id !== except?.id && entry.ticket.holdsHud) return true;
      }
      return false;
    },
    cancelAll() {
      const entries = [...live.values()];
      if (entries.length === 0) return undefined;
      live.clear();
      // Disown BEFORE aborting: an abort listener that settles synchronously must already see itself
      // disowned, or it would post the cancelled command's output over the user's next action.
      for (const entry of entries) disowned.add(entry.ticket.id);
      for (const entry of entries) entry.controller.abort();
      return {
        tickets: entries.map((entry) => entry.ticket),
        releasedHud: entries.some((entry) => entry.ticket.holdsHud),
      };
    },
    settlementOf(ticket) {
      return settlements.get(ticket.id);
    },
  };
}

// ── Verification (the receipt must say what really happened) ──────────────────────────────────

/** How long a cancelled command gets to honour the stop before it is reported as detached. */
export const SLASH_CANCEL_GRACE_MS = 750;

const STOP_ERROR_NAMES = new Set(["AbortError", "SlashQuestionCancelled"]);
const STOP_ERROR_CODES = new Set(["ABORT_ERR", "ERR_ABORTED", "UND_ERR_ABORTED"]);

/**
 * Is this rejection the STOP taking effect? True for the aborted signal's own reason (what core's
 * runtime rethrows), an AbortError anywhere in the cause chain (fetch, the sandbox, a task-tree
 * cancel), or a cancelled slash question. Anything else is a real failure that merely happened after
 * the stop, and must be shown as one.
 */
export function isSlashStopRejection(error: unknown, signal: AbortSignal): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (signal.aborted && current === signal.reason) return true;
    if (typeof current !== "object") return false;
    const { name, code, cause } = current as { readonly name?: unknown; readonly code?: unknown; readonly cause?: unknown };
    if (typeof name === "string" && STOP_ERROR_NAMES.has(name)) return true;
    if (typeof code === "string" && STOP_ERROR_CODES.has(code)) return true;
    current = cause;
  }
  return false;
}

/** Did the cancelled dispatch stop, finish anyway, fail for another reason, or ignore the stop? (Clock injected.) */
export async function settleSlashCancel(input: {
  readonly settled: Promise<unknown> | undefined;
  readonly signal: AbortSignal;
  readonly wait: (ms: number) => Promise<void>;
  readonly graceMs?: number;
}): Promise<SlashCancelVerdict> {
  if (input.settled === undefined) return { outcome: "stopped" };
  const graceMs = input.graceMs ?? SLASH_CANCEL_GRACE_MS;
  return Promise.race<SlashCancelVerdict>([
    input.settled.then(
      () => ({ outcome: "finished" as const }),
      (error: unknown) => isSlashStopRejection(error, input.signal)
        ? { outcome: "stopped" as const }
        : { outcome: "failed" as const, error },
    ),
    input.wait(graceMs).then(() => ({ outcome: "detached" as const })),
  ]);
}

// ── Receipts (one source of truth for the copy) ───────────────────────────────────────────────

/**
 * The ONE line a cancelled slash command prints, keyed on what the verification saw. `finished` has
 * no line of its own: the command's final output (posted via {@link formatSlashLateResult}) is the
 * honest record — e.g. `/plan`'s "plan aborted at step 2" receipt. Nor has `failed`: the caller posts
 * the command's real failure card instead.
 */
export function formatSlashCancelNote(command: string, outcome: SlashCancelOutcome): string | undefined {
  switch (outcome) {
    case "stopped":
      return `⊘ interrupted — stopped ${command}.`;
    case "finished":
    case "failed":
      return undefined;
    case "detached":
      return `⊘ stopped waiting for ${command} — it may still finish in the background.`;
  }
}

/**
 * A cancelled command that still RESOLVED: say so once, with what it printed. It never runs the
 * model turn it may have asked for — the user stopped it.
 */
export function formatSlashLateResult(command: string, output: string, detached: boolean): string {
  const head = detached
    ? `↳ ${command} finished in the background after you stopped waiting`
    : `↳ ${command} ended after the stop`;
  return output.trim().length > 0 ? `${head}:\n${output}` : `${head}.`;
}
