/**
 * What the turns of one run bring: the numbers that the context manager's monitor reads as stuck and as stalled
 * (context-manager-monitor.ts, Rule 3).
 *
 * A run of thousands of steps looks at a build or a server many times and fails now and then. So a call is a repeat when it
 * brings nothing new, and a look with a new outcome or a turn that waited counts only a little. A failure with new words counts
 * for a half: a few of them are part of the work, and a run that finds nothing but new failures goes round in a circle too.
 * Clocks in an outcome are no news.
 */
import { createHash } from "node:crypto";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import type { RuntimeContextManager } from "./runtime-context-manager.js";
import type { ToolResult } from "./types.js";

/** A turn whose tools took this long waited for something, a build or another program; with these words in it, from a second on. */
const WAITING_TURN_MS = 10_000;
const PAUSE_MS = 1_000;
const WAITS_ON_PURPOSE = /(?:\b|_)(?:sleep|wait)/iu;
/** The newest outcomes; a circle is shorter. */
const REMEMBERED_OUTCOMES = 20_000;
const READ_CHARS = 200_000;
/** What one turn adds to a count, in thousandths. Everything that repeats itself has an end, a look at something that changes a far one. */
const NOTHING_NEW = 1_000;
const NEW_FAILURE = 500;
const A_LITTLE = 100;
const QUICK_LOOK = 10;
const PATIENT_LOOK = 1;
/**
 * A circle of several steps: each turn has another outcome than the one before it, and all of them were there already. So many
 * of those turns count as one without progress.
 */
const QUIET_TURNS = 6;

export interface TurnNews {
  /** Turns in a row that made the same calls and brought nothing new; the first one counts as 1. */
  readonly repeatCount: number;
  /** The calls that repeat, or undefined before the first ones. */
  readonly repeatedKey: string | undefined;
  /** Turns since the last new good result. */
  readonly turnsSinceProgress: number;
}

export class RunNews {
  /** The outcomes of the run up to now, as hashes. They stay over a fresh start: what was done before it is not new after it. */
  private readonly seen = new Set<string>();
  private repeatedKey: string | undefined;
  private repeats = 0;
  /** The calls of the last turn, also over a fresh start: a circle that goes on after one is no news. */
  private lastKey: string | undefined;
  private lastGood: string | undefined;
  private withoutProgress = 0;
  private quiet = 0;
  private waitedBefore = false;
  /** The outcomes of the quiet turns so far. A circle brings the same few back; reading everything once more is none. */
  private readonly quietOutcomes = new Set<string>();

  /**
   * Notes one turn: a key for each call (its tool and arguments), what came back for it, and how long the tools took. Once
   * the run got on, `manager` counts its fresh starts from the beginning: they are for a circle, not for a long run.
   */
  observe(
    calls: readonly string[],
    results: readonly (ToolResult | undefined)[],
    tookMs: number,
    manager: RuntimeContextManager,
    runId: string,
  ): TurnNews {
    const good = results
      .flatMap((result) => (result?.ok === true ? [JSON.stringify(result.content)] : []))
      .join("|");
    let isNew = false;
    let isNewAndGood = false;
    let isRound = true;
    for (const [index, result] of results.entries()) {
      if (result === undefined) continue;
      const outcome = outcomeOf(calls[index] ?? "", result);
      if (!this.quietOutcomes.has(outcome)) isRound = false;
      this.quietOutcomes.add(outcome);
      if (!this.isUnseen(outcome, result)) continue;
      isNew = true;
      if (result.ok) isNewAndGood = true;
    }
    const key = calls.join("|");
    const waited =
      tookMs >= WAITING_TURN_MS || (tookMs >= PAUSE_MS && regExpTest(WAITS_ON_PURPOSE, key));
    const weight = waited ? A_LITTLE : NOTHING_NEW;
    const isLastCall = key.length > 0 && key === this.lastKey;
    if (key.length > 0) this.lastKey = key;
    if (key.length > 0 && key === this.repeatedKey) {
      this.repeats += isNew ? (waited ? PATIENT_LOOK : QUICK_LOOK) : weight;
    } else if (key.length > 0) {
      this.repeats = NOTHING_NEW;
      this.repeatedKey = key;
    }
    if (isNewAndGood || (good.length > 0 && good !== this.lastGood)) {
      this.withoutProgress = 0;
      this.lastGood = good;
    } else {
      this.withoutProgress += isNew && !waited ? NEW_FAILURE : weight;
    }
    if (isNew) this.quietOutcomes.clear();
    // The turn after a wait looks at what was waited for.
    const quietWeight = isRound ? (this.waitedBefore ? A_LITTLE : weight) : 0;
    this.quiet = isNew ? 0 : this.quiet + quietWeight;
    this.waitedBefore = waited;
    // The count is the manager's own (runtime-context-manager.ts); one from outside the package may have none.
    if (isNewAndGood && !isLastCall) manager["freshStarts"]?.delete(runId);
    return {
      repeatCount: Math.floor(this.repeats / NOTHING_NEW),
      repeatedKey: this.repeatedKey,
      turnsSinceProgress: Math.floor(
        Math.max(this.withoutProgress, this.quiet / QUIET_TURNS) / NOTHING_NEW,
      ),
    };
  }

  /** The counts begin again after a fresh start. */
  startAfresh(): void {
    this.repeatedKey = undefined;
    this.repeats = 0;
    this.lastGood = undefined;
    this.withoutProgress = 0;
    this.quiet = 0;
    this.quietOutcomes.clear();
  }

  private isUnseen(hash: string, result: ToolResult): boolean {
    // The runtime answered itself, for a call it has the outcome of already.
    if (ownField(ownField(result, "metadata") ?? {}, "repeatSuppressed") === true) return false;
    if (this.seen.has(hash)) return false;
    this.seen.add(hash);
    const [oldest] = this.seen;
    if (this.seen.size > REMEMBERED_OUTCOMES && oldest !== undefined) this.seen.delete(oldest);
    return true;
  }
}

/** A failure counts by its words alone, whatever was asked for. */
function outcomeOf(call: string, result: ToolResult): string {
  const asked = result.ok ? call : result.name;
  const outcome = withoutClocks(
    JSON.stringify([result.content ?? null, ownField(result, "error") ?? null]),
  );
  // What the model gets to look at, such as a screenshot, can be the only thing that changed.
  const media = JSON.stringify(ownField(result, "media") ?? null);
  const text = [asked, outcome, media].join(String.fromCharCode(0));
  return createHash("sha256").update(text).digest("base64").slice(0, 22);
}

/** In the JSON of an outcome a new line and a colour end with a letter, and a time behind it would not begin a word. */
const LINES_AND_COLOURS = /\\(?:[nrt]|u001b\[[\d;]*m)/gu;
/** When something ran and how long it took says nothing about the work. */
const CLOCKS = [
  /"(?:\w*(?:Ms|_ms|At|_at)|ms|time|timing|timestamp|duration|elapsed|pid)":(?:-?[\d.]+|"[^"\\]{0,40}")/gu,
  /\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:Z|[+-]\d\d:?\d\d)?/gu,
  /\b\d{1,2}:\d\d(?::\d\d(?:[.,]\d+)?)?\b/gu,
  /\b\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|m|mins?|minutes?)\b/gu,
];

function withoutClocks(json: string): string {
  const text = json.length <= READ_CHARS ? json : `${json.length} ${json.slice(0, READ_CHARS)}`;
  const words = regExpReplace(text, LINES_AND_COLOURS, " ");
  return CLOCKS.reduce((left, clock) => regExpReplace(left, clock, ""), words);
}
