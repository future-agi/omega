// House-style dates for Studio: "11:04 AM" today, "Nov 20, 10:00 AM" earlier this year, "Nov 20, 2025, 10:00 AM"
// before that, in the reader's time zone. Pure, apart from the caller's clock.
import { createElement, type ReactElement } from "react";
import { exactTime } from "../threads/history-words.js";

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** The short house-style words for a moment, judged against `now`. */
export function whenWords(ms: number, now: number = Date.now()): string {
  const at = new Date(ms);
  const today = new Date(now);
  const clock = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(ms);
  if (sameDay(at, today)) return clock;
  const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", ...(at.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) }).format(ms);
  return `${day}, ${clock}`;
}

/** A moment as a `<time>`: the house-style words, the ISO value as `dateTime` and the full timestamp as its title. Text that is no date is shown as given. */
export function When({ at, now }: { readonly at: string; readonly now?: number }): ReactElement {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return createElement("span", null, at);
  return createElement("time", { dateTime: at, title: exactTime(ms) }, whenWords(ms, now));
}
