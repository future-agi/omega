/**
 * How wide the terminal draws the signs that Unicode calls ambiguous, such as `●`, `…`, `→` and `─`. With a Chinese, Japanese
 * or Korean font many terminals give them two cells, and a row counted with one cell for each is torn apart.
 *
 * The terminal is asked once, with the question of an ordinary start (background-question.ts): a few signs of each kind are
 * written, it says where the cursor stands, and they are taken back. Terminals differ by kind: the old console of Windows
 * with a Chinese font draws `●` in two cells and `─` in one.
 */
import { countWideSigns, type WideSigns } from "../cell-width.js";
import { DA1_QUERY, type TerminalBackgroundIo } from "./terminal-background.js";

/** A kind of signs: some that stand for it, and which signs it holds. A sign belongs to the first kind that holds it. */
const KINDS: readonly { readonly signs: string; readonly holds: RegExp }[] = [
  { signs: "─│╭", holds: /[\u2500-\u257f]/u },
  { signs: "█▌▍▏", holds: /[\u2580-\u259f]/u },
  { signs: "•", holds: /\u2022/u },
  { signs: "·", holds: /\u00b7/u },
  { signs: "…", holds: /[\u2024-\u2027]/u },
  { signs: "—–", holds: /[\u2010-\u2017]/u },
  { signs: "“”‘’", holds: /[\u2018-\u201f]/u },
  { signs: "❯›✓✗", holds: /[\u203a\u2700-\u27bf]/u },
  { signs: "→←↑↓", holds: /[\u2190-\u21ff]/u },
  { signs: "≥≤≈", holds: /[\u2200-\u22ff]/u },
  { signs: "×÷°", holds: /[\u00a1-\u00bf\u00d7\u00f7]/u },
  { signs: "éü", holds: /[\u00c0-\u02ff]/u },
  { signs: "αΩ", holds: /[\u0370-\u03ff]/u },
  { signs: "яж", holds: /[\u0400-\u04ff]/u },
  { signs: "●○■▲◇", holds: /./u },
];

const ESC = "\x1b";
const WHERE = `${ESC}[6n`;
/** One frame for the terminal, in one write: the signs are gone again before it shows anything. */
export const WIDTH_QUERY =
  `${ESC}[?2026h${ESC}7${WHERE}` +
  KINDS.map(({ signs }) => `${signs}${WHERE}${ESC}8`).join("") +
  `${ESC}[K${ESC}[?2026l`;
/** So many times the terminal says where the cursor is: once before the signs, then behind those of each kind. */
export const WIDTH_REPLIES = KINDS.length + 1;

const PLACE = /^\x1b\[(\d{1,5});(\d{1,5})R$/u;

/** What the terminal has said, from all its replies in their order; `undefined` when it cannot be read from them. */
export function signsOfReplies(
  said: readonly string[],
): { readonly signs: WideSigns | undefined } | undefined {
  const places = said.map((reply) => PLACE.exec(reply)?.slice(1).map(Number));
  const [start, ...behind] = places;
  if (start === undefined || behind.length !== KINDS.length) return undefined;
  const wide: boolean[] = [];
  for (const [index, { signs }] of KINDS.entries()) {
    const place = behind[index];
    const cells = (place?.[1] ?? 0) - start[1]!;
    // At the edge of the window the signs went on in the next row.
    if (place?.[0] !== start[0] || cells < signs.length || cells > 2 * signs.length)
      return undefined;
    wide.push(cells > signs.length);
  }
  if (!wide.includes(true)) return { signs: undefined };
  const isWide = (sign: string): boolean => wide[KINDS.findIndex(({ holds }) => holds.test(sign))]!;
  return { signs: { isWide, isTold: true } };
}

/** The replies to this start's question so far; `undefined` when none is awaited. They can come late, when the chat is there. */
let replies: string[] | undefined;
let askedAt = 0;
/** So long an answer can take (ms). After that a place of the cursor is what it looks like. */
const ANSWER_EXPECTED_MS = 60_000;

/** The question goes out now. */
export function widthsAsked(): void {
  replies = [];
  askedAt = Date.now();
}

export function awaitsPlaces(): boolean {
  if (Date.now() - askedAt > ANSWER_EXPECTED_MS) replies = undefined;
  return replies !== undefined;
}

/**
 * Takes a reply to the question, and counts with the answer when it was the last one. False: it is something else. Some
 * terminals say F3 with Shift in the same way, so a place counts only while one is awaited, at the latest until DA1.
 */
export function heardPlace(event: string): boolean {
  if (!awaitsPlaces()) return false;
  if (/^\x1b\[\?[\d;]*c$/u.test(event)) replies = undefined;
  if (replies === undefined || !PLACE.test(event)) return false;
  replies.push(event);
  if (replies.length === WIDTH_REPLIES) {
    const heard = signsOfReplies(replies);
    replies = undefined;
    if (heard !== undefined) countWideSigns(heard.signs);
  }
  return true;
}

/** What was read, without the replies to the question. */
export function withoutPlaces(read: string): string {
  return read.replace(/\x1b\[\d{1,5};\d{1,5}R/gu, (reply) => (heardPlace(reply) ? "" : reply));
}

/**
 * Until the terminal has said how it is, all these signs may be wide for a person who reads Chinese, Japanese or Korean. Not
 * on Windows: its start waits for the answer, and where none can be read most of its fonts have narrow signs.
 */
export function expectWideSigns(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "win32" && readsEastAsian(env, platform))
    countWideSigns({ isWide: () => true, isTold: false });
}

/**
 * The question for the background with this one before it: for the starts that wait for an answer (entry.tsx). `alone`: only
 * this one goes out, because the colour is known or not wanted (`NO_COLOR`).
 */
export function askingWidthsToo(io: TerminalBackgroundIo, alone = false): TerminalBackgroundIo {
  let read = "";
  return {
    ...io,
    write: (data) => {
      widthsAsked();
      io.write(WIDTH_QUERY + (alone ? DA1_QUERY : data));
    },
    subscribe: (listener) =>
      io.subscribe((chunk) => {
        read = withoutPlaces(read + chunk);
        listener(chunk);
      }),
  };
}

/** Whether the language of this start is Chinese, Japanese or Korean. */
export function readsEastAsian(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  // One of them is enough: programs and ssh set LC_CTYPE to a bare UTF-8. Windows says it nowhere there.
  const said = [env["LC_ALL"], env["LC_CTYPE"], env["LANG"]];
  if (platform === "win32") said.push(Intl.DateTimeFormat().resolvedOptions().locale);
  return said.some((language) => /^(?:zh|ja|ko)(?![a-z])/iu.test(language ?? ""));
}

/**
 * Whether a start asks. Not in a terminal that may print the question as text, and not for a chat without pictures
 * (`isPlain`): a screen reader could read the signs out. On Windows only for a person who reads one of these languages:
 * elsewhere no console there has such a font.
 */
export function startAsksWidths(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly isTTY: boolean;
  readonly isPlain: boolean;
  readonly platform?: NodeJS.Platform;
}): boolean {
  const platform = options.platform ?? process.platform;
  if (
    options.isPlain ||
    !options.isTTY ||
    /^(?:dumb|linux|eterm.*)$/iu.test((options.env["TERM"] ?? "").trim())
  )
    return false;
  return platform !== "win32" || readsEastAsian(options.env, platform);
}
