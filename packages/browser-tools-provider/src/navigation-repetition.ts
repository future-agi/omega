import type { JsonObject } from "@omega/core";

/**
 * navigation-repetition — session-scoped repetition advisories for the browser tools.
 *
 * WHY THIS EXISTS. The semantic progress guard ({@link BrowserSemanticProgressTracker}) fingerprints
 * page CONTENT and deliberately strips the query string, so it only catches an agent re-rendering the
 * same state. Measured on the GAIA iterate lane (batch of 10, 6 failures), the budget burn that
 * actually killed runs sat exactly in that blind spot:
 *
 *   1. IDENTICAL URL LOOPS. An agent re-issues `browser_open` of the byte-identical search/API URL a
 *      dozen times (same Bing query, same World Bank endpoint), because the result page repaints with
 *      just enough noise (ads, timestamps, "related" modules) that no two content fingerprints match.
 *      Each open is cheap to serve and ruinous to the task: 600 s of budget evaporate and the
 *      finalization window arrives before the fact was ever extracted. The query string IS the content
 *      selector for these URLs, so repetition is detected on the full URL, not the fingerprint.
 *
 *   2. PER-ORIGIN WALL RETRIES. An anti-bot interstitial is reported per-occurrence
 *      ({@link detectBrowserChallenge}), and each occurrence reads like a fresh, local event — so the
 *      agent "pivots" from one walled Google query to the NEXT walled Google query and collects 5-10
 *      challenges from the same origin in one session. The missing information is not "this page is
 *      walled" but "this origin has already walled you N times; it will not clear this session". Only
 *      a session-scoped counter can say that.
 *
 * Both advisories are ADVISORY ONLY: an optional, machine-readable notice on the tool result, shaped
 * like {@link BrowserSemanticProgressNotice} / {@link BrowserChallengeNotice}. Nothing is blocked and
 * no content is withheld — a deliberate re-open (a poll that genuinely needs fresh data, a paginated
 * API walk whose URLs differ per page) still succeeds; the notice is what tells the agent the budget
 * is being spent on a route that has already answered.
 */

export const OMEGA_BROWSER_NAVIGATION_REPETITION_PROTOCOL = "omega-browser-navigation-repetition/v1" as const;

/** First two opens of one URL are free (initial open + one deliberate retry); the third is a loop. */
export const OMEGA_BROWSER_REPEATED_OPEN_THRESHOLD = 3;
/** The first wall from an origin is reported plainly; the second means the origin is closed this session. */
export const OMEGA_BROWSER_REPEATED_CHALLENGE_THRESHOLD = 2;

export interface BrowserNavigationRepetitionNotice extends JsonObject {
  readonly protocol: typeof OMEGA_BROWSER_NAVIGATION_REPETITION_PROTOCOL;
  readonly status: "repeated-navigation" | "repeated-origin-challenge";
  /** The exact URL (repeated-navigation) or origin (repeated-origin-challenge) that keeps recurring. */
  readonly subject: string;
  /** How many times the session has repeated the behavior, this observation included. */
  readonly count: number;
  readonly message: string;
  readonly requiredStrategyChange: string;
}

/**
 * Counts exact-URL opens and per-origin anti-bot observations over ONE browser session.
 * Reset alongside the semantic progress tracker whenever the session is discarded or rebound.
 */
export class BrowserNavigationRepetitionTracker {
  private readonly openCounts = new Map<string, number>();
  private readonly challengeCounts = new Map<string, number>();

  /**
   * Record one `browser_open` of `url`. Only opens are counted — clicks, waits and snapshots on an
   * already-open page are not new fetches, and a reload the agent chose deliberately is not a loop.
   */
  observeOpen(url: string): BrowserNavigationRepetitionNotice | undefined {
    const key = repetitionUrlKey(url);
    const count = (this.openCounts.get(key) ?? 0) + 1;
    this.openCounts.set(key, count);
    if (count < OMEGA_BROWSER_REPEATED_OPEN_THRESHOLD) return undefined;
    return {
      protocol: OMEGA_BROWSER_NAVIGATION_REPETITION_PROTOCOL,
      status: "repeated-navigation",
      subject: key,
      count,
      message:
        `This exact URL has now been opened ${count} times in this session. A repeated open fetches the ` +
        "same class of page again and spends the remaining budget without adding information.",
      requiredStrategyChange:
        "Do not open this URL again. Use the result you already received from it, or change the approach: " +
        "different query terms, a different source, a direct deep link, or an official API/feed.",
    };
  }

  /**
   * Record one observed anti-bot interstitial from `url`'s origin. The origin — not the full URL — is
   * the unit that stays walled: an engine that refuses one automated query refuses the next one too.
   */
  observeChallenge(url: string): BrowserNavigationRepetitionNotice | undefined {
    const key = repetitionOriginKey(url);
    const count = (this.challengeCounts.get(key) ?? 0) + 1;
    this.challengeCounts.set(key, count);
    if (count < OMEGA_BROWSER_REPEATED_CHALLENGE_THRESHOLD) return undefined;
    return {
      protocol: OMEGA_BROWSER_NAVIGATION_REPETITION_PROTOCOL,
      status: "repeated-origin-challenge",
      subject: key,
      count,
      message:
        `${key} has now served ${count} anti-bot / human-verification interstitials in this session. ` +
        `Retrying ${key} with another query or path will keep hitting the same wall.`,
      requiredStrategyChange:
        `Treat ${key} as unavailable for the rest of this task. Route every remaining lookup through ` +
        `origins that have answered this session, a direct source page, or an official API/feed — never ` +
        `back through ${key}.`,
    };
  }

  reset(): void {
    this.openCounts.clear();
    this.challengeCounts.clear();
  }
}

/**
 * The repetition key for opens. The fragment is dropped (it selects a position, not content); the
 * query string is KEPT — for search-result and API URLs the query is what selects the content, so
 * `?q=a` and `?q=b` are different fetches while `?q=a` opened twice is the same one.
 */
export function repetitionUrlKey(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}${url.search}`;
  } catch {
    return value.split("#", 1)[0] ?? value;
  }
}

/** The repetition key for walls: the origin alone. An unparseable URL keys on its hash-less self. */
export function repetitionOriginKey(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return value.split("#", 1)[0] ?? value;
  }
}
