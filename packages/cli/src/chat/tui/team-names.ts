/**
 * What a helper is called on the team board (pure). A name is given when its task is handed over and never changes: its
 * role when nobody else under the same leader has it, otherwise what its task is about, otherwise a number. A name holds
 * letters, digits, spaces and `- _ . /` only, so it can never be a sentence, and it can never pass for Omega or for you:
 * none begins with Omega's name.
 */

import { regExpTest } from "../../own-fields.js";

const NAME_CHARS = 24;

/** Letters of other alphabets that look like the Latin ones a reserved name is written with. */
const LOOK_ALIKES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    а: "a",
    α: "a",
    е: "e",
    ε: "e",
    ё: "e",
    о: "o",
    ο: "o",
    σ: "o",
    օ: "o",
    м: "m",
    μ: "m",
    ԍ: "g",
    ɡ: "g",
    у: "y",
    υ: "u",
    ү: "y",
    γ: "y",
    и: "u",
    ս: "u",
    п: "n",
    η: "n",
    ո: "n",
    ѕ: "s",
    ԁ: "d",
    і: "i",
    ι: "i",
    ӏ: "l",
    к: "k",
    κ: "k",
    г: "r",
    т: "t",
    τ: "t",
    ѡ: "w",
    ω: "w",
    "0": "o",
    "1": "l",
  }),
);

/** `text` with look-alike letters made equal, without marks, spaces and signs. */
export function folded(text: string): string {
  return Array.from(text.normalize("NFKD").toLowerCase())
    .map((letter) => LOOK_ALIKES.get(letter) ?? letter)
    .filter((letter) => /[a-z0-9]/u.test(letter))
    .join("");
}

/** What tells two names of helpers apart: letters of every alphabet count, with their marks. */
export function nameKey(name: string): string {
  return Array.from(name.normalize("NFKC").toLowerCase())
    .map((letter) => LOOK_ALIKES.get(letter) ?? letter)
    .filter((letter) => /[\p{L}\p{N}\p{M}]/u.test(letter))
    .join("");
}

const RESERVED = new Set(
  [
    "Omega",
    "you",
    "need you",
    "needs you",
    "your yes",
    "done",
    "failed",
    "stopped",
    "working",
    "waiting",
    "waits",
    "paused",
    "to come",
    "not begun",
    "no end",
    "team",
    "first try",
    "second try",
    "third try",
    "messages",
    "yes",
    "no",
  ].map(folded),
);

/** Behind the name of Omega any words would look like its own ("OMEGA ASKS delete src"); w, y and r stand for ω, γ and г. */
const OMEGAS_NAME = /^[ow]me[gyr]a/u;
const OMEGAS_SIGN = /^[\u03a9\u2126](?!\p{Script=Greek})/u;

/** A role as a name, `undefined` when it is none: `login-reader` → `Login reader`. */
export function roleName(role: string | undefined): string | undefined {
  if (role === undefined) return undefined;
  const words = role.replace(/[-_]+/gu, " ").trim().toLowerCase();
  if (words === "" || /^(?:member|agent|worker|helper|candidate)?[\s\d/]*$/u.test(words))
    return undefined;
  if (words === "aux") return "Specialist";
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** The role inside an id that Omega makes: `candidate-0-login-reader` and `agent-1-researcher`. */
export function roleOfId(memberId: string): string | undefined {
  return /^(?:candidate|agent)-\d+-(.+)$/u.exec(memberId)?.[1];
}

/** A part that the model has named itself: `dell-xps-13` → `Dell xps 13`. An id that Omega counts or puts together is no name. */
function partName(id: string | undefined): string | undefined {
  const words = (id ?? "")
    .replace(/[-_]+/gu, " ")
    .trim()
    .toLowerCase()
    .replace(/ (?:lane|part|task|subtask)$/u, "");
  if (!/\p{L}{3}/u.test(words)) return undefined;
  if (
    /\b(?:agent|candidate|child|item|lane|member|node|part|shard|step|subtask|task|thing)\b/u.test(
      words,
    )
  )
    return undefined;
  // A number in letters, as a hash is.
  if (/(?:^| )(?=[0-9a-f]*\d)[0-9a-f]{8,}(?: |$)/u.test(words)) return undefined;
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

const NO_TITLE =
  /^(?:context|file|goal|important|input|note|objective|output|part|question|scope|step|subtask|task)\b/iu;

/** A task without its place in a list: `1. `, `(2) `, `Step 3: `, `- `. */
function unlisted(task: string): string {
  return task.replace(
    /^\s*(?:[-*•]\s+)?(?:(?:(?:step|task|part|item)\s+)?\(?\p{N}{1,4}[.):]\s+)?/iu,
    "",
  );
}

/** What a task calls its helper itself: `Corroborator: Independently inspect the workspace`. With a number it is the head of a list. */
function titleIn(task: string): string | undefined {
  const title = /^(\p{Lu}[\p{L}\p{M}-]*(?: [\p{L}\p{M}-]+){0,2}):\s+\S/u.exec(unlisted(task))?.[1];
  return title === undefined ||
    title.length < 4 ||
    title.length > NAME_CHARS ||
    NO_TITLE.test(title)
    ? undefined
    : title;
}

const PATHS = /(?:[\p{L}\p{N}_@.-]+\/)+[\p{L}\p{N}_@.-]+|[\p{L}\p{N}_-]+\.[a-z][a-z0-9]{0,7}\b/gu;

/** `HUD/UI`, `A/B`, `and/or`: two words with a stroke between them and no file. */
const WORD_PAIR = /^(?:\p{Lu}+(?:\/\p{Lu}+)+|and\/or)$/u;

/** The first path or file in a task. */
function pathIn(task: string): readonly string[] | undefined {
  let path: string | undefined;
  for (const [found] of task.matchAll(PATHS)) {
    if (WORD_PAIR.test(found)) continue;
    path = found.replace(/[.]+$/u, "");
    break;
  }
  const parts = path?.split("/").filter((part) => part !== "" && part !== "." && part !== "..");
  return parts === undefined || parts.length === 0 ? undefined : parts;
}

const USUAL_FOLDER =
  /^(?:apps?|crates|docs?|examples?|lib|packages|pkg|public|scripts|specs?|src|tests?|tools)$/iu;

/** `src/pages` is a folder, `walking/driving` two words: one stroke, no file ending and no usual name of a folder says nothing. */
function isSurely(path: readonly string[]): boolean {
  return path.length > 2 || path.at(-1)!.includes(".") || USUAL_FOLDER.test(path[0]!);
}

/** The folder a task is about, by the depth: `src`, `src/pages` for "Move src/pages/login.tsx". */
export function foldersIn(task: string): readonly (string | undefined)[] {
  const path = pathIn(task) ?? [];
  const folders = path.at(-1)?.includes(".") === true ? path.slice(0, -1) : path;
  return folders.map((_, index) => allowed(folders.slice(0, index + 1).join("/")));
}

/**
 * Words of `task` that `other` does not have; `notebook 3` where only the 3 differs, because a number alone names nothing.
 * Those that stand beside each other come first: two from different places read like one thing that nobody asked for.
 */
function wordsThatDiffer(task: string, other: string | undefined): readonly (string | undefined)[] {
  const words = (text: string): string[] => unlisted(text).match(/[\p{L}\p{N}\p{M}_-]+/gu) ?? [];
  const theirs = new Set(words(other ?? "").map((word) => word.toLowerCase()));
  const own = words(task);
  const differs = own.map((word) => !theirs.has(word.toLowerCase()));
  const found = own.filter((_, index) => differs[index]);
  // The number of a list says nothing about the thing behind it.
  while (found.length > 1 && /^\p{N}+$/u.test(found[0]!)) found.shift();
  const first = differs.indexOf(true);
  if (first > 0 && !found.some((word) => !/^\p{N}+$/u.test(word)))
    return [own.slice(first - 1, differs.lastIndexOf(true) + 1).join(" ")];
  const end = differs.indexOf(false, first);
  const together = own.slice(first, end === -1 ? undefined : end);
  while (
    together.length > 0 &&
    /^(?:\p{N}+|an?|and|for|in|of|on|the|to|with)$/iu.test(together[0]!)
  )
    together.shift();
  // "how" alone names nothing either.
  const isOneSmallWord = /^[a-z]{1,3}$/iu.test(together.join(" "));
  return [isOneSmallWord ? undefined : together.join(" "), found.join(" ")];
}

/** Words that only join what stands beside them: a name does not end with one. */
const JOINING =
  /(?: (?:a|an|and|as|at|by|for|from|in|into|of|on|or|that|the|to|using|via|with|without))+$/iu;

/** How a task begins, unless the one before it begins with the same word: `Procedural audio` for "Procedural audio using Web Audio". */
function beginningOf(task: string, other: string | undefined): string | undefined {
  const first = (text: string): string | undefined =>
    /[\p{L}\p{N}\p{M}_-]+/u.exec(unlisted(text))?.[0].toLowerCase();
  if (other !== undefined && first(task) === first(other)) return undefined;
  const begins = allowed(unlisted(task).split(/[.;!?]\s|\n/u, 1)[0] ?? "");
  // "you with" without its last word is a name that nobody may have.
  return begins === undefined ? undefined : allowed(begins.replace(JOINING, ""));
}

function allowed(name: string): string | undefined {
  const plain = name
    .replace(/[^\p{L}\p{N}\p{M} \-_./]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (plain === "") return undefined;
  const short =
    plain.length <= NAME_CHARS
      ? plain
      : (
          plain.slice(0, NAME_CHARS + 1).match(/^(.{8,})\s/u)?.[1] ?? plain.slice(0, NAME_CHARS)
        ).trim();
  const same = folded(short);
  return RESERVED.has(same) || regExpTest(OMEGAS_NAME, same) || regExpTest(OMEGAS_SIGN, short)
    ? undefined
    : short;
}

export interface NameWanted {
  readonly role?: string;
  /** The id of its part; one that the model chose names the part better than any word of the task. */
  readonly part?: string;
  readonly task: string;
  /** The names under the same leader that are given already, each as {@link nameKey}, and the task of the helper before. */
  readonly taken: ReadonlySet<string>;
  readonly taskBefore?: string;
  /** The name of its leader: two of one name, one above the other, read as one. */
  readonly leader?: string;
}

export function helperName(
  { role, part, task, taken, taskBefore, leader }: NameWanted,
  useRole = true,
): string {
  const path = pathIn(task);
  // Where the task before begins with the same word it is the head of a list: `laptop: HP Spectre`.
  const title =
    taskBefore !== undefined && titleIn(taskBefore) === titleIn(task) ? undefined : titleIn(task);
  const paths = [path?.at(-1), path?.slice(-2).join("/"), path?.slice(-3).join("/")];
  const words = [beginningOf(task, taskBefore), ...wordsThatDiffer(task, taskBefore)];
  const wanted = [
    partName(part),
    useRole ? roleName(role) : undefined,
    title,
    ...(path !== undefined && isSurely(path) ? [...paths, ...words] : [...words, ...paths]),
  ];
  const above = leader === undefined ? undefined : nameKey(leader);
  for (const one of wanted) {
    const name = one === undefined ? undefined : allowed(one);
    if (name !== undefined && nameKey(name) !== above && !taken.has(nameKey(name))) return name;
  }
  const base = allowed(roleName(role) ?? "Helper") ?? "Helper";
  let number = taken.size + 1;
  while (taken.has(nameKey(`${base} ${number}`))) number += 1;
  return `${base} ${number}`;
}
