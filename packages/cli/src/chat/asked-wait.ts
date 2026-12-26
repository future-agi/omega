/** The time a provider asks to wait, and how a person reads it. */

// How it is read stands in a file that every command loads anyway.
export {
  answerBody,
  askedWaitMs,
  clockAheadMs,
  countsByTheMinute,
  endInWords,
  LONGEST_NAMED_WAIT_MS,
  limitEndIn,
  limitWaitMs,
  namedWaitMs,
  RATE_LIMIT_WAIT_MS,
  usedUpMs,
} from "./usage-limit-error.js";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS =
  "January February March April May June July August September October November December".split(
    " ",
  );

/**
 * The day (none for today) and the time of `at` on the clock of this computer, not earlier than it is. A wait is counted from
 * when it is read, so the same moment can come out a little later the second time: 3 seconds make no other minute.
 */
function dayAndTime(at: number, now: number): { readonly day?: string; readonly time?: string } {
  const end = new Date(Math.ceil((at - 3_000) / 60_000) * 60_000);
  const dayOf = (date: Date): number =>
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
  const days = dayOf(end) - dayOf(new Date(now));
  const time = [end.getHours(), end.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
  if (days <= 0) return { time };
  if (days === 1) return { day: "tomorrow", time };
  if (days < 7) return { day: DAYS[end.getDay()]!, time };
  const day = `${end.getDate()} ${MONTHS[end.getMonth()]}`;
  return days <= 8 ? { day, time } : { day };
}

/** `until 14:30`, `until tomorrow at 09:00`, `until Monday at 09:00`, and for more than 8 days `until 1 February`. */
export function untilMoment(at: number, now = Date.now()): string {
  const { day, time } = dayAndTime(at, now);
  return `until ${day === undefined ? time : time === undefined ? day : `${day} at ${time}`}`;
}

/** `for 2 hours`, and from a day on the moment, which says more: `until Thursday at 16:00`. */
export const forHowLong = (ms: number, now = Date.now()): string =>
  ms < 86_400_000 ? `for ${waitInWords(ms)}` : untilMoment(now + ms, now);

/** `at 14:30`, `tomorrow at 09:00`, `on Monday at 09:00`, `on 1 February`. */
export function atMoment(at: number, now = Date.now()): string {
  const { day, time } = dayAndTime(at, now);
  if (day === undefined) return `at ${time}`;
  const on = day === "tomorrow" ? day : `on ${day}`;
  return time === undefined ? on : `${on} at ${time}`;
}

/** `ms` in words, never less than it is: `20 s`, `2 minutes`, `1 hour 30 minutes`. */
export function waitInWords(ms: number): string {
  const seconds = Math.ceil(ms / 1_000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.ceil(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const count = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? "" : "s"}`;
  return [
    ...(hours > 0 ? [count(hours, "hour")] : []),
    ...(minutes % 60 > 0 ? [count(minutes % 60, "minute")] : []),
  ].join(" ");
}
