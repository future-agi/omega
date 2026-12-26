import { LIES_OUTSIDE, ONE_FOLDER_ONLY } from "./own-folder-refusal.js";
import { regExpExec, regExpTest } from "../own-fields.js";
import { readPlainCommandLine } from "./plain-command-line.js";
import { printableLine } from "./terminal-text-sanitizer.js";

/**
 * What the model reads about a call that a rule of Omega keeps from running: the real reason, and what the person can do.
 * The sandbox's own text is for records and for the screens, which read it by its words, and stays there as it is. A text
 * that is not known here goes to the model unchanged; so do the refusals of a person's keys and sign-ins.
 */
export interface RefusalWords {
  readonly reasonForModel: string;
  /** Omega itself offers another way for this call. It is said here for each kind of refusal, never read from the text. */
  readonly offersAnotherWay?: true;
  /** That way does just what was refused. Only then is the model told to take it; any other way it may take. */
  readonly isSameEffect?: true;
}

type Said = readonly [why: string, way?: "another way" | "the same" | undefined];

const TELL_TERMINAL =
  "Say so, and that the person can type the command in a terminal of their own.";
const NOT_ASKED = "The person was not asked.";

/** The words for `refusal`; `unchanged` is what the model reads when there are none. `line`: the command that was refused. */
export function refusalWords(refusal: string, unchanged = refusal, line = ""): RefusalWords {
  const outside = fileOutside(refusal);
  if (outside !== undefined) return said(outside);
  const known =
    gitLine(refusal, line) ??
    program(refusal, line) ??
    protectedPath(refusal) ??
    outsidePath(refusal);
  return known === undefined
    ? { reasonForModel: unchanged }
    : said([`Not run: ${known[0]} ${NOT_ASKED}`, known[1]]);
}

function said([reasonForModel, way]: Said): RefusalWords {
  return {
    reasonForModel,
    ...(way !== undefined ? { offersAnotherWay: true as const } : {}),
    ...(way === "the same" ? { isSameEffect: true as const } : {}),
  };
}

/** Gives an error that a file tool passes on the words for the model. Its message stays. */
export function withWordsForModel(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const { reasonForModel } = refusalWords(error.message);
  if (reasonForModel !== error.message)
    Object.defineProperty(error, "reasonForModel", { value: reasonForModel, configurable: true });
  return error;
}

/** A name from the project: in quotes, on one line, and not longer than a line. */
function named(name: string): string {
  const characters = [...printableLine(name)];
  return JSON.stringify(
    characters.length > 80 ? `${characters.slice(0, 80).join("")}…` : characters.join(""),
  );
}

/**
 * How the refusal of a git command ends (sandbox-git-work.ts), and whether that end offers another way. The end is a fixed
 * sentence of Omega's own; names from the project stand before it, in quotes.
 */
const GIT_ENDS: readonly (readonly [RegExp, Said[1]])[] = [
  [/ Name the files one by one, without a pattern or a folder among them\.$/u, "the same"],
  [
    /^Omega cannot promise that git clean leaves the protected files alone in this line\. What works after one yes is `git clean` [^`\n]+$/u,
    "the same",
  ],
  [
    // What works here is a commit or putting the changes aside, and which of them is the person's choice.
    / For everything else say so, and that the person can run this command in a terminal of their own\.$/u,
    "another way",
  ],
  [/ `git branch --all` lists the names\.$/u, "another way"],
  [/ Run it in a call of its own, so that the person is asked\.$/u, "the same"],
  [/ Try it once more\.$/u, "another way"],
  [
    / Say so, and that the person can (?:run this command|type it) in a terminal of their own(?:\.|: `[^`\n]+`)$/u,
    undefined,
  ],
];

function gitLine(refusal: string, line: string): Said | undefined {
  const text = regExpExec(/^Sandbox command is refused: ([^\n]+)$/u, refusal)?.[1]?.replace(
    / Run it in a terminal of your own\.$/u,
    " Say so, and that the person can run this command in a terminal of their own.",
  );
  if (text === undefined) return protectedGit(refusal, line);
  const end = GIT_ENDS.find(([form]) => form.test(text));
  return end === undefined ? undefined : [text.endsWith("`") ? `${text}.` : text, end[1]];
}

/** `git worktree` and the like, which write `.git` in a way of their own, and commands that change files in a line that is not read. */
function protectedGit(refusal: string, line: string): Said | undefined {
  const match = regExpExec(
    /^Sandbox command is denied by policy: git \((git [a-z-]+) (writes \.git, which this sandbox protects|changes files here, and this sandbox protects some of them)\)\. (To run it, write the git commands out in a call of their own: [^\n]+)$/u,
    refusal,
  );
  return match === null
    ? undefined
    : [
        match[2]!.startsWith("writes")
          ? `${match[1]!} writes .git, and Omega keeps commands away from it. ${match[3]!}`
          : `${match[1]!} changes files here, and Omega keeps commands away from some of them. ${match[3]!}`,
        // git clean runs when it is written out. Many others run in no form, and would only be refused again.
        match[1] === "git clean" && !isOneCommand(line) ? "the same" : "another way",
      ];
}

/** A command that is written out already. */
const isOneCommand = (line: string): boolean => readPlainCommandLine(line.trim())?.length === 1;

/** `rm a.txt`: one file by its name, which file_delete deletes as well. */
function deletesOneFile(line: string): boolean {
  const [program, ...rest] = readPlainCommandLine(line.trim())?.[0]?.words ?? [];
  const files = rest.filter(({ text, quoted }) => quoted || !text.startsWith("-"));
  const options = rest.filter((word) => !files.includes(word));
  return (
    isOneCommand(line) &&
    program?.text === "rm" &&
    files.length === 1 &&
    !files[0]!.pattern &&
    options.every(({ text }) => regExpTest(/^-[fiv]+$/u, text))
  );
}

const WHOLE_COMPUTER = (name: string): string =>
  `${name} would stop the whole computer, and Omega does not do that. ${TELL_TERMINAL}`;
const WHOLE_DISK = (name: string): string =>
  `${name} can overwrite a whole disk, and Omega does not run it. ${TELL_TERMINAL}`;
const PROGRAMS: Readonly<Record<string, (name: string) => string>> = {
  sudo: () =>
    `sudo would run this as the administrator of the computer, and Omega does not do that. ${TELL_TERMINAL}`,
  shutdown: WHOLE_COMPUTER,
  reboot: WHOLE_COMPUTER,
  mkfs: WHOLE_DISK,
  dd: WHOLE_DISK,
};

/** A program on the list of those that may not run: the chat's own list, or one that a company has added to. */
function program(refusal: string, line: string): Said | undefined {
  const match = regExpExec(
    /^Sandbox command is denied by policy: ([\w.+-]{1,40})(?: \((find -delete)\))?$/u,
    refusal,
  );
  if (match === null) return undefined;
  const name = match[1]!;
  if (name === "rm")
    return [
      `${match[2] ?? "rm"} deletes for good, and Omega does not run it here. Delete one file with file_delete: then the person is asked. For more, say that the person can type the command in a terminal of their own.`,
      deletesOneFile(line) ? "the same" : "another way",
    ];
  return [
    Object.hasOwn(PROGRAMS, name)
      ? PROGRAMS[name]!(name)
      : `${name} is on the list of programs that may not run here. Say so.`,
  ];
}

const LEAVE_IT =
  "so Omega does not open it. Do not look for another way to what is in it. Say so; the person can look at it or change it themselves.";

/** A protected name of the project. Other protected paths hold a person's keys and sign-ins: their text stays as it is. */
function protectedPath(refusal: string): Said | undefined {
  const match = regExpExec(
    /^Sandbox anti-leak policy forbids (?:command referencing|\w+ of) protected path: (\.env|secrets|(?:[^\n]*[\\/])?\.git)( \(a name inside a longer word of the command looks like this protected path\))?(?:\. (It may be read and not changed: [^\n]+))?$/u,
    refusal,
  );
  if (match === null) return undefined;
  const inWord =
    match[2] === undefined ? "" : " A name inside a longer word of the command looks like it.";
  if (match[1] === ".env")
    return [`this names .env, a protected path: it usually holds keys, ${LEAVE_IT}${inWord}`];
  if (match[1] === "secrets")
    return [
      `this names secrets, a protected path: a folder with this name usually holds secrets, ${LEAVE_IT}${inWord}`,
    ];
  const how =
    match[3] === undefined
      ? "Use git's own commands for what is in it, such as git log or git status."
      : `${match[3].replace(/\.$/u, "")}.`;
  return [
    `this names .git, a protected path: git keeps its own data there. ${how}${inWord}`,
    "another way",
  ];
}

/** A path outside the open folder, as a file tool that reads passes it on. */
function outsidePath(refusal: string): Said | undefined {
  const match = regExpExec(/^Sandbox path escapes root( through symlink)?: ([^]+)$/u, refusal);
  if (match === null) return undefined;
  const where =
    match[1] === undefined
      ? "lies outside the folder that is open here"
      : "is a link that leads out of the folder that is open here";
  return [
    `${named(match[2]!)} ${where}. Say so; the person can look at it themselves, or open Omega in its folder.`,
  ];
}

/** How a sentence about a file outside the open folder ends. It is written to the person, and the model is not the person. */
const TO_THE_PERSON: readonly (readonly [RegExp, string, Said[1]?])[] = [
  [
    / If you want it changed, change it yourself\.$/u,
    " Say so; the person can change it themselves.",
  ],
  [
    / To work on it, open Omega in its folder\.$/u,
    " Say so; the person can open Omega in its folder.",
  ],
  [
    / To allow changes in that folder for this chat, type (\/add-dir --write [^\n]+)\. Or open Omega there\.$/u,
    " Say so; the person can allow changes in that folder for this chat with $1, or open Omega there.",
  ],
  [
    /; any other file you move yourself, or open Omega in a folder that holds both\.$/u,
    ". For any other file say so; the person can move it themselves, or open Omega in a folder that holds both.",
    "another way",
  ],
  [/ (Omega can change it there under its real path\.)$/u, " $1", "the same"],
];

function fileOutside(refusal: string): Said | undefined {
  // The sandbox's own refusals carry names of the project, and such a name may hold this very sentence.
  if (!/^(?:"|A file whose name is )/u.test(refusal) && !refusal.startsWith(ONE_FOLDER_ONLY))
    return undefined;
  if (!refusal.startsWith(ONE_FOLDER_ONLY) && !refusal.includes(LIES_OUTSIDE)) return undefined;
  for (const [end, words, way] of TO_THE_PERSON)
    if (end.test(refusal)) return [refusal.replace(end, words), way];
  return [refusal];
}
