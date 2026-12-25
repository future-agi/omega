/**
 * @module shell-line-find
 *
 * What the expression of a `find` command says about one place below the folder it goes through: whether `find` hands it to a program
 * that may open it, and whether `find` goes into it. A test whose answer depends on the disk may be true and may be false.
 */
import path from "node:path";
import { isSurelyLike, isUncertain, mayBeLike } from "./name-patterns.js";
import { regExpTest } from "./own-fields.js";

/** A place below a folder that a command goes through. */
export interface WalkPlace {
  /** The folder as the command names it. */
  readonly folder: string;
  /** The place below that folder. */
  readonly below: string;
  readonly isLink: boolean;
  /** For a link: whether it leads to a folder. */
  readonly isFolder: boolean;
}

/** What is known of the name that a test looks at; inside a folder it is any name behind `path`. */
interface Item {
  readonly path?: string;
  readonly name?: string;
  readonly type?: string;
}

interface Answer {
  readonly mayBeTrue: boolean;
  readonly mayBeFalse: boolean;
  /** It may have been handed to a program that opens it. */
  readonly isHandedOver: boolean;
  /** `find` surely does not go into it. */
  readonly isPruned: boolean;
}
type Test = (item: Item) => Answer;

const EITHER: Answer = { mayBeTrue: true, mayBeFalse: true, isHandedOver: false, isPruned: false };
const TRUE: Answer = { ...EITHER, mayBeFalse: false };
const FALSE: Answer = { ...EITHER, mayBeTrue: false };
const HANDED_OVER: Answer = { ...EITHER, isHandedOver: true };

const both: (tests: readonly Test[]) => Test = (tests) => (item) => {
  let answer = TRUE;
  for (const test of tests) {
    if (!answer.mayBeTrue) break;
    const next = test(item);
    answer = {
      mayBeTrue: next.mayBeTrue,
      mayBeFalse: answer.mayBeFalse || next.mayBeFalse,
      isHandedOver: answer.isHandedOver || next.isHandedOver,
      isPruned: answer.isPruned || (next.isPruned && !answer.mayBeFalse),
    };
  }
  return answer;
};
const either: (tests: readonly Test[]) => Test = (tests) => (item) => {
  let answer = FALSE;
  for (const test of tests) {
    if (!answer.mayBeFalse) break;
    const next = test(item);
    answer = {
      mayBeTrue: answer.mayBeTrue || next.mayBeTrue,
      mayBeFalse: next.mayBeFalse,
      isHandedOver: answer.isHandedOver || next.isHandedOver,
      isPruned: answer.isPruned || (next.isPruned && !answer.mayBeTrue),
    };
  }
  return answer;
};
/** `A , B`: both are looked at, whatever the first says. */
const oneAfterTheOther: (tests: readonly Test[]) => Test = (tests) => (item) => {
  const answers = tests.map((test) => test(item));
  return {
    ...answers.at(-1)!,
    isHandedOver: answers.some((answer) => answer.isHandedOver),
    isPruned: answers.some((answer) => answer.isPruned),
  };
};
const not =
  (test: Test): Test =>
  (item) => {
    const answer = test(item);
    return { ...answer, mayBeTrue: answer.mayBeFalse, mayBeFalse: answer.mayBeTrue };
  };
const of = (isTrue: boolean): Answer => (isTrue ? TRUE : FALSE);
const likeName =
  (pattern: string): Test =>
  ({ name }) => {
    if (name === undefined || (mayBeLike(pattern, name) && !isSurelyLike(pattern, name)))
      return EITHER;
    return of(isSurelyLike(pattern, name));
  };
const likePath =
  (pattern: string): Test =>
  ({ path: place, name }) => {
    if (place === undefined) return EITHER;
    // Inside a folder: all names behind its path are like a pattern that ends with `*`.
    if (name === undefined)
      return pattern.endsWith("*") && isSurelyLike(pattern, place) ? TRUE : EITHER;
    if (mayBeLike(pattern, place) && !isSurelyLike(pattern, place)) return EITHER;
    return of(isSurelyLike(pattern, place));
  };
const hasType =
  (types: string): Test =>
  ({ type }) =>
    type === undefined || types === "" ? EITHER : of(types.split(",").includes(type));

/** Programs that show nothing that stands in a file they are given: they show, count, change or remove it. `ln` does, unless it makes a link to the name. */
const TAKES_ONLY_NAMES =
  /^(?:basename|chgrp|chmod|chown|dirname|du|echo|file|ls|mv|printf|readlink|realpath|rm|rmdir|stat|test|touch|unlink|wc|\[)$/;
export function takesOnlyNames(words: readonly string[]): boolean {
  const name = path.basename(words[0] ?? "");
  if (name === "ln") return words.some((word) => /^(?:-\w*s|--symbolic$)/.test(word));
  return regExpTest(TAKES_ONLY_NAMES, name);
}
/** Those among them that print the name, so that it may go on to the next program. */
export const printsNames = (words: readonly string[]): boolean =>
  /^(?:basename|dirname|du|echo|file|ls|printf|readlink|realpath|stat|wc)$/.test(
    path.basename(words[0] ?? ""),
  );

const RUNS = /^-(?:exec|execdir|ok|okdir)$/;
const PRINTS = /^-(?:f?print0?|f?printf)$/;
const OTHER_ACTION = /^-(?:delete|fls|ls)$/;
/** Options that are no test and always true. */
const OPTION =
  /^-(?:d|daystart|depth|follow|ignore_readdir_race|mount|noignore_readdir_race|noleaf|nowarn|warn|x|xdev)$/;
const WITH_VALUE =
  /^-(?:[aBcm]?(?:min|newer|time)|anewer|cnewer|flags|fstype|gid|group|i?lname|inum|i?regex|links|newer\w+|perm|samefile|size|uid|used|user|xtype)$/;
const FRONT_OPTION = /^-(?:[HLPEXs]+|O\d)$/;
const MAX_NESTED = 32;
/** Every place in the folder is held against the whole expression. A longer one counts as one that opens everything. */
const MAX_WORDS = 1_000;

export interface FindCommand {
  readonly folders: readonly string[];
  /** It goes through linked folders as well (`-L`). */
  readonly follows: boolean;
  /** It starts a program that opens what it finds. Otherwise it only prints the names. */
  readonly startsReader: boolean;
  /** Whether `opens` knows every test in it. Otherwise it may pass by a file. */
  readonly isCertain: boolean;
  readonly opens: (place: WalkPlace) => boolean;
}

/** `words` without `find` itself. `handsOn`: what it prints goes to a program that may open the names. Undefined when it opens nothing. */
export function readFind(words: readonly string[], handsOn: boolean): FindCommand | undefined {
  const start = words.findIndex((word) => /^[-(!]/.test(word) && !FRONT_OPTION.test(word));
  const front = start < 0 ? words : words.slice(0, start);
  const expression = start < 0 ? [] : words.slice(start);
  const follows =
    [...front].reverse().find((word) => /^-[HLP]$/.test(word)) === "-L" ||
    expression.includes("-follow");
  let at = 0;
  let startsReader = false;
  let prints = false;
  let acts = false;
  let deepest = Infinity;
  let isCertain = true;
  const one = (depth: number): Test => {
    const word = expression[at]!;
    at += 1;
    if (word === "(") {
      if (depth >= MAX_NESTED) {
        at = expression.length;
        startsReader = true;
        return () => HANDED_OVER;
      }
      const inner = list(depth + 1);
      if (expression[at] === ")") at += 1;
      return inner;
    }
    const value = (): string => expression[(at += 1) - 1] ?? "";
    if (/^-(?:i?name|i?path|i?wholename)$/.test(word)) {
      const pattern = value();
      if (isUncertain(pattern) || word.startsWith("-i")) isCertain = false;
      return word.endsWith("path") || word.endsWith("wholename")
        ? likePath(pattern)
        : likeName(pattern);
    }
    if (word === "-type") return hasType(value());
    if (word === "-prune") return () => ({ ...TRUE, isPruned: true });
    if (word === "-true" || word === "-false") return () => of(word === "-true");
    if (word === "-maxdepth" || word === "-mindepth" || word === "-regextype") {
      const given = value();
      if (word === "-maxdepth" && /^\d+$/.test(given)) deepest = Math.min(deepest, Number(given));
      return () => TRUE;
    }
    if (OPTION.test(word)) return () => TRUE;
    if (RUNS.test(word)) {
      acts = true;
      const from = at;
      while (
        at < expression.length &&
        expression[at] !== ";" &&
        !(expression[at] === "+" && expression[at - 1] === "{}")
      )
        at += 1;
      const started = expression.slice(from, at);
      at += 1;
      const isReader = !takesOnlyNames(started);
      startsReader ||= isReader;
      const isPassedOn = handsOn && printsNames(started);
      prints ||= isPassedOn;
      return () => (isReader || isPassedOn ? HANDED_OVER : EITHER);
    }
    if (PRINTS.test(word)) {
      acts = true;
      const isToFile = word.startsWith("-f");
      prints ||= handsOn || isToFile;
      for (let count = (isToFile ? 1 : 0) + (word.endsWith("f") ? 1 : 0); count > 0; count -= 1)
        value();
      return () => (handsOn || isToFile ? { ...TRUE, isHandedOver: true } : TRUE);
    }
    if (OTHER_ACTION.test(word)) {
      acts = true;
      if (word === "-fls") value();
      return () => TRUE;
    }
    if (WITH_VALUE.test(word)) value();
    isCertain = false;
    return () => EITHER;
  };
  const chain = (depth: number): Test => {
    const tests: Test[] = [];
    while (at < expression.length && !/^(?:-o|-or|,|\))$/.test(expression[at]!)) {
      let isTurned = false;
      for (; /^(?:!|-not)$/.test(expression[at] ?? ""); at += 1) isTurned = !isTurned;
      if (/^-(?:a|and)$/.test(expression[at] ?? "")) at += 1;
      else if (at < expression.length) tests.push(isTurned ? not(one(depth)) : one(depth));
    }
    return both(tests);
  };
  const list = (depth: number): Test => {
    const parts: Test[] = [];
    let branches = [chain(depth)];
    while (at < expression.length && expression[at] !== ")") {
      if (expression[at] === ",") {
        parts.push(either(branches));
        branches = [];
      }
      at += 1;
      branches.push(chain(depth));
    }
    parts.push(either(branches));
    return parts.length === 1 ? parts[0]! : oneAfterTheOther(parts);
  };
  const tests = [list(0)];
  // A `)` too many: `find` says so and does nothing.
  while (at < expression.length) {
    at += 1;
    tests.push(list(0));
  }
  if (!startsReader && !prints && (acts || !handsOn)) return undefined;
  const test = oneAfterTheOther(tests);
  const goesInFirst = expression.some((word) => /^-(?:d|delete|depth)$/.test(word));
  const isOpened = ({ isHandedOver, mayBeTrue }: Answer): boolean =>
    isHandedOver || (handsOn && !acts && mayBeTrue);
  const folders = front.filter((word) => !word.startsWith("-"));
  return {
    folders: folders.length > 0 ? folders : ["."],
    follows,
    startsReader,
    isCertain,
    opens: ({ folder, below, isLink, isFolder }) => {
      if (expression.length > MAX_WORDS) return true;
      const names = below.split(/[\\/]/).filter(Boolean);
      if (names.length > deepest) return false;
      // The line does not tell every folder, and a shell writes `~` out.
      const place = /^(?:~|$)/.test(folder)
        ? undefined
        : `${folder.replace(/\\/g, "/").replace(/\/+$/, "")}/${names.join("/")}`;
      const goesIn = isFolder && (follows || !isLink);
      const type = goesIn ? "d" : isLink && !follows ? "l" : "f";
      const at = place === undefined ? {} : { path: place };
      const own = test({ ...at, name: names.at(-1) ?? "", type });
      if (!goesIn || isLink) {
        if (isOpened(own)) return true;
        if (!goesIn) return false;
      }
      if ((own.isPruned && !goesInFirst) || names.length + 1 > deepest) return false;
      return isOpened(test(place === undefined ? {} : { path: `${place}/` }));
    },
  };
}
