/**
 * @module harness-os/deliverables/sheet/numbers
 *
 * Reads numbers and amounts written as text ("1.234,56 €", "$1,200", "12,34,567.89", "8%", "(300)").
 *
 * One rule: a text is only read in a way of its own when its currency and its way to write a number are certain. Every
 * other text is read as Omega 1.9.0 read it ({@link coerceNumber}), and a unit is shown as it was given.
 */

import type { CellValue, SheetColumn } from "./types.js";

/** A currency as it is written: the codes it can mean, and the number word before it, as in "万元". */
interface Currency {
  readonly name: string;
  readonly codes: readonly string[];
  readonly scale: string;
}

/** A text that is surely a number: its currency, and the plain text for each decimal mark that fits. */
interface Amount {
  readonly currency: Currency | undefined;
  readonly point: string | undefined;
  readonly comma: string | undefined;
}

/** What a numeric column holds: the unit to show and, per cell, the number (undefined: not a number). */
export interface ColumnNumbers {
  readonly unit?: string;
  readonly values: readonly (number | undefined)[];
  /** Amounts in another currency than the column's; they stay text. */
  readonly otherMoney: readonly string[];
  /** Whether the column names no currency and its cells name several. */
  readonly isMixed: boolean;
  /** What is said about texts such as "1.234", which is read as 1.234 and can also mean 1234. */
  readonly doubtful: readonly string[];
}

/** The signs and names that are certain, in small letters, and the codes each can mean, the likeliest first. */
const CURRENCIES: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries({
    "$ dollar dollars":
      "USD AUD BBD BMD BND BSD BZD CAD FJD GYD HKD JMD KYD LRD NAD NZD SBD SGD SRD TTD TWD XCD ARS CLP COP CUP DOP MXN UYU BRL NIO",
    "us$ usd 美元": "USD",
    "hk$ 港元": "HKD",
    "€ eur euro euros 欧元": "EUR",
    "£ pound pounds": "GBP EGP FKP GIP LBP SDG SHP SSP SYP",
    gbp: "GBP",
    "¥": "JPY CNY",
    "jpy yen 円": "JPY",
    "cny rmb yuan 元": "CNY",
    "₹ inr": "INR",
    "rs rs. rupee rupees": "INR LKR MUR NPR PKR SCR",
    "₩ won": "KRW",
    "฿ baht": "THB",
    "₺ lira": "TRY",
    "₽ ruble rubles": "RUB",
    zł: "PLN",
    kr: "DKK ISK NOK SEK",
    "₫": "VND",
    "₪": "ILS",
    "₱": "PHP",
    "₦": "NGN",
    "₴": "UAH",
    "₸": "KZT",
  }).flatMap(([names, codes]) =>
    names.split(" ").map((name): [string, string[]] => [name, codes.split(" ")]),
  ),
);
/** These and the currencies that are only known by their code, which has to be in capitals: "cup" is no Cuban peso. */
const CODES: ReadonlySet<string> = new Set([
  ...[...CURRENCIES.values()].flat(),
  ..."AED BDT BGN BHD CHF CZK HUF IDR JOD KES KWD MAD MYR OMR PEN QAR RON RSD SAR TND XAF XOF ZAR".split(
    " ",
  ),
]);
/** The currencies whose name says as much as their sign: "USD 5" counts in a column of "$", "CAD 5" does not. */
const SIGNS: ReadonlyMap<string, string> = new Map(
  Object.entries({ USD: "$", EUR: "€", GBP: "£", JPY: "¥", INR: "₹" }),
);

/** Read the cells of one numeric column. Numbers pass through; formulas and other texts give undefined. */
export function readColumnNumbers(column: SheetColumn, cells: readonly CellValue[]): ColumnNumbers {
  const given = column.unit?.trim() || undefined;
  const amounts = cells.map((cell) => (typeof cell === "string" ? readAmount(cell) : undefined));
  // Only a column without a unit, or with one like "per seat", leaves it to its cells to name the currency.
  const isOpen =
    column.type !== "percent" && (given === undefined || /^(?:\/|per(?!\p{L}))/iu.test(given));
  const signs = new Set(isOpen ? amounts.flatMap((amount) => signOf(amount?.currency) ?? []) : []);
  const unit = signs.size === 1 ? [...signs][0] : given;
  const own = column.type === "percent" ? undefined : currencyOfUnit(unit ?? "");

  const otherMoney: string[] = [];
  const staysText = cells.map((cell, index) => {
    const currency = amounts[index]?.currency;
    if (currency === undefined) return false;
    const isOther =
      signs.size > 1
        ? signOf(currency) !== undefined
        : own !== undefined && !own.codes.some((code) => currency.codes.includes(code));
    if (isOther) otherMoney.push(cell as string);
    // 1.9.0 did not read "7 EUR"; it counts in a column that surely means the same money.
    return isOther || (!(own && isSame(own, currency)) && coerceNumber(cell) === undefined);
  });

  // "10,5" says that the point in the "1.234" of its column is no decimal mark; a column with both ways says nothing.
  const certain = amounts
    .filter((_, index) => !staysText[index])
    .filter((amount) => amount !== undefined);
  const hasPoint = certain.some((amount) => amount.comma === undefined);
  const hasComma = certain.some((amount) => amount.point === undefined);
  const doubtful: string[] = [];
  const values = cells.map((cell, index) => {
    const amount = amounts[index];
    if (staysText[index]) return undefined;
    if (amount === undefined) return coerceNumber(cell);
    const { point, comma } = amount;
    let read = point ?? comma!;
    let other: string | undefined;
    if (point === undefined) {
      if (GROUP_OF_FOUR.test(cell as string)) other = read.replace(".", "");
    } else if (comma !== undefined && comma !== point) {
      const isPoint = point.includes("."); // "1.234", else "1,234", which is 1234 as ever
      if (isPoint && hasComma && !hasPoint) read = comma;
      else if (isPoint ? hasComma === hasPoint : hasComma) other = comma;
    }
    if (other === undefined) return coerceNumber(read);
    if (coerceNumber(cell) === undefined) {
      // 1.9.0 did not read "2.500 EUR", so it is no number until the way it is written is certain.
      doubtful.push(
        `${inNote(cell as string)} can mean ${coerceNumber(read)} or ${coerceNumber(other)}, so it stays text and sums leave it out`,
      );
      return undefined;
    }
    doubtful.push(`${inNote(cell as string)} is read as ${read}, but it can also mean ${other}`);
    return coerceNumber(read);
  });
  return {
    values,
    otherMoney,
    isMixed: signs.size > 1,
    doubtful,
    ...(unit !== undefined ? { unit } : {}),
  };
}

/** A text as a note names it, in quotes; a cell can hold thousands of characters, and a note has to stay readable. */
export function inNote(text: string): string {
  const [start] = /^.{0,60}/su.exec(text)!;
  return `"${start}${start.length < text.length ? "…" : ""}"`;
}

/** One value on its own, as Omega 1.9.0 read every cell: "$1,200", "8%", "(300)" (accounting negative). */
export function coerceNumber(value: CellValue): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value !== "string") return undefined;
  let text = value.trim();
  let sign = 1;
  if (/^\(.*\)$/.test(text)) {
    sign = -1;
    text = text.slice(1, -1);
  }
  const scale = text.endsWith("%") ? 0.01 : 1;
  const cleaned = text.replace(/%$/, "").replace(/[$€£¥,\s]/g, "");
  const number = Number(cleaned);
  return Number.isFinite(number) && cleaned.length > 0 ? sign * scale * number : undefined;
}

/** A bracket, a sign, a currency, a sign, digits, "%", a currency, a bracket. In "Rs.500" the point ends the name. */
const AMOUNT =
  /^(\()?([-+\u2212])?\s*([^\d()%+\u2212-]*?)\s*([-+\u2212])?\s*((?:(?<!\p{L})[.,])?\d[\d.,'’\s]*)(%)?\s*((?![.,'’\s])[^\d()%+\u2212-]*)(\))?$/u;
/** No amount is longer. */
const MAX_AMOUNT = 60;
/** Groups of three with one mark between them, as India writes them (12,34,567), or none. */
const POINT_NUMBER =
  /^(?:\d*|[1-9]\d{0,2}([,'’\s])\d{3}(?:\1\d{3})*|[1-9]\d?(?:,\d{2})+,\d{3})(?:\.\d+)?$/;
const COMMA_NUMBER = /^(?:\d*|[1-9]\d{0,2}([.'’\s])\d{3}(?:\1\d{3})*)(?:,\d+)?$/;
/** "12,3456" is an exchange rate, or 123456 where people put a comma after every fourth digit. */
const GROUP_OF_FOUR = /^\D*[1-9]\d{0,3},\d{4}\D*$/;

/** Take a text apart; undefined when it is no number for certain, or names something else than a currency. */
function readAmount(cell: string): Amount | undefined {
  // One space for many: the parts of the pattern that take spaces would share out a long run of them in every way.
  const text = cell.trim().replace(/\s+/g, " ");
  const parts = text.length > MAX_AMOUNT ? null : AMOUNT.exec(text);
  if (parts === null) return undefined;
  const [, open, before, first, after, written, percent = "", last, close] = parts;
  const sign = before ?? after;
  if (sign !== undefined && (open ?? (before && after)) !== undefined) return undefined; // "(\u22125)", "-$-5"

  const names = [first!, last!].filter((name) => name.trim() !== "");
  const currencies = names.map(currencyOf).filter((currency) => currency !== undefined);
  const [one, two] = currencies;
  if (currencies.length < names.length) return undefined;
  if (two !== undefined && !isSame(one!, two) && !isSame(two, one!)) return undefined; // "$5 EUR"
  const currency = two !== undefined && two.codes.length < one!.codes.length ? two : one;

  const digits = written!.trim();
  const plain = (number: string): string =>
    `${open ?? ""}${sign === undefined || sign === "+" ? "" : "-"}${number}${percent}${close ?? ""}`;
  const point = POINT_NUMBER.test(digits) ? plain(digits.replace(/[,'’\s]/g, "")) : undefined;
  const comma = COMMA_NUMBER.test(digits)
    ? plain(digits.replace(/[.'’\s]/g, "").replace(",", "."))
    : undefined;
  return point === undefined && comma === undefined ? undefined : { currency, point, comma };
}

/** The currency that a sign, a code or a name stands for; undefined when that is not certain. */
function currencyOf(text: string): Currency | undefined {
  // "万元" is a yuan with a number word; "韩元" is another currency, so other letters before the sign say no.
  const [, scale, name] = /^([十百千万萬亿億]+(?=[元円]$))?(.*)$/su.exec(
    text.normalize("NFKC").trim(),
  )!;
  const codes = CURRENCIES.get(name!.toLowerCase()) ?? (CODES.has(name!) ? [name!] : undefined);
  return codes && { name: name!, codes, scale: scale ?? "" };
}

/** The currency of a unit such as "€", "Euro" or "USD per seat"; "€/$" and "$ million" are not certain. */
function currencyOfUnit(unit: string): Currency | undefined {
  const [name, ...rest] = unit.split(/\/|(?<!\p{L})per(?!\p{L})/iu);
  const namesOther = rest
    .join(" ")
    .split(/[^\p{L}\p{Sc}]+/u)
    .some((word) => currencyOf(word));
  return namesOther ? undefined : currencyOf(name!);
}

/** Whether an amount in `cell` surely is an amount in the money of the column. */
function isSame(column: Currency, cell: Currency): boolean {
  const [likeliest] = column.codes;
  return (
    column.scale === cell.scale &&
    (column.codes.every((code) => cell.codes.includes(code)) ||
      (cell.codes[0] === likeliest && SIGNS.has(likeliest!)))
  );
}

/** The sign that shows a currency found in a cell; undefined when the cell alone does not settle it ("5 pounds"). */
function signOf(currency: Currency | undefined): string | undefined {
  if (currency === undefined || currency.scale !== "") return undefined;
  if (/^\p{Sc}$/u.test(currency.name)) return currency.name;
  return currency.codes.length === 1 ? SIGNS.get(currency.codes[0]!) : undefined;
}
