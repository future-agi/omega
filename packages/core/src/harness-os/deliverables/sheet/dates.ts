/**
 * @module harness-os/deliverables/sheet/dates
 *
 * Reads a date that can only mean one day and says how a spreadsheet shows it as it was written: "3 April 2025" is
 * day 45750 with the format `d mmmm yyyy`. A text that can be read in two ways ("03/04/2025") is not a date here.
 */

/** A day as a spreadsheet stores it: the day count since 1900 and the number format that shows the written form. */
export interface WrittenDate {
  readonly serial: number;
  readonly format: string;
}

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const DATE_FORMS = [
  // 2025-04-03, 2025/4/3, 2025-04-03 14:30, 2025年4月3日
  /^(?<y>\d{4})(?<s>[-/.])(?<m>\d{1,2})\k<s>(?<d>\d{1,2})(?:[ T](?<h>\d{2}):(?<min>\d{2})(?::(?<sec>\d{2}))?)?$/d,
  /^(?<y>\d{4})年(?<m>\d{1,2})月(?<d>\d{1,2})日$/d,
  // 3 April 2025, 3-Apr-2025, 3rd Apr. 2025; April 3, 2025
  /^(?<d>\d{1,2})(?:st|nd|rd|th|\.)?[ -](?<m>[A-Za-z]{3,9})\.?,?[ -](?<y>\d{4})$/d,
  /^(?<m>[A-Za-z]{3,9})\.? (?<d>\d{1,2})(?:st|nd|rd|th)?,? (?<y>\d{4})$/d,
  // 31.12.2025 and 12/31/2025: one of the two numbers is over 12 and must be the day
  /^(?<d>1[3-9]|2\d|3[01])(?<s>[-/.])(?<m>0?[1-9]|1[0-2])\k<s>(?<y>\d{4})$/d,
  /^(?<m>0?[1-9]|1[0-2])(?<s>[-/.])(?<d>1[3-9]|2\d|3[01])\k<s>(?<y>\d{4})$/d,
];
/** Excel counts a 29 February 1900 that never was, so days before March 1900 differ between programs. */
const FIRST_SERIAL = 61;

/** The date a text names without doubt, or undefined. */
export function readDate(text: string): WrittenDate | undefined {
  const written = text.trim();
  for (const form of DATE_FORMS) {
    const match = form.exec(written);
    if (match === null) continue;
    const part = match.groups!;
    const month = /^\d/.test(part.m!) ? Number(part.m) : monthNumber(part.m!);
    const day = Number(part.d);
    const time = Date.UTC(Number(part.y), month - 1, day);
    if (Number(part.y) < 1900 || month < 1 || month > 12 || new Date(time).getUTCDate() !== day)
      return undefined;
    const clock = [part.h, part.min, part.sec].map((value) => Number(value ?? 0));
    if (clock[0]! > 23 || clock[1]! > 59 || clock[2]! > 59) return undefined;
    const serial = time / 86_400_000 + 25_569;
    if (serial < FIRST_SERIAL) return undefined;
    return {
      serial: serial + (clock[0]! * 3600 + clock[1]! * 60 + clock[2]!) / 86_400,
      format: dateFormat(written, match),
    };
  }
  return undefined;
}

/** The day of a serial as `2025-04-03`, for a date that a formula computed. */
export function isoDate(serial: number): string {
  const time = (Math.floor(serial) - 25_569) * 86_400_000;
  return serial >= FIRST_SERIAL && time < Date.UTC(10_000, 0, 1)
    ? new Date(time).toISOString().slice(0, 10)
    : String(serial);
}

/** "apr", "sept" and "april" → 4; 0 for a word that is no month. */
function monthNumber(word: string): number {
  const name = word.toLowerCase();
  return (
    MONTHS.findIndex(
      (month) =>
        month === name || month.slice(0, 3) === name || (name === "sept" && month === "september"),
    ) + 1
  );
}

/** Put the format codes where the year, month and day stand; everything between them is shown as written. */
function dateFormat(written: string, match: RegExpExecArray): string {
  const named = /[A-Za-z]/.test(match.groups!.m!);
  const codes = Object.entries(match.groups!)
    .filter(([name, text]) => name !== "s" && text !== undefined)
    .map(([name, text]) => ({ at: match.indices!.groups![name]!, code: formatCode(name, text!) }))
    .sort((a, b) => a.at[0] - b.at[0]);
  let format = named ? "[$-409]" : ""; // the month name in English, also in a German or Japanese Excel
  let end = 0;
  for (const { at, code } of codes) {
    format += literal(written.slice(end, at[0])) + code;
    end = at[1];
  }
  return format + literal(written.slice(end));
}

function formatCode(name: string, text: string): string {
  if (name === "y") return "yyyy";
  if (name === "min") return "mm";
  if (name === "sec") return "ss";
  if (name === "m" && /^\D/.test(text))
    return text.length > 4 || text.toLowerCase() === "june" || text.toLowerCase() === "july"
      ? "mmmm"
      : "mmm";
  return name.repeat(text.length);
}

/** Text between the codes; a plain "/" would become the date separator of the reader's language. */
function literal(text: string): string {
  return /^[-. ,:]*$/.test(text) ? text : `"${text}"`;
}
