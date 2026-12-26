/**
 * The plain words of the team board (pure): what a helper does, why it ended, how long, how much. Every text that a
 * helper, a file or a page had a hand in arrives here already cleaned (`teamText`); what somebody else wrote stands in
 * quotation marks, a path without a space stands bare.
 */
import type { StepWords } from "../../society/member-watch.js";

/** `6s`, `1m 40s`, `2h 47m`. */
export function teamClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** `14:02`, or `14:02:21` with seconds, in the person's own time zone. */
export function timeOfDay(at: number, seconds = false): string {
  const date = new Date(at);
  const parts = [date.getHours(), date.getMinutes(), ...(seconds ? [date.getSeconds()] : [])];
  return parts.map((part) => String(part).padStart(2, "0")).join(":");
}

/** `940`, `88k`, `1.4M`. */
export function tokenCount(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  return tokens < 999_500 ? `${Math.round(tokens / 1000)}k` : `${(tokens / 1_000_000).toFixed(1)}M`;
}

/** `$1.20`, or `$0.004` for less than a cent. */
export function money(usd: number): string {
  return `$${usd > 0 && usd < 0.01 ? usd.toFixed(3) : usd.toFixed(2)}`;
}

/** 1,391. */
export function plainNumber(count: number): string {
  return count.toLocaleString("en-US");
}

export function countOf(count: number, one: string, many = `${one}s`): string {
  return `${plainNumber(count)} ${count === 1 ? one : many}`;
}

/** Foreign words in quotation marks; a path or a name without a space cannot be a sentence and stands bare. */
export function quoted(text: string): string {
  return /^[\p{L}\p{N}\p{M}_./@:-]+$/u.test(text) ? text : `“${text}”`;
}

/** `running “npm test -- cart”`, `reading src/cart.ts`. */
export function doingNow({ doing, subject }: StepWords): string {
  return subject === "" ? doing : `${doing} ${quoted(subject)}`;
}

export type TeamEndKind = "done" | "unconfirmed" | "failed" | "stopped";

export interface TeamEnd {
  readonly kind: TeamEndKind;
  /** Why, in plain words; absent for a result. */
  readonly reason?: string;
}

const MINUTES_PER_MS = 60_000;

/** 180000 → `3m`; 90000 → `1m 30s`; 60000 → `1m`; 45000 → `45s`. */
export function limitWords(ms: number): string {
  return ms >= MINUTES_PER_MS && ms % MINUTES_PER_MS === 0
    ? `${ms / MINUTES_PER_MS}m`
    : teamClock(ms);
}

/** 180000 → `3 minutes`; what is no whole number of minutes as {@link limitWords}. */
function minutesWords(ms: number): string {
  return ms >= MINUTES_PER_MS && ms % MINUTES_PER_MS === 0
    ? countOf(ms / MINUTES_PER_MS, "minute")
    : limitWords(ms);
}

const GAVE_NOTHING = "it gave no result";

/** What a fault says, and how a person says it. The first that fits counts. */
const FAULT_WORDS: readonly (readonly [RegExp, string])[] = [
  [
    /\b(?:401|403)\b|credential|authenticat|unauthori[sz]ed/iu,
    "the provider did not accept the sign-in",
  ],
  [
    /\b429\b|rate.?limit|too many requests|overloaded|\b529\b/iu,
    "the provider had too many requests",
  ],
  [/usage limit|quota|insufficient|credits/iu, "the plan or its credits are used up"],
  [
    /tool-call allowance|tool.?call.*(?:budget|limit)|no delegated tool/iu,
    "no steps left for this message, /continue goes on",
  ],
  [/Model provider .* failed: 4\d\d/iu, "the provider refused its request"],
  [/Model provider .* failed: 5\d\d/iu, "the provider had a fault"],
  [/ECONN|ENOTFOUND|ETIMEDOUT|fetch failed|socket/iu, "the provider could not be reached"],
  [/empty (?:result|answer|response|output)|no user-visible content/iu, GAVE_NOTHING],
];

/** The reason of a helper whose work was cut off with that of the whole team, or with its background task. */
export const IT_WAS_STOPPED = "it was stopped";

/** Three endings that core writes outside its list of failure beginnings. A test reads them out of core's source. */
export const TIMED_OUT = "member execution timed out after";
export const LEASE_LOST = "durable lease renewal failed for";
export const ELASTIC_FAILED = "member failed:";
const ELASTIC_LIMIT = "elastic society stopped at its wall-clock deadline";

/**
 * How a part ended, from what core says about it. `ok: false` with a text that begins like none of Omega's own failures
 * is a full result that Omega could not confirm: it is there and can be read, so it is not called failed. A helper that
 * writes such a beginning itself can only make its own row look failed, never done.
 */
export function teamEndOf(
  ok: boolean,
  summary: string,
  failureBeginnings: readonly string[],
  /** It waited for the person's answer when it ended. */
  asked = false,
): TeamEnd {
  if (ok) return { kind: "done" };
  if (summary.startsWith(TIMED_OUT)) {
    const ms = Number(/after (\d+)\s?ms/u.exec(summary)?.[1] ?? Number.NaN);
    const limit = Number.isFinite(ms) ? `limit of ${limitWords(ms)}` : "time limit";
    return {
      kind: "stopped",
      reason: !asked
        ? `Omega's ${limit}, it was working`
        : Number.isFinite(ms)
          ? `nobody answered in its ${minutesWords(ms)}`
          : "nobody answered in its time",
    };
  }
  if (summary.startsWith(LEASE_LOST))
    return { kind: "failed", reason: "Omega lost the record of its task" };
  if (summary.includes(ELASTIC_LIMIT))
    return {
      kind: "stopped",
      reason: `${asked ? "nobody answered before " : ""}Omega's time limit for this team`,
    };
  const begins = [...failureBeginnings, ELASTIC_FAILED].find((beginning) =>
    summary.startsWith(beginning),
  );
  if (begins === undefined)
    return summary.trim() === ""
      ? { kind: "failed", reason: GAVE_NOTHING }
      : { kind: "unconfirmed", reason: "not confirmed" };
  if (/^(?:empty|echo)-artifact:/u.test(begins)) return { kind: "failed", reason: GAVE_NOTHING };
  const fault = FAULT_WORDS.find(([said]) => said.test(summary))?.[1];
  // Work that was cut off did not fail.
  return fault === undefined && /abort|cancel/iu.test(summary)
    ? { kind: "stopped", reason: IT_WAS_STOPPED }
    : { kind: "failed", reason: fault ?? "it ended with an error" };
}

/** Headings, openings and signs that say nothing by themselves. */
const EMPTY_OPENING =
  /^(?:here (?:is|are)\b.*:|(?:my |the )?(?:report|findings|results?|summary|answer)\b[:.]?|final answer:?)$/iu;

/** The first sentence of a result that says something, without its signs. */
export function firstSentence(text: string): string {
  for (const line of text.split("\n")) {
    // A heading, a rule, or a note of Omega in front of its answer (one line in italics).
    if (/^\s*(?:#|```|---|===|_[^_]*_\s*$)/u.test(line)) continue;
    const plain = line
      .replace(/\*\*|__|`/gu, "")
      .replace(/^\s*(?:[-*•]|\d+[.)])\s+/u, "")
      .trim();
    if (plain === "" || EMPTY_OPENING.test(plain)) continue;
    // The dot behind a number ("1. the input") ends no sentence.
    const sentence = /^.{12,}?(?:(?<!\d)\.|[!?])(?=\s|$)/u.exec(plain);
    return sentence?.[0] ?? plain;
  }
  return text.replace(/\s+/gu, " ").trim();
}

export function lineCount(text: string): number {
  return text === "" ? 0 : text.split("\n").filter((line) => line.trim() !== "").length;
}
