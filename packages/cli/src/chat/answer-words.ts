import { msSince } from "./tui/typing-pause.js";

/** What a person can type at a question of Omega, in the full-screen chat and in the line chat. */

const YES_WORDS: ReadonlySet<string> = new Set([
  "y",
  "yes",
  "yeah",
  "yep",
  "ok",
  "okay",
  "once",
  "oui",
  "sí",
  "si",
  "sim",
  "ja",
  "да",
  "हाँ",
  "हां",
  "haan",
  "はい",
  "是",
  "네",
  "نعم",
]);
const NO_WORDS: ReadonlySet<string> = new Set([
  "n",
  "no",
  "no thanks",
  "nope",
  "deny",
  "non",
  "nein",
  "não",
  "nao",
  "нет",
  "नहीं",
  "nahi",
  "いいえ",
  "不",
  "否",
  "아니요",
  "لا",
]);

/** `yes` or `no` when the whole text is that word. "ok do this instead" is neither. */
export function answerInWords(text: string): "yes" | "no" | undefined {
  const words = text
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/[.!。！]+$/u, "")
    .replace(/\s+/gu, " ");
  return YES_WORDS.has(words) ? "yes" : NO_WORDS.has(words) ? "no" : undefined;
}

const AGREES: ReadonlySet<string> = new Set(
  "yes yeah yep yup ok okay sure allow allowed approve approved accept confirm agreed fine go do run proceed continue".split(
    " ",
  ),
);
const POLITE: ReadonlySet<string> = new Set(
  "please it this that ahead on for then now of course thanks thank you".split(" "),
);

/**
 * A yes in other words than the question knows: "yes, please", "sure", "go ahead", "ok do it". It is neither a yes nor a
 * no: nothing runs, nothing is refused, and the question says which key it wants.
 */
export function soundsLikeYes(text: string): boolean {
  if (answerInWords(text) !== undefined) return false;
  const words = text
    .toLowerCase()
    .split(/[\s,.!]+/u)
    .filter((word) => word !== "");
  return (
    words.length <= 6 &&
    words.some((word) => AGREES.has(word)) &&
    words.every((word) => AGREES.has(word) || POLITE.has(word))
  );
}

/** A new line as it goes behind a message that was begun before. */
function behind(begun: string, text: string): string {
  return begun.length === 0 || /\s$/u.test(begun) || /^\s/u.test(text) ? text : ` ${text}`;
}

/** Whether `text` says something to Omega: no command, more than a single key, and no yes or no with a slip in it ("yes \\"). */
export function saysSomething(text: string): boolean {
  const said = text.trim();
  if (!/[\p{L}\p{N}]/u.test(said) || /^[/!]/u.test(said) || /^[\u0000-\u007f]$/u.test(said))
    return false;
  return answerInWords(said.replace(/[\p{P}\p{S}]+/gu, " ")) === undefined;
}

/** The key a sign stands for: a 1 of any script is `1`. Never a letter or a sign, which can begin a sentence. */
export function questionKey(sign: string): string {
  if (!/^\p{Nd}$/u.test(sign)) return sign;
  // The ten digits of a script follow each other, so the number of digits before this one is its value.
  let value = 0;
  while (value < 9 && /^\p{Nd}$/u.test(String.fromCodePoint(sign.codePointAt(0)! - value - 1)))
    value += 1;
  return String(value);
}

export type LineChoice = "once" | "session" | "deny";

/** The choice that a line at the line chat's question names. */
export function lineChoice(answer: string | undefined): LineChoice | undefined {
  const said = answer?.trim().toLowerCase() ?? "";
  const word = answerInWords(said);
  if (said === "o" || word === "yes" || questionKey(said) === "1") return "once";
  if (said === "s" || said === "session" || questionKey(said) === "2") return "session";
  return said === "d" || word === "no" ? "deny" : undefined;
}

/** What the line chat's input can do with a line that was no answer to its question. */
export interface QuestionLine {
  /** What stood in the message line when the question came. */
  readonly begun: () => string;
  /** Put text back behind that. */
  readonly giveBack: (text: string) => void;
  /** Send a line as the next message. */
  readonly send: (line: string) => void;
}

/** What is a yes at a question of the line chat, and which of these answers stand on it. */
export interface YesInLine {
  readonly is: (answer: string) => boolean;
  readonly listed: readonly string[];
}
export const QUICK_PICK_QUESTION: YesInLine = {
  is: (answer) => ["once", "session"].includes(lineChoice(answer) ?? ""),
  listed: ["o", "once", "s", "session"],
};
export const YES_OR_NO_QUESTION: YesInLine = {
  is: (answer) => ["y", "yes"].includes(answer),
  listed: ["y", "yes"],
};

const TOO_EARLY_IN_LINE =
  "Not used: that came before the question could be read. Your answer, please:\n";
const MESSAGE_KEPT = "Your message is kept. Your answer, please:\n";
/** A word that the line chat's question does not list ("yes", "1") counts once the question has stood for this long (ms). */
const LINE_READABLE_MS = 600;

/**
 * The answer to a question of the line chat. When a message was begun before the question, the first line goes on with
 * that message, however late it comes ("only then deplo" and then "y"), and the question is asked again. A yes in a word
 * that does not stand on the question, and that came before the question could be read, is asked for once more, and then
 * it is a no. A yes in other words ("yes, please") is asked for again as well. `shownMore`: the same question stands there
 * a second time with more to read, so a yes that was typed ahead does not count, whatever its word.
 */
export async function readableAnswer(
  session: {
    readonly line?: QuestionLine;
    readLine(render: (origin: string) => void): Promise<string | undefined>;
  },
  say: (text: string) => void,
  yes: YesInLine,
  render: (origin: string) => void,
  shownMore = false,
): Promise<string | undefined> {
  let askAgain: string | undefined;
  for (let asked = shownMore ? 1 : 0; asked < 3; asked += 1) {
    const why = askAgain;
    let at = Number.POSITIVE_INFINITY;
    const answer = await session.readLine((origin) => {
      if (why === undefined) render(origin);
      else say(why);
      at = Date.now();
    });
    if (answer !== undefined && asked === 0 && (session.line?.begun() ?? "").trim().length > 0) {
      session.line?.giveBack(answer);
      askAgain = MESSAGE_KEPT;
      continue;
    }
    const early = at === Number.POSITIVE_INFINITY || msSince(at) < LINE_READABLE_MS;
    const word = answer?.trim().toLowerCase() ?? "";
    if (soundsLikeYes(word)) {
      askAgain = "Type yes to allow it, or no:\n";
      continue;
    }
    if (!early || !yes.is(word) || (!shownMore && yes.listed.includes(word))) return answer;
    if (askAgain === TOO_EARLY_IN_LINE) return "";
    askAgain = TOO_EARLY_IN_LINE;
  }
  return "";
}

/** Said when a line was no answer: the tool did not run, and the line is not lost. */
export function noLineAnswer(answer: string | undefined, line?: QuestionLine): string {
  const begun = line?.begun() ?? "";
  if (
    line !== undefined &&
    answer !== undefined &&
    answer.trim().length > 0 &&
    begun.trim().length > 0
  ) {
    line.giveBack(behind(begun, answer));
    return "Not run. What you typed is back in your message.\n";
  }
  if (line !== undefined && answer !== undefined && saysSomething(answer)) {
    line.send(answer.trim());
    return "Not run. Omega reads what you wrote next.\n";
  }
  return "Denied: no valid choice entered. The action did not run.\n";
}
