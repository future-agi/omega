import { saysNo, saysStop } from "../answer-words.js";
import { printableRun, type ConsentKey, type KeyPart, type KeyParts } from "./consent-gesture.js";
import { KEY_ALONE_MS, msSince } from "./typing-pause.js";

/**
 * What a key does at the question about a folder. People type while that question comes up, so five rules hold for every key:
 *
 *  1. While words of the person stand in the message line, every key is for them, and Enter sends them.
 *  2. On an empty line only Up, Down and a number mark something, and "yes" with Enter right behind it. Anything else, known or not, takes
 *     the mark away, also the one that the card made itself. So an Enter answers what the key right before it marked, or what the card
 *     marked when no key came at all.
 *  3. What leads away from a yes counts at once.
 *  4. What leads to a yes waits until the question could be read.
 *  5. An Enter takes nothing back. Behind one that came too early or was held down no Enter answers for a second, unless the person marks
 *     something. One that is refused only for that does not begin the second anew: who presses again and again gets through.
 *
 * No clock and no screen here: the state, a key and what is true now give the next state and what is to be done.
 */
export interface FolderKeys {
  /** What the person marked: an answer by its place, or the line behind the answers. */
  readonly chosen?: number | undefined;
  /** A digit marked it, so it was named and need not be on the screen first. */
  readonly isNamed: boolean;
  /** Something came in: the card's own answer is not marked any more. */
  readonly isOwnGone: boolean;
  /** What the last key was for. While a message waits that was sent before, Enter goes with it. */
  readonly last: "words" | "question";
  /**
   * The words, as far as they were typed here on an empty line. They can be an answer when Enter comes right behind the last letter. Any
   * other key between makes them a message, and what was pasted or begun before is one too.
   */
  readonly typed: string;
  /** A digit or a "p" on the empty line, which can be the beginning of a sentence. */
  readonly begun: string;
  readonly begunAt: number;
  /** When an Enter came that gave no answer. */
  readonly enterAt: number;
}

export const NO_KEY_YET: FolderKeys = {
  isNamed: false,
  isOwnGone: false,
  last: "words",
  typed: "",
  begun: "",
  begunAt: Number.NEGATIVE_INFINITY,
  enterAt: Number.NEGATIVE_INFINITY,
};

/** What is true when the key comes. */
export interface FolderNow {
  readonly now: number;
  /** The answers in their order: whether each one trusts the folder. */
  readonly answers: readonly boolean[];
  /** The answer that a yes in words means. */
  readonly yes: number;
  /** The answer that the card marks by itself. Undefined while the folder is still read. */
  readonly own: number | undefined;
  /** Behind the answers stands the line that shows what the folder brings. */
  readonly canShow: boolean;
  /** Space changes how long the answer counts. */
  readonly hasSpace: boolean;
  /** What stands in the message line. */
  readonly words: string;
  /** A message that was sent before the question goes out behind the answer. */
  readonly isWaiting: boolean;
  /** The question has stood for long enough to be read. */
  readonly hasStood: boolean;
  /** That, and what the folder brings stands on it. */
  readonly isReadable: boolean;
  /** Its rows have not changed for a moment. */
  readonly isSettled: boolean;
  /** This Enter is held down, or it is one more press for the question before. */
  readonly isSecondPress: boolean;
  /** The key was typed at the shell, while the chat was stopped. */
  readonly isFromShell: boolean;
  /** "exit" leaves Omega here. */
  readonly canLeave: boolean;
}

/** `other`: something came in that is no key here. `isEnd`: the end mark of a paste, and what was said about its text stays. */
export type FolderKey = KeyPart | { readonly kind: "other"; readonly isEnd?: boolean };

/** `alone`: nothing followed a "p". `stopped`: `key` was typed at the shell after all, and before it the state was `before`. */
export type FolderPart =
  | FolderKey
  | { readonly kind: "alone" }
  | { readonly kind: "stopped"; readonly before: FolderKeys; readonly key: FolderKey };

export type FolderSays =
  | "early"
  | "choose"
  | "enter"
  | "none"
  | "second"
  | "side"
  | "alt"
  | "stop"
  | "pasted"
  | "pasted-words";
export type FolderAct =
  | { readonly do: "write"; readonly text: string }
  | { readonly do: "erase"; readonly signs: number }
  | { readonly do: "answer"; readonly at: number; readonly isNamed: boolean }
  | { readonly do: "send" | "later" | "leave" | "show" | "space" | "wait" }
  /** One line on the card. Without `what`: the line about the key before is over. */
  | { readonly do: "say"; readonly what?: FolderSays; readonly key?: string };

export interface FolderStep {
  readonly keys: FolderKeys;
  readonly acts: readonly FolderAct[];
}

/** Behind an Enter that gave no answer, the next one gives one only after this long (ms). */
const ENTER_AGAIN_MS = 1_000;
const DIGIT = /^\d$/u;
/** Only these two: "ok" and its like are words that people send. */
const isYesInWords = (text: string): boolean => /^y(?:es)?$/iu.test(text);
const wantsToLeave = (text: string): boolean => /^\s*\/?(?:exit|quit)\s*$/iu.test(text);
const isAnswer = (text: string): boolean => isYesInWords(text) || saysNo(text) || saysStop(text);

const isP = (text: string): boolean => text === "p" || text === "P";
/** Whether what comes now can belong to the sign before it. */
const goesOn = ({ begun, begunAt }: FolderKeys, { now }: FolderNow): boolean =>
  begun !== "" && msSince(begunAt, now) < KEY_ALONE_MS;

/** What is marked, and what Enter chooses when it is for the question. Undefined: nothing. */
export function markedIn(
  { chosen, isOwnGone }: FolderKeys,
  { own, answers, canShow }: Pick<FolderNow, "own" | "answers" | "canShow">,
): number | undefined {
  if (chosen !== undefined && (chosen < answers.length || canShow)) return chosen;
  return isOwnGone ? undefined : own;
}

/** Whether Enter is for the words, or for a message that waits. */
export const hasWordsEnter = (
  { last }: FolderKeys,
  { words, isWaiting }: Pick<FolderNow, "words" | "isWaiting">,
): boolean => words.trim() !== "" || (isWaiting && last === "words");

/** What the words say as an answer, when they were typed at the question. */
export function saidWith(
  { typed }: FolderKeys,
  { words, canLeave }: Pick<FolderNow, "words" | "canLeave">,
): "leave" | "later" | "no" | "yes" | undefined {
  if (words.trim() === "" || typed !== words) return undefined;
  if (canLeave && wantsToLeave(words)) return "leave";
  if (saysStop(words)) return "later";
  return saysNo(words) ? "no" : isYesInWords(words) ? "yes" : undefined;
}

export function pressed(keys: FolderKeys, part: FolderPart, at: FolderNow): FolderStep {
  if (part.kind === "stopped") return typedAtTheShell(part.before, part.key, at);
  if (at.isFromShell) return typedAtTheShell(keys, part, at);
  if (part.kind === "enter") return enter(keys, at);
  if (part.kind === "alone")
    return isP(keys.begun)
      ? { keys: { ...keys, begun: "" }, acts: [{ do: "show" }] }
      : { keys, acts: [] };
  const hasWords = at.words.trim() !== "";
  if (part.kind === "move" && !hasWords) return arrow(keys, part.delta, at);
  return unmarked(withoutMark(keys), part, at, hasWords);
}

/** Rule 2 in one place: whatever comes in, only what marks something itself leaves a mark. */
const withoutMark = (keys: FolderKeys): FolderKeys => ({
  ...keys,
  chosen: undefined,
  isNamed: false,
  isOwnGone: true,
});

function unmarked(
  keys: FolderKeys,
  part: FolderPart,
  at: FolderNow,
  hasWords: boolean,
): FolderStep {
  const inWords: FolderKeys = { ...keys, begun: "", last: "words", typed: "" };
  switch (part.kind) {
    case "esc":
      return { keys, acts: [{ do: "later" }] };
    case "press":
      if (!hasWords && !isP(keys.begun)) {
        if (DIGIT.test(part.key)) return digit(keys, part, at);
        if (part.key === " ") return space(keys, at);
        if (isP(part.key) && at.isReadable && !goesOn(keys, at))
          return {
            keys: { ...keys, begun: part.text, begunAt: at.now },
            acts: [SILENT, { do: "wait" }],
          };
      }
      return write(keys, part.text, at);
    case "text":
      return write(keys, part.text, at);
    case "paste":
      return write(keys, part.text, at, true);
    case "pasted-end": // it belongs to a paste and is no sign for the line, and a hand that pressed Enter hears of it
      return {
        keys: inWords,
        acts: [says(hasWordsEnter(inWords, at) ? "pasted-words" : "pasted")],
      };
    case "erase":
    case "clear":
      return erase(keys, part.kind === "clear", at);
    case "move":
    case "cursor":
      return { keys: inWords, acts: [hasWords ? says("side") : SILENT] };
    case "alt":
      return { keys: inWords, acts: [says("alt")] };
    default:
      return { keys: inWords, acts: part.kind === "other" && part.isEnd === true ? [] : [SILENT] };
  }
}

const SILENT: FolderAct = { do: "say" };
const says = (what: FolderSays, key?: string): FolderAct => ({
  do: "say",
  what,
  ...(key === undefined ? {} : { key }),
});

/** The key did nothing, and nothing is marked behind it. */
const dropped = (keys: FolderKeys, said: FolderAct): FolderStep => ({
  keys: withoutMark(keys),
  acts: [said],
});

function choose(keys: FolderKeys, to: number, at: FolderNow, isNamed: boolean): FolderStep {
  if (at.answers[to] === true && !at.isReadable) return dropped(keys, says("early"));
  return {
    keys: { ...keys, chosen: to, isNamed, last: "question", enterAt: NO_KEY_YET.enterAt },
    acts: [isNamed ? says("enter") : SILENT],
  };
}

function arrow(keys: FolderKeys, delta: -1 | 1, at: FolderNow): FolderStep {
  const marked = markedIn(keys, at);
  const last = at.answers.length - (at.canShow ? 0 : 1);
  const to =
    marked === undefined
      ? delta > 0
        ? noOf(at)
        : at.yes
      : Math.min(Math.max(0, marked + delta), last);
  return choose({ ...keys, begun: "" }, to, at, false);
}

function digit(
  keys: FolderKeys,
  { key, text }: { readonly key: string; readonly text: string },
  at: FolderNow,
): FolderStep {
  const begun = { ...keys, begun: goesOn(keys, at) ? keys.begun + text : text, begunAt: at.now };
  const to = Number(key) - 1;
  if (to < 0 || to > at.answers.length || (to === at.answers.length && !at.canShow))
    return dropped(begun, says("none", key));
  return choose(begun, to, at, true);
}

function space(keys: FolderKeys, at: FolderNow): FolderStep {
  const begun = {
    ...keys,
    ...(keys.begun === "" ? {} : { begun: `${keys.begun} `, begunAt: at.now }),
  };
  if (goesOn(keys, at)) return { keys: begun, acts: [] }; // "1 fix the login page"
  if (!at.isReadable) return dropped(begun, says("early"));
  if (!at.hasSpace) return { keys: begun, acts: [SILENT] };
  return { keys: { ...begun, last: "question" }, acts: [{ do: "space" }, SILENT] };
}

function write(keys: FolderKeys, text: string, at: FolderNow, isPasted = false): FolderStep {
  const { begun, typed } = keys;
  const isBegun = goesOn(keys, at) || begun.endsWith(" ") || /^[\p{P}\p{S}\s]/u.test(text);
  const signs = isBegun && at.words.trim() === "" ? begun + text : text;
  const isTyped = !isPasted && (at.words === "" || typed === at.words);
  return {
    keys: { ...keys, begun: "", last: "words", typed: isTyped ? at.words + signs : "" },
    acts: [{ do: "write", text: signs }, SILENT],
  };
}

function erase(keys: FolderKeys, isAll: boolean, at: FolderNow): FolderStep {
  if (at.words === "")
    return {
      keys: { ...keys, last: "words", begun: isAll ? "" : keys.begun.slice(0, -1) },
      acts: [SILENT],
    };
  return {
    keys: { ...keys, begun: "", last: "words", typed: "" },
    acts: [{ do: "erase", signs: isAll ? signsOf(at.words).length : 1 }, SILENT],
  };
}

function enter(keys: FolderKeys, at: FolderNow): FolderStep {
  if (isP(keys.begun)) return { keys: { ...keys, begun: "" }, acts: [{ do: "show" }] };
  return hasWordsEnter(keys, at) ? enterOfWords(keys, at) : enterOfQuestion(keys, at);
}

function enterOfWords(keys: FolderKeys, at: FolderNow): FolderStep {
  const said = saidWith(keys, at);
  if (said === undefined) return { keys, acts: [{ do: "send" }] };
  if (said === "yes" && !at.isReadable) return dropped(keys, says("early"));
  // An answer is no message, so it does not stay in the line.
  const taken: FolderAct = { do: "erase", signs: signsOf(at.words).length };
  const empty = { ...keys, typed: "" };
  if (said === "yes") {
    const { keys: marked, acts } = choose(empty, at.yes, at, true);
    return { keys: { ...marked, enterAt: at.now }, acts: [taken, ...acts] };
  }
  return {
    keys: empty,
    acts: [taken, said === "no" ? { do: "answer", at: noOf(at), isNamed: true } : { do: said }],
  };
}

function enterOfQuestion(keys: FolderKeys, at: FolderNow): FolderStep {
  const marked = markedIn(keys, at);
  if (marked === at.answers.length) return { keys, acts: [{ do: "show" }] };
  const answersNot = (what?: FolderSays): FolderStep => ({
    keys: { ...keys, enterAt: at.now },
    acts: what === undefined ? [] : [says(what)],
  });
  if (marked === undefined) return answersNot(keys.isOwnGone ? "choose" : "early");
  const isSoon = msSince(keys.enterAt, at.now) < ENTER_AGAIN_MS;
  if (at.isSecondPress)
    return answersNot(isSoon && keys.chosen !== undefined ? undefined : "second"); // the card says already that Enter chooses it
  if (at.answers[marked] === true ? !at.isReadable || !at.isSettled : !at.hasStood)
    return answersNot("early");
  if (isSoon) return { keys, acts: keys.chosen === undefined ? [says("early")] : [] };
  return {
    keys,
    acts: [{ do: "answer", at: marked, isNamed: keys.isNamed && marked === keys.chosen }],
  };
}

/** Nobody aimed it at this question. A sentence is kept all the same. */
function typedAtTheShell(keys: FolderKeys, part: FolderPart, at: FolderNow): FolderStep {
  if (part.kind === "enter") return { keys, acts: [says("stop")] };
  const isSentence = (part.kind === "text" || part.kind === "paste") && !isAnswer(part.text);
  return isSentence ? write(keys, part.text, at, true) : dropped(keys, says("stop"));
}

const noOf = ({ answers }: FolderNow): number => Math.max(0, answers.indexOf(false));

/**
 * What came in with one read, never nothing: a read that is no key at all takes the mark away too. Lines in one read are pasted, also where
 * the terminal does not say so. Only the plain Enter, Up and Down are these keys here.
 */
export function readOf(
  parts: KeyParts,
  input: string,
  key: ConsentKey,
  hasWords: boolean,
): readonly FolderKey[] {
  // A key that is held down over a slow line comes in one piece.
  if (/^[\u0008\u007f]+$/u.test(input)) return Array.from(input, () => ({ kind: "erase" }));
  const isPlain = key.shift !== true && key.ctrl !== true && key.meta !== true;
  if (key.return === true && !isPlain) return [{ kind: "cursor" }]; // Ctrl+Enter and its like are no Enter
  const isArrow = isPlain && (key.upArrow === true || key.downArrow === true);
  const found = [...parts.of(input, key, hasWords)].map(
    (part): FolderKey => (part.kind === "move" && !isArrow ? { kind: "cursor" } : part),
  );
  if (/[\r\n][^\r\n]/u.test(input)) {
    // Numbers with line ends between them would be keys, each for itself.
    const isKeys = found.some(({ kind }) => kind === "press" || kind === "enter");
    const text = isKeys ? printableRun(input) : undefined;
    if (text !== undefined) return [{ kind: "paste", text }];
    return found.length > 0
      ? found.map((part) => (part.kind === "text" ? { ...part, kind: "paste" } : part))
      : [{ kind: "other" }];
  }
  if (found.length > 0) return found;
  if (!/\[20[01]~/u.test(input)) return [{ kind: "cursor" }];
  return [{ kind: "other", isEnd: /^\u001b?\[201~$/u.test(input) }];
}

/** What a person sees as single signs. */
export const signsOf = (text: string): readonly string[] =>
  Array.from(new Intl.Segmenter().segment(text), ({ segment }) => segment);
