import type { CalendarDate } from "./relative-time.js";

// Calendar arithmetic shared by the answer-side resolver (relative-time.ts) and the event-time proposer's day forms
// (event-envelope-forms.ts). Internal: not re-exported from the package index.

export const MONTH_NAMES: readonly string[] = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December"
];

/** Shift by whole days, through UTC so no local zone can move the answer. */
export function shiftDays(date: CalendarDate, delta: number): CalendarDate {
  const ms = Date.UTC(date.year, date.month - 1, date.day) + delta * 86400000;
  const shifted = new Date(ms);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate()
  };
}

export function renderDay(date: CalendarDate): string {
  return `${date.day} ${MONTH_NAMES[date.month - 1]} ${date.year}`;
}
