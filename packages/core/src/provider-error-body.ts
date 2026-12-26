/**
 * provider-error-body.ts — how much of a vendor's reply the message of a provider's error holds.
 *
 * A reply of up to {@link MESSAGE_BODY_CHARS} characters is held whole. A longer one is shortened, and `…` stands for each
 * part left out: JSON stays JSON (its long texts, lists, objects and deep parts are shortened, the fields that name the
 * reason stay), any other text keeps its start and its end.
 *
 * What masks an error's message looks for whole values, so everything that masks runs before the reply is shortened:
 * the masks a provider gave with {@link maskErrorBody}, then the credential values the process knows. A text is not
 * cut inside a run of characters without a space either ({@link shorterText}), for a value nobody named.
 *
 * Internal to the core package (not exported from the package root).
 */
import {
  maskKnownCredentialValues,
  maskKnownSecretSpellingsUnion,
  secretValueSpellings,
} from "./provider-secret-mask.js";

/** The most characters of a vendor's reply that an error's message holds. */
const MESSAGE_BODY_CHARS = 16_384;

/** How a longer JSON reply is shortened, the mildest way first: characters of a text, entries of a list or an object, levels. */
const SHORTER_JSON = [
  [8_000, 100, 16],
  [2_000, 20, 8],
  [500, 20, 4],
  [500, 1, 4],
] as const;

/** Fields that name the reason. They stay however many others an object has. */
const REASON_FIELDS = new Set([
  "error",
  "errors",
  "message",
  "msg",
  "detail",
  "details",
  "reason",
  "description",
  "code",
  "type",
  "status",
]);

/** Values from this length on are masked: shorter ones cannot be told from ordinary text. */
const MIN_MASKED_LENGTH = 4;

type TextMask = (text: string) => string;
const masks = new WeakMap<Response, readonly TextMask[]>();

/**
 * Names what has to be masked in the reply of `response` before it is shortened: a mask, or the values a request sent
 * (in every spelling text can carry). For a provider that masks its error's message afterwards. Returns `response`.
 */
export function maskErrorBody(response: Response, hidden: TextMask | readonly string[]): Response {
  masks.set(response, [
    ...(masks.get(response) ?? []),
    typeof hidden === "function" ? hidden : (text) => withoutValues(text, hidden),
  ]);
  return response;
}

function withoutValues(text: string, values: readonly string[]): string {
  const masked = maskKnownSecretSpellingsUnion(text, secretValueSpellings(values));
  // The spellings above are the ones of 8 characters and more.
  const short = new Set(
    values
      .filter((value) => value.length >= MIN_MASKED_LENGTH && value.length < 8)
      .flatMap((value) => [JSON.stringify(value).slice(1, -1), value]),
  );
  return [...short].reduce((rest, value) => rest.split(value).join("[redacted]"), masked);
}

/** The reply `body` of `response` as the error's message holds it. */
export function errorMessageBody(response: Response, body: string): string {
  if (body.length <= MESSAGE_BODY_CHARS) return body;
  let masked: string;
  try {
    masked = maskKnownCredentialValues(
      (masks.get(response) ?? []).reduce((text, mask) => mask(text), body),
    );
  } catch {
    return "[body withheld]";
  }
  let reply: unknown;
  try {
    reply = JSON.parse(masked);
  } catch {
    return shorterText(masked, MESSAGE_BODY_CHARS);
  }
  for (const [chars, entries, levels] of SHORTER_JSON) {
    const text = JSON.stringify(shorterJson(reply, chars, entries, levels));
    if (text.length <= MESSAGE_BODY_CHARS) return text;
  }
  return shorterText(masked, MESSAGE_BODY_CHARS);
}

function shorterJson(value: unknown, chars: number, entries: number, levels: number): unknown {
  if (typeof value === "string") return shorterText(value, chars);
  if (value === null || typeof value !== "object") return value;
  if (levels === 0) return "…";
  const shorter = (item: unknown): unknown => shorterJson(item, chars, entries, levels - 1);
  if (Array.isArray(value)) {
    const kept: unknown[] = value.filter((_item, index) => index < entries).map(shorter);
    return value.length > entries ? [...kept, "…"] : kept;
  }
  const fields = Object.entries(value);
  let others = 0;
  const kept = fields.filter(([key]) => REASON_FIELDS.has(key) || (others += 1) <= entries);
  return Object.fromEntries([
    ...kept.map(([key, item]) => [shorterText(key, chars), shorter(item)]),
    ...(kept.length < fields.length ? [["…", "…"]] : []),
  ]);
}

/**
 * `text` in at most `limit` characters: three quarters of that from its start, the rest from its end, `…` between them. A
 * run of ASCII characters without a space, a quote or an angle bracket (a key, an address) is left out whole, not cut.
 */
function shorterText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = Math.floor((limit * 3) / 4);
  let start = text.length - (limit - end - 1);
  while (parts(text, end)) end -= 1;
  while (parts(text, start)) start += 1;
  return `${text.slice(0, end)}…${text.slice(start)}`;
}

/** Whether a cut at `at` parts a run of {@link shorterText} or the two halves of one character. */
function parts(text: string, at: number): boolean {
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  return (
    (inRun(before) && inRun(after)) ||
    (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)
  );
}

function inRun(code: number): boolean {
  return code > 0x20 && code < 0x7f && code !== 0x22 && code !== 0x3c && code !== 0x3e;
}

/**
 * The time now on the clock of the server that sent an answer with these headers, in Unix milliseconds; `now`, the time of
 * this computer, when they do not tell it. A moment that the server names, such as the end of a limit, is one on its clock:
 * read on a clock that is seven seconds behind, a limit of a minute lasts longer than a minute.
 */
export function answerClock(headers: Headers, now: number = Date.now()): number {
  const date = headers.get("date");
  const at = date === null ? Number.NaN : Date.parse(date);
  // The header names a whole second, which can be nearly over.
  return Number.isFinite(at) ? at + 999 : now;
}
