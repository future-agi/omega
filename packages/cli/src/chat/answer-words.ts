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

/** Words that mean: run nothing. They are a no at once, and Omega reads them. */
const STOP_WORDS: ReadonlySet<string> = new Set([
  "stop",
  "stop it",
  "stop that",
  "stop please",
  "please stop",
  "cancel",
  "cancel it",
  "cancel that",
  "abort",
  "halt",
  "quit",
  "exit",
  "wait",
  "don't",
  "dont",
  "do not",
  "don't do it",
  "dont do it",
  "never",
  "nah",
  "not now",
  "not yet",
  "later",
  "skip",
  "skip it",
  "hold on",
  "no way",
  "abbrechen",
  "warte",
  "arrête",
  "annuler",
  "attends",
  "para",
  "cancelar",
  "espera",
  "стоп",
  "отмена",
  "подожди",
  "रुको",
  "ruko",
  "停",
  "停止",
  "取消",
  "やめて",
  "キャンセル",
  "중지",
  "취소",
  "توقف",
]);

/** The words of a text without the signs around them, and once more without a last letter that was held too long. */
function bareWords(text: string): readonly string[] {
  const words = text
    .normalize("NFC")
    .toLowerCase()
    .replace(/\u2019/gu, "'")
    .replace(/[^\p{L}\p{M}\p{N}' ]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return [words, words.replace(/(\p{L})\1+$/u, "$1")];
}

/** The whole text is a no, also with a slip in it ("no??", "noo"). Only asked once the text is sent. */
export const saysNo = (text: string): boolean =>
  bareWords(text).some((words) => NO_WORDS.has(words));

/** The whole text says that nothing shall run: "stop", "cancel", "don't", "wait!". */
export const saysStop = (text: string): boolean =>
  bareWords(text).some((words) => STOP_WORDS.has(words));

/** Words that ask for more of the same, and thanks. They say nothing about what it is. */
const GO_ON_WORDS: ReadonlySet<string> = new Set([
  "go on",
  "go on please",
  "please go on",
  "go ahead",
  "keep going",
  "carry on",
  "continue",
  "continue please",
  "please continue",
  "proceed",
  "resume",
  "next",
  "more",
  "again",
  "try again",
  "thanks",
  "thank you",
  "weiter",
  "mach weiter",
  "bitte weiter",
  "weitermachen",
  "danke",
  "continuez",
  "vas y",
  "merci",
  "sigue",
  "continúa",
  "continua",
  "gracias",
  "obrigado",
  "продолжай",
  "дальше",
  "спасибо",
  "继续",
  "谢谢",
  "続けて",
  "ありがとう",
  "계속",
  "고마워",
  "जारी रखो",
  "aage badho",
  "تابع",
]);
export const isGoOn = (text: string): boolean =>
  bareWords(text).some((words) => GO_ON_WORDS.has(words));

const GREETINGS: ReadonlySet<string> = new Set([
  "hi",
  "hi there",
  "hey",
  "hey there",
  "hello",
  "hello there",
  "good morning",
  "good afternoon",
  "good evening",
  "good night",
  "bye",
  "goodbye",
  "hallo",
  "guten morgen",
  "guten tag",
  "guten abend",
  "gute nacht",
  "tschüss",
  "bonjour",
  "bonsoir",
  "salut",
  "hola",
  "buenos días",
  "buenas tardes",
  "buenas noches",
  "adiós",
  "olá",
  "bom dia",
  "ciao",
  "привет",
  "здравствуйте",
  "नमस्ते",
  "namaste",
  "こんにちは",
  "你好",
  "안녕하세요",
  "مرحبا",
]);
/** The whole text is a greeting, also "hello Omega". */
export const isGreeting = (text: string): boolean =>
  bareWords(text).some((words) => GREETINGS.has(words.replace(/ omega$/u, "")));

/** Words that allow no more than this one time. They count where a plain yes covers more: `only this time` stands there as a line. */
const ONLY_NOW: ReadonlySet<string> = new Set([
  "o",
  "once",
  "only once",
  "just once",
  "yes once",
  "this once",
  "just this once",
  "only this time",
  "just this time",
  "this time",
  "this time only",
  "only this run",
  "only this one",
  "just this one",
  "yes only this one",
  "one time",
  "only one time",
]);
export const saysOnlyNow = (text: string): boolean =>
  bareWords(text).some((words) => ONLY_NOW.has(words));

const NEAR_YES = ["yes", "yeah", "yep", "yup", "ok", "okay", "sure", "once"] as const;

/** A yes with a slip in it: "yse", "ok?", "yy". Never a yes, but worth asking for once more. */
export function couldBeYes(text: string): boolean {
  if (saysNo(text) || saysStop(text)) return false;
  return bareWords(text).some(
    (word) =>
      YES_WORDS.has(word) || (word.length > 1 && NEAR_YES.some((yes) => isOneSlipFrom(word, yes))),
  );
}

/** One letter too many, one missing, one wrong, or two that changed places. */
function isOneSlipFrom(word: string, right: string): boolean {
  if (Math.abs(word.length - right.length) > 1) return false;
  let start = 0;
  while (start < word.length && word[start] === right[start]) start += 1;
  const [a, b] = [word.slice(start), right.slice(start)];
  return (
    a.slice(1) === b.slice(1) ||
    a.slice(1) === b ||
    a === b.slice(1) ||
    (a.length > 1 && a[0] === b[1] && a[1] === b[0] && a.slice(2) === b.slice(2))
  );
}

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

/** Text that can still become a yes or a no when more follows: "ye", "no th". */
export function mayBecomeAnswer(text: string): boolean {
  const begun = text
    .normalize("NFC")
    .trimStart()
    .toLowerCase()
    .replace(/[.!。！]+\s*$/u, "")
    .replace(/\s+/gu, " ");
  return [begun, begun.trimEnd()].some((part) =>
    [...YES_WORDS, ...NO_WORDS].some((word) => word.startsWith(part)),
  );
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
  /** What to type, for somebody who typed something else. */
  readonly keys: string;
}
export const QUICK_PICK_QUESTION: YesInLine = {
  keys: "Type o to allow it once, or d for no:",
  is: (answer) => ["once", "session"].includes(lineChoice(answer) ?? ""),
  listed: ["o", "once", "s", "session"],
};
/** For an edit, and for a command that is asked about again and again: `s` allows the later ones as well, so it counts only once the question could be read. */
export const EDIT_QUICK_PICK_QUESTION: YesInLine = {
  ...QUICK_PICK_QUESTION,
  listed: ["o", "once"],
};
export const YES_OR_NO_QUESTION: YesInLine = {
  keys: "Type y for yes, or n for no:",
  is: (answer) => ["y", "yes"].includes(answer),
  listed: ["y", "yes"],
};
/** The same with the answer for the rest of the chat, which counts only once the question could be read. */
export const YES_NO_OR_SESSION_QUESTION: YesInLine = {
  keys: "Type y for yes, s for all edits in this chat, or n for no:",
  is: (answer) => ["y", "yes", "s", "session"].includes(answer),
  listed: ["y", "yes"],
};

const TOO_EARLY_IN_LINE =
  "Not used: that came before the question could be read. Your answer, please:\n";
const MESSAGE_KEPT = "Your message is kept. Your answer, please:\n";
/** A word that the line chat's question does not list ("yes", "1") counts once the question has stood for this long (ms). */
const LINE_READABLE_MS = 600;

/** Choices that another question has. */
const OTHER_CHOICE = /^(?:session|always|all)$/iu;

/**
 * What is said to a wrong key ("x", "3", "/help"), to a choice that this question does not have ("always", "ok" where only y
 * counts) and to a yes with a slip in it ("yse"), so that it is asked for once more. Undefined for all the rest, which is a
 * no at once: Enter alone, "stop", and whatever else Omega reads next.
 */
export function askOnceMore(answer: string | undefined, { keys }: YesInLine): string | undefined {
  const said = answer?.trim() ?? "";
  if (said === "" || saysNo(said) || saysStop(said)) return undefined;
  const isKey = [...said].length === 1 || /^[/!]/u.test(said) || !/\p{L}/u.test(said);
  if (!isKey && !OTHER_CHOICE.test(said) && !couldBeYes(said)) return undefined;
  const shown = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]{1,16}$/u.test(said) ? `\u201c${said}\u201d` : "That";
  return `${shown} is not an answer here. ${keys}\n`;
}

/**
 * The answer to a question of the line chat. When a message was begun before the question, the first line goes on with
 * that message, however late it comes ("only then deplo" and then "y"), and the question is asked again. A yes in a word
 * that does not stand on the question, and that came before the question could be read, is asked for once more, and then
 * it is a no. A yes in other words ("yes, please") is asked for again as well. `again`: the same question stands there a
 * second time, so a yes that was typed ahead does not count, whatever its word. `ask`: what is said then, in place of the
 * question itself.
 */
export async function readableAnswer(
  session: {
    readonly line?: QuestionLine;
    readLine(render: (origin: string) => void): Promise<string | undefined>;
  },
  say: (text: string) => void,
  yes: YesInLine,
  render: (origin: string) => void,
  { again = false, ask }: { readonly again?: boolean; readonly ask?: string | undefined } = {},
): Promise<string | undefined> {
  let askAgain = ask;
  for (let asked = again ? 1 : 0; asked < 3; asked += 1) {
    const why = askAgain;
    let at = Number.POSITIVE_INFINITY;
    let isDrawnAgain = false; // after a stop of the process
    const answer = await session.readLine((origin) => {
      if (why === undefined || isDrawnAgain) render(origin);
      if (why !== undefined) say(why);
      isDrawnAgain = true;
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
    if (!early || !yes.is(word) || (!again && yes.listed.includes(word))) return answer;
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
