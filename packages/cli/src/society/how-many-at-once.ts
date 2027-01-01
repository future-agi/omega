/**
 * How many agents of one team work at the same time, and why that many. The one place for every team of a chat: the parts
 * that Omega names itself, and the team of a step of a plan. The number of agents has no limit here; those beyond the
 * width begin as places get free, and `provider-pace.ts` slows all of them down when the provider asks for it.
 */
import {
  OMEGA_FAN_OUT_DEFAULT_CONCURRENCY,
  OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV,
} from "@omega/core";

/** Without a wish of the person. With so many at work the screen still takes every letter at once (measured with 16, 24, 32). */
export const USUAL_AT_ONCE = 16;
/** The most that work at once, whatever is asked for or set. More than that make the person wait for the keys they press. */
export const MOST_AT_ONCE = 32;
/** Under a limit of money: each call holds the most that it can cost, so with few of them there is room for long answers. */
export const AT_ONCE_UNDER_A_LIMIT = OMEGA_FAN_OUT_DEFAULT_CONCURRENCY;
/** A model on this computer answers a few at a time; the others would stand in its queue. */
export const AT_ONCE_ON_THIS_COMPUTER = 4;

type Env = Readonly<Record<string, string | undefined>>;

/**
 * - `all`: every part has its place from the beginning.
 * - `asked`: so many were asked for.
 * - `most`: more were asked for than work at the same time.
 * - `usual`: nobody asked for a number.
 * - `set`: the person set it before the chat began.
 * - `money`: the chat has a limit of money.
 * - `computer`: the model runs on this computer.
 */
export type WhyAtOnce = "all" | "asked" | "most" | "usual" | "set" | "money" | "computer";

export interface AtOnce {
  readonly atOnce: number;
  readonly why: WhyAtOnce;
}

export interface TeamToSeat {
  /** How many parts are named; 0 when they are still to be found. */
  readonly parts?: number;
  /** How many the person wants to work at the same time. */
  readonly asked?: number | undefined;
  readonly hasMoneyLimit?: boolean;
  readonly isOnThisComputer?: boolean;
}

/**
 * The width set in the environment, a whole number from 1 to {@link MOST_AT_ONCE}, or undefined; blanks set nothing. It
 * holds whatever the model asks for.
 *
 * @throws RangeError - When it is set to anything else, a larger number too. The chat then does not start.
 */
export function atOnceSet(env: Env = process.env): number | undefined {
  const raw = env[OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV];
  if (raw === undefined || raw.trim() === "") return undefined;
  const set = Number(raw);
  if (!Number.isSafeInteger(set) || set < 1 || set > MOST_AT_ONCE)
    throw new RangeError(
      `${OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV} must be an integer between 1 and ${MOST_AT_ONCE}, got ${raw}.`,
    );
  return set;
}

/** A team whose way has a width of its own (4), unless one was set in the environment. */
export const atOnceSetOrFew = (env: Env = process.env): number =>
  atOnceSetUpToMost(env) ?? OMEGA_FAN_OUT_DEFAULT_CONCURRENCY;

export function howManyAtOnce(team: TeamToSeat, env: Env = process.env): AtOnce {
  const set = atOnceSetUpToMost(env);
  if (set !== undefined) return { atOnce: set, why: "set" };
  const parts = Math.max(0, team.parts ?? 0);
  const asked = wholeNumber(team.asked);
  const most = asked ?? USUAL_AT_ONCE;
  if (team.hasMoneyLimit === true && most > AT_ONCE_UNDER_A_LIMIT)
    return { atOnce: AT_ONCE_UNDER_A_LIMIT, why: "money" };
  if (asked === undefined && team.isOnThisComputer === true)
    return { atOnce: AT_ONCE_ON_THIS_COMPUTER, why: "computer" };
  if (parts > 0 && parts <= most) return { atOnce: parts, why: "all" };
  if (asked === undefined) return { atOnce: most, why: "usual" };
  return { atOnce: most, why: (team.asked ?? 0) > MOST_AT_ONCE ? "most" : "asked" };
}

/** The same without a team, for a text about agents: a wrong number in the environment does not stop a text. */
export function usuallyAtOnce(env: Env = process.env): AtOnce {
  try {
    return howManyAtOnce({}, env);
  } catch {
    return { atOnce: USUAL_AT_ONCE, why: "usual" };
  }
}

function wholeNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(1, Math.min(Math.floor(value), MOST_AT_ONCE))
    : undefined;
}

/** The width set, for one team: a larger number than {@link MOST_AT_ONCE} is that much. What is no whole number still throws. */
function atOnceSetUpToMost(env: Env): number | undefined {
  const set = Number(env[OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV]);
  return Number.isSafeInteger(set) && set > MOST_AT_ONCE ? MOST_AT_ONCE : atOnceSet(env);
}

/** Minimum number of distinct parallel workstreams created when auto-decomposing a requested multi-agent fan-out. */
export const MIN_AUTO_FAN_OUT_PARTS = 4;

export interface AutoFanOutSizing {
  /** Requested scale parsed from natural fan-out phrasing (e.g. 12 for "dozens", 100 for "100s", or an explicit count). */
  readonly requested?: number | undefined;
  /** Explicit `atOnce` argument supplied on the tool call, if any. */
  readonly explicitAtOnce?: number | undefined;
  /** Number of concrete targets extracted from the coarse task text. */
  readonly extractedTargets?: number;
  /** Number of connected read-only MCP servers available to inspect. */
  readonly mcpServers?: number;
  /** Hard upper bound on queued parts (`PARTS_AT_MOST`). */
  readonly maxParts?: number;
  readonly hasMoneyLimit?: boolean;
  readonly isOnThisComputer?: boolean;
}

/**
 * Computes how many parallel workstreams auto-decomposition should emit for a requested multi-agent swarm/fan-out:
 * always at least {@link MIN_AUTO_FAN_OUT_PARTS} (4), scaling smoothly with extracted targets, requested counts,
 * and the active concurrency window from {@link howManyAtOnce} up to `maxParts`.
 */
export function autoFanOutPartCount(sizing: AutoFanOutSizing, env: Env = process.env): number {
  const maxParts = Math.max(MIN_AUTO_FAN_OUT_PARTS, Math.floor(sizing.maxParts ?? 10_000));
  const extracted = Math.max(0, Math.floor(sizing.extractedTargets ?? 0));
  const mcp = Math.max(0, Math.floor(sizing.mcpServers ?? 0));
  const requested =
    typeof sizing.requested === "number" && Number.isFinite(sizing.requested) && sizing.requested >= 2
      ? Math.floor(sizing.requested)
      : undefined;
  const explicitAtOnce =
    typeof sizing.explicitAtOnce === "number" &&
    Number.isFinite(sizing.explicitAtOnce) &&
    sizing.explicitAtOnce >= 2
      ? Math.floor(sizing.explicitAtOnce)
      : undefined;

  if (extracted >= MIN_AUTO_FAN_OUT_PARTS) {
    return Math.min(maxParts, extracted);
  }

  const wanted = requested ?? explicitAtOnce;
  if (wanted !== undefined) {
    if (wanted <= MOST_AT_ONCE) {
      return Math.min(maxParts, Math.max(MIN_AUTO_FAN_OUT_PARTS, wanted));
    }
    const concurrency = howManyAtOnce(
      {
        parts: wanted,
        asked: explicitAtOnce ?? wanted,
        ...(sizing.hasMoneyLimit !== undefined ? { hasMoneyLimit: sizing.hasMoneyLimit } : {}),
        ...(sizing.isOnThisComputer !== undefined
          ? { isOnThisComputer: sizing.isOnThisComputer }
          : {}),
      },
      env,
    ).atOnce;
    return Math.min(maxParts, Math.max(MIN_AUTO_FAN_OUT_PARTS, concurrency));
  }

  const baseline = Math.max(
    MIN_AUTO_FAN_OUT_PARTS,
    mcp > 0 ? Math.min(mcp + 1, USUAL_AT_ONCE) : MIN_AUTO_FAN_OUT_PARTS,
  );
  return Math.min(maxParts, baseline);
}
