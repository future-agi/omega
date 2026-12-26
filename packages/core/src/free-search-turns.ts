/**
 * Turns at the free web search, which needs no key and is there for everybody: it turns a computer away for minutes when
 * that one asks too often. So the searches of this process go one after the other, the first few of a row at once and the
 * next ones after a pause that grows, and after the site has turned one away nobody asks it for a while. The turns are
 * this process's own: a second Omega on the same computer takes its own ones. Internal to the DuckDuckGo port.
 */
import { ownField } from "./own-fields.js";

/** Searches of a row that wait for nothing but each other. */
const AT_ONCE = 3;
/** What each further one of the row waits longer than the one before it. */
const PAUSE_STEP_MS = 5_000;
const LONGEST_PAUSE_MS = 20_000;
/** A row ends when nobody has asked for this long. */
const ROW_ENDS_MS = 30_000;
/** Whoever would wait longer for a turn is told that there is no answer. */
const LONGEST_WAIT_MS = 40_000;
/** How long nobody asks after the site has turned a search away. While it was asked on, it did so for over six minutes. */
const TURNED_AWAY_MS = 5 * 60_000;

/** The `WebSearchPort.id` of the free search. */
export const FREE_SEARCH_PORT_ID = "duckduckgo-instant-answer";
/** The time for one `web_search` call of it: two requests and the wait between them. */
export const FREE_SEARCH_DEADLINE_MS = 75_000;
/** How `web_search` hands the signal of its call to the port of the free search, beside the port's own options. */
export const FREE_SEARCH_STOP: unique symbol = Symbol("omega.free-search.stop");

/** What the site answered. */
export interface FreeSearchPage {
  readonly ok: boolean;
  readonly status?: number;
  /** The site was not asked: it had turned this process away before, or the turn would have come too late. */
  readonly notAsked?: true;
}

/** Whether the site turns the computer away with this answer: a riddle page (202), "too many" (429) or "not you" (403). */
export function turnsAway(status: number | undefined): boolean {
  return status === 202 || status === 429 || status === 403;
}

function isStopped(stop: AbortSignal | undefined): boolean {
  return stop?.aborted === true;
}

export class FreeSearchTurns {
  #before: Promise<unknown> = Promise.resolve();
  #inRow = 0;
  #askedAt = Number.NEGATIVE_INFINITY;
  #turnedAway: { readonly status: number | undefined; readonly until: number } | undefined;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  /** Runs `ask`, which may not throw, when it is its turn. After `stop` it gives its turn back and returns at once. */
  async take<Page extends FreeSearchPage>(
    ask: () => Promise<Page>,
    stop?: AbortSignal,
  ): Promise<Page | FreeSearchPage> {
    const away = this.#closed();
    if (away !== undefined) return away;
    const from = this.now();
    const endWait = waitShown()?.("waiting for the free web search");
    const turn = this.#before.then(async () => {
      try {
        return this.#closed() ?? (await this.#pause(from, stop)) ?? this.#closed();
      } finally {
        endWait?.();
      }
    });
    const page = turn.then(async (closed) => closed ?? this.#noted(await ask()));
    this.#before = page.catch(() => undefined);
    if (stop === undefined) return await page;
    let onStop = (): void => undefined;
    const stopped = new Promise<FreeSearchPage>((resolve) => {
      onStop = () => {
        endWait?.();
        resolve({ ok: false, notAsked: true });
      };
      if (stop.aborted) onStop();
      else stop.addEventListener("abort", onStop, { once: true });
    });
    try {
      return await Promise.race([page, stopped]);
    } finally {
      stop.removeEventListener("abort", onStop);
    }
  }

  /** The answer without a question, for as long as the site turns this computer away. */
  #closed(): FreeSearchPage | undefined {
    const away = this.#turnedAway;
    if (away === undefined || this.now() >= away.until) return undefined;
    return {
      ok: false,
      ...(away.status === undefined ? {} : { status: away.status }),
      notAsked: true,
    };
  }

  async #pause(from: number, stop: AbortSignal | undefined): Promise<FreeSearchPage | undefined> {
    if (isStopped(stop)) return { ok: false, notAsked: true };
    if (this.now() - this.#askedAt >= ROW_ENDS_MS) this.#inRow = 0;
    const next = Math.min(LONGEST_PAUSE_MS, Math.max(0, this.#inRow + 1 - AT_ONCE) * PAUSE_STEP_MS);
    const pause = Math.max(0, this.#askedAt + next - this.now());
    if (this.now() + pause - from > LONGEST_WAIT_MS) return { ok: false, notAsked: true };
    if (pause > 0) await this.sleep(pause);
    if (isStopped(stop)) return { ok: false, notAsked: true };
    this.#inRow += 1;
    this.#askedAt = this.now();
    return undefined;
  }

  #noted<Page extends FreeSearchPage>(page: Page): Page {
    const status = ownField(page, "status");
    if (turnsAway(status)) this.#turnedAway = { status, until: this.now() + TURNED_AWAY_MS };
    return page;
  }
}

/** The turns of this process. */
export const freeSearchTurns = new FreeSearchTurns();

/** A chat puts a function there that shows on its screen what a tool waits for, and returns what ends that. */
const WAIT_SHOWN = Symbol.for("omega.free-search.wait-shown");

function waitShown(): ((what: string) => () => void) | undefined {
  const show = ownField(globalThis, WAIT_SHOWN);
  return typeof show === "function" ? (show as (what: string) => () => void) : undefined;
}
