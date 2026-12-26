/**
 * One command line at the approval gate: does an earlier answer of the person cover it, and if not, what can the card
 * offer? The gate's own stops come first; {@link CommandQuestion} says what is left of them.
 */
import path from "node:path";
import { regExpTest } from "../own-fields.js";
import { REACHES_OUTSIDE } from "./approval-runs-lines.js";
import { onlyTests, type CommandFamily } from "./command-families.js";
import { whomItEnds } from "./far-acts.js";
import { GIT_COMMANDS, yesToGit } from "./git-work-card.js";
import { HELD } from "./held-kinds.js";
import { familyRule, keptFor, UNTIL_CLOSED } from "./kept-families.js";
import {
  folderForEdits,
  openFolder,
  objectionToPath,
  realPlace,
  type LineChange,
  type OpenFolder,
} from "./looking-commands.js";
import { readPlainCommandLine } from "./plain-command-line.js";
import type { SessionToolApprovals, Standing } from "./session-tool-approvals.js";
import type { CardYes } from "./types.js";
import {
  folderOfEdits,
  isForOnce,
  kindsOfLine,
  matchFamily,
  nameOfFolder,
  objectionToPlace,
  whyAlwaysAsked,
  whyAsked,
  worthKeepingAtOnce,
  type AllowedFamily,
  type LineKinds,
} from "./yes-kinds.js";

export interface CommandQuestion {
  /** The open folder. */
  readonly root: string;
  /** The line as the shell reads it; a program with arguments is written with quotes where they are needed. */
  readonly line: string;
  readonly cwd: string | undefined;
  /** The git commands of the line that write the repository; they stand in it by their name alone. */
  readonly writes?: readonly string[] | undefined;
  /** What does not run here with these git commands, such as the project's own checks. A yes covers it once it stood on the card. */
  readonly leaves?: readonly string[] | undefined;
  readonly callId: string;
  /** The key and the text of exactly this command. */
  readonly key: string;
  readonly answers: SessionToolApprovals;
  readonly standing: Standing;
  /** Something no earlier answer may pass: hidden text, input, a place outside, a delete, a line that was not read. */
  readonly stopped: boolean;
  /** Why the gate asks, as it names it on the card. */
  readonly factor: string | undefined;
  /** The line ends programs without knowing whose they are: what the card says first. No answer of before or for later covers it. */
  readonly ends?: string | undefined;
  /** Changes to files of the project run without a question now: the level is auto-edit. */
  readonly editsRun?: boolean;
  /** The scripts and tools whose yes was kept after an earlier chat. */
  readonly kept: () => readonly AllowedFamily[];
  /** What the gate has against a line by its text alone: undefined when it is harmless, else its factor or level. */
  readonly rate: (line: string) => string | undefined;
}

export interface CommandAnswer {
  /** Why nobody is asked, as the call's record says it; undefined when the person has to be asked. */
  readonly covered?: string;
  /** A part of the line only looks, and that holds only with Omega's changes in it: without them the person is asked. */
  readonly needsChanges?: true;
  /** What Omega changes in the line when it runs on that answer. */
  readonly changes: readonly LineChange[];
  readonly card: CardYes;
  /** What the choice for the chat keeps; undefined when the card does not offer it. */
  readonly keep?: () => void;
  /** The rules the choice after a restart saves; undefined when the card does not offer it. */
  readonly keepRules?: readonly string[];
  /** The line goes ahead: the files its output makes are noted, so that the same line may write them again. */
  readonly starts?: () => void;
  /** It deletes, publishes or pushes over what is there: no answer for later, also in a trusted folder. */
  readonly forOnce: boolean;
  /** What a no on this card is about: the scripts it asks for, or this line. */
  readonly no: {
    readonly keys: readonly string[];
    readonly label: string;
    /** Exactly this line, by whichever tool it runs. */
    readonly line: { readonly key: string; readonly label: string };
  };
}
type Judged = Omit<CommandAnswer, "no" | "starts" | "forOnce"> & {
  readonly asksFor?: readonly AllowedFamily[];
};

/** A script file of the project (`node app/cli.js`): it has no text on the card, and its yes does not end when it changes. */
const NAMES_A_FILE = /^(?:\.\/|(?:node|tsx|ts-node|python3|ruby|php) (?!--test$))/u;
/** A script or a tool that runs the tests of a project. */
const RUNS_TESTS = /\b(?:tests?|vitest|jest|mocha|pytest|rspec|phpunit)\b/iu;
/** The rating of a line that makes a new file and is harmless otherwise. */
const WRITES = "writes_workspace_file";

/** `git add . && git status`, and no drive without a folder: `cd C:` goes to the top of the disk in one shell, and nowhere in another. */
function isNothingButGit(line: string, kinds: LineKinds | undefined): boolean {
  const commands = readPlainCommandLine(line);
  return (
    commands?.every(({ words }) => words[0].text === "git" || words[0].text === "cd") === true &&
    !regExpTest(/(?:^|[\s"'=])[a-z]:(?![\/])/iu, line) &&
    kinds?.steps.every(
      (step) =>
        step.kind === "looks" || (step.kind === "runs" && step.family.name === GIT_COMMANDS),
    ) === true
  );
}

/** Where lines are read, their kinds; on Windows only those of nothing but git, which the sandbox has read to the end. */
function readLine(question: CommandQuestion): {
  readonly folder?: OpenFolder;
  readonly kinds?: LineKinds | undefined;
} {
  const { facts } = question.answers;
  const isOnlyGit = process.platform === "win32" && question.writes !== undefined;
  const folder = isOnlyGit ? folderForEdits(question.root) : openFolder(question.root);
  if (folder === undefined) return {};
  const kinds = kindsOfLine(
    folder,
    question.line,
    question.cwd ?? ".",
    (file) => facts.isOutputOf(question.key, file),
    question.writes,
  );
  return isOnlyGit && !isNothingButGit(question.line, kinds) ? {} : { folder, kinds };
}

export function answerToCommand(question: CommandQuestion): CommandAnswer {
  const { facts } = question.answers;
  const { folder, kinds } = readLine(question);
  const outputs = (kinds?.steps ?? []).flatMap((step) =>
    step.kind === "makes" && step.output === true ? step.files : [],
  );
  const { asksFor = [], ...answer } = judge(question, folder, kinds);
  const names = asksFor.map(({ name }) => name);
  const line = question.line.length > 60 ? `${question.line.slice(0, 57)}...` : question.line;
  const no =
    names.length > 0
      ? {
          keys: asksFor.map(({ name, place }) => `runs ${name} in ${place}`),
          label: listed([...new Set(names)]),
        }
      : {
          keys: [question.key],
          label: line,
        };
  return {
    ...answer,
    no: {
      ...no,
      line: { key: `line ${question.line} in ${question.cwd ?? "."}`, label: line },
    },
    forOnce: question.ends !== undefined || isForOnce(question.line, question.factor, kinds),
    ...(outputs.length === 0
      ? {}
      : { starts: () => facts.noteOutputs(question.callId, question.key, outputs) }),
  };
}

const LEAVE_IT =
  /(?:^|[^\p{L}])(?:never|do(?:es)? ?n[o'’]?t|not|stop|skip|without|nicht|nie|niemals|kein\p{L}*|ohne|jamais|nunca)(?:\s+[\p{L}'’]+){0,3}\s+["'`„“]?$/iu;
const LEFT_BEHIND = /^["'`“”]?\s+(?:never|not|nicht|nie|niemals|jamais|nunca)(?!\p{L})/iu;

/** Whether the words that the person wrote on a card ask for the line itself. "Never run npm test again" names it and does not. */
export function asksForLine(words: string, line: string): boolean {
  const parts = words.split(line);
  return parts
    .slice(1)
    .some((behind, at) => !regExpTest(LEAVE_IT, parts[at]!) && !regExpTest(LEFT_BEHIND, behind));
}

/** Whether a line does nothing but run scripts and tools of the project, and look. Git is none of them. */
export function onlyRunsTheProject(
  root: string | undefined,
  line: string | undefined,
  cwd: string | undefined,
): boolean {
  const folder = root === undefined ? undefined : openFolder(root);
  const kinds =
    folder === undefined || line === undefined
      ? undefined
      : kindsOfLine(folder, line, cwd ?? ".", () => false);
  const steps = kinds?.steps ?? [];
  return (
    steps.some(({ kind }) => kind === "runs") &&
    steps.every(
      (step) =>
        step.kind === "looks" || (step.kind === "runs" && !regExpTest(/^git\b/u, step.family.name)),
    )
  );
}

function judge(
  question: CommandQuestion,
  folder: OpenFolder | undefined,
  kinds: LineKinds | undefined,
): Judged {
  const { answers, standing, line, key } = question;
  // A fence holds commands; a file that is made or changed is the same act without one.
  const forEdits: Standing = { ...standing, fenced: true };
  const place =
    folder === undefined || kinds === undefined ? undefined : nameOfFolder(folder, kinds.place);
  const always =
    question.ends ??
    (folder === undefined ? undefined : whyAlwaysAsked(folder, line, question.factor, kinds));
  const leaves = (question.leaves ?? []).join("; ");
  const because = always === undefined ? whyAsked(line, question.factor, kinds) : undefined;
  const card: CardYes = {
    ...(place === undefined ? {} : { place }),
    ...(always === undefined ? {} : { always }),
    ...(because === undefined
      ? {}
      : { because: leaves === "" ? because : `${because}, and ${leaves}` }),
  };
  if (question.stopped || always !== undefined) return { changes: [], card };

  // Exactly this line. A pattern is opened first: a file may have a name that reads as an option.
  const again = folder === undefined || patternsAreFiles(folder, line, question.cwd);
  if (again && answers.allowsCommand(key, standing))
    return { covered: `Session approval matched '${line}'`, changes: [], card };

  const rating = kinds === undefined ? undefined : question.rate(kinds.ratedLine);
  if (folder !== undefined && kinds !== undefined && place !== undefined) {
    const known = [
      ...answers.families(standing),
      ...(HELD.scripts && kinds.steps.some(({ kind }) => kind === "runs") && standing.fenced
        ? question.kept()
        : []),
    ].filter(holds);
    const open: AllowedFamily[] = [];
    const files: string[] = [];
    let other = false;
    /** What the scripts of the line run, and what one of them ran when it was allowed. */
    const texts: {
      readonly name: string;
      readonly text?: string;
      readonly file?: string;
      readonly before?: string;
    }[] = [];
    for (const step of kinds.steps) {
      if (
        step.kind === "other" ||
        (step.kind === "runs" && !holds(step.family)) ||
        (step.kind === "makes" && !HELD.edits)
      )
        other = true;
      if (step.kind === "makes" && !answers.allowsEditsOf(step.files, forEdits))
        files.push(...step.files);
      if (step.kind !== "runs") continue;
      const isGit = step.family.name === GIT_COMMANDS;
      // A yes to git covers what stood on its card: the first line that leaves something else out asks once more.
      const family = isGit && leaves !== "" ? { ...step.family, print: leaves } : step.family;
      const given =
        isGit && leaves === "" ? known.map((yes) => ({ ...yes, print: family.print })) : known;
      const match = matchFamily(given, family);
      if (match.covered) continue;
      if (open.some(({ name, ranIn }) => name === family.name && ranIn === family.place)) continue;
      open.push({
        name: family.name,
        place: family.yesFor,
        ranIn: family.place,
        print: family.print,
        ...(family.runs === undefined ? {} : { runs: family.runs.text }),
      });
      texts.push({
        name: family.name,
        ...(family.runs === undefined
          ? {}
          : { text: family.runs.text, file: path.basename(family.runs.file) }),
        ...(match.changedFrom === undefined || isGit ? {} : { before: match.changedFrom }),
      });
    }
    const makes = kinds.steps.some(({ kind }) => kind === "makes");
    const does = kinds.steps.some(({ kind }) => kind === "runs") || makes;
    if (HELD.looking && !other && !does && rating === undefined)
      return { covered: "This line only looks", needsChanges: true, changes: kinds.changes, card };
    const harmless = !other && does && (rating === undefined || (rating === WRITES && makes));
    if (harmless && open.length === 0 && files.length === 0)
      return {
        covered: `Session approval matched ${coveredBy(kinds)}`,
        ...(kinds.steps.some((step) => step.kind === "looks" && step.changed)
          ? { needsChanges: true }
          : {}),
        changes: kinds.changes,
        card,
      };
    const shown: CardYes = { ...card, ...whatRuns(texts) };
    // With an answer for the chat on the card these are sentences of their own, which both chats print beside it.
    const leftOut: Pick<CardYes, "because" | "beware"> =
      leaves === "" || !open.some(({ name }) => name === GIT_COMMANDS)
        ? {}
        : {
            ...(because === undefined ? {} : { because }),
            beware: question.leaves!.map(asSentence),
          };
    // A line that also moves or copies replaces the file the next time, and that always asks: no yes to its script would hold.
    const movesToo = kinds.steps.some((step) => step.kind === "makes" && step.output !== true);
    if (
      harmless &&
      !movesToo &&
      files.length === 0 &&
      open.length <= 3 &&
      open.every((one) => one.place === open[0]!.place)
    ) {
      const names = [...new Set(open.map(({ name }) => `"${name}"`))];
      const yesFor = nameOfFolder(folder, open[0]!.place);
      const isGits = open.every(({ name }) => name === GIT_COMMANDS);
      // What Omega may change without a question, and what would run it then.
      const own = names.filter((name) => name !== `"${GIT_COMMANDS}"`);
      const editsToo =
        own.length > 0 &&
        (question.editsRun === true || answers.allowsEditsOf([open[0]!.place], forEdits));
      const canChange = own.every((name) => regExpTest(RUNS_TESTS, name))
        ? "the tests and run them"
        : own.length === 1
          ? `what ${own[0]} uses and run it`
          : `what ${listed(own)} use and run them`;
      const testsOnly =
        !makes &&
        kinds.steps.every(
          (step) => step.kind !== "runs" || onlyTestsTheProject(folder, step.family, question.rate),
        );
      return {
        changes: [],
        card: {
          ...shown,
          place: yesFor,
          again: `don't ask again for ${listed(names)} ${open.every((one) => keptFor(one, standing) !== undefined) ? "in this chat" : UNTIL_CLOSED}`,
          brief: listed(names),
          ...(testsOnly ? { chatFirst: true } : {}),
          note: `Also covered: ${listed(open.map(({ name }) => name))} with plain options and with other files of ${yesFor}${open.some(({ name }) => regExpTest(NAMES_A_FILE, name)) ? ", also after the file has changed" : ""}. Other commands and other folders still ask.`,
          ...(isGits ? yesToGit(yesFor) : {}),
          ...leftOut,
          beware: [
            ...(leftOut.beware ?? []),
            ...(standing.fenced || isGits ? [] : [REACHES_OUTSIDE]),
            ...(editsToo
              ? [
                  `Omega may already change files here. With the yes for this chat it can also change ${canChange} without asking.`,
                ]
              : []),
          ],
        },
        keep: answers.familiesOnCard(open, standing),
        // The yes for edits ends with the chat, so a line that makes a file would ask again after it.
        ...(isGits || makes ? {} : keepable(open, standing)),
        asksFor: open,
      };
    }
    if (harmless && open.length === 0) {
      const folders = [...new Set(files.map((file) => folderOfEdits(folder, file)))];
      const keeps = folders.map((one) => answers.editsOnCard(one, forEdits));
      return {
        changes: [],
        card: { ...shown, ...editsAnswer(folders.map((one) => nameOfFolder(folder, one))) },
        keep: () => keeps.forEach((keep) => keep()),
      };
    }
    // The same line can start another script tomorrow, so a line with a script is kept only as a script. Git commands have
    // an answer of their own, or none.
    const isHeld = kinds.steps.every((step) =>
      step.kind === "runs"
        ? holds(step.family)
        : !(step.kind === "other" && step.program === "git"),
    );
    if (HELD.sameLine && isHeld && again && (answers.seen(key) || worthKeepingAtOnce(line)))
      return {
        changes: [],
        card: { ...shown, ...SAME_COMMAND, ...leftOut },
        keep: answers.commandOnCard(key, line, standing),
      };
    return { changes: [], card: shown };
  }
  return { changes: [], card };
}

/** Also by a number: nobody can say here which program has it. */
const ENDS_PROGRAMS = /(?:^|[\s;&|(])(?:kill|pkill|killall|taskkill|shutdown|reboot)(?=\s|$)/iu;

/**
 * Whether a script or tool only tests, checks or builds the project: by its name, by the files it is told to take, and by what the
 * project itself says it runs. `"test": "rm -rf ../old"` has the name alone.
 */
function onlyTestsTheProject(
  folder: OpenFolder,
  { name, place, yesFor, names, starts = [] }: CommandFamily,
  rate: CommandQuestion["rate"],
): boolean {
  return (
    onlyTests(name) &&
    [place, ...names].every((one) => objectionToPlace(yesFor, one) === undefined) &&
    starts.every(
      ({ text, dir }) =>
        rate(text) === undefined &&
        whomItEnds(text) === undefined &&
        !regExpTest(ENDS_PROGRAMS, text) &&
        staysInside(folder, text, dir),
    )
  );
}

/** Whether every place that a text of the project names lies in the open folder. What only the shell can say counts as outside. */
function staysInside(folder: OpenFolder, text: string, dir: string): boolean {
  if (regExpTest(/[$`%]|:\/\//u, text)) return false;
  return text.split(/[\s'"`;|&()<>{},=:]+/u).every((word) => {
    if (word === "/dev/null" || !regExpTest(/[\\/~]|^\.\.$/u, word)) return true;
    // `-C../x` and `a/../x` count by what stands behind the first `..`.
    const up = word.search(/(?<!\.)\.\.(?:[\\/]|$)/u);
    const named = up < 0 ? word.split(/[*?[]/u)[0]! : word.slice(up);
    return (
      !named.startsWith("~") &&
      objectionToPath(folder, dir, { text: named, pattern: false }) === undefined
    );
  });
}

const asSentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

/** Whether a yes to this family counts for the chat: git commands have a switch of their own. */
const holds = ({ name }: { readonly name: string }): boolean =>
  name === GIT_COMMANDS ? HELD.git : HELD.scripts;

/** What the scripts of a line run, for the card. Several are named one after the other. */
function whatRuns(
  texts: readonly {
    readonly name: string;
    readonly text?: string;
    readonly file?: string;
    readonly before?: string;
  }[],
): Pick<CardYes, "runs" | "changedFrom"> {
  const known = texts.filter(
    (one): one is typeof one & { readonly text: string; readonly file: string } =>
      one.text !== undefined && one.file !== undefined,
  );
  const [first] = known;
  const changed = texts.some(({ before }) => before !== undefined);
  if (first === undefined) return changed ? { changedFrom: "" } : {};
  if (known.length === 1)
    return {
      runs: { text: first.text, file: first.file },
      ...(changed ? { changedFrom: first.before ?? "" } : {}),
    };
  const all = (of: (one: (typeof known)[number]) => string): string =>
    known.map((one) => `${one.name}: ${of(one)}`).join("   ");
  return {
    runs: { text: all(({ text }) => text), file: first.file },
    ...(changed
      ? {
          changedFrom: known.some(({ before = "" }) => before !== "")
            ? all(({ text, before = "" }) => (before === "" ? text : before))
            : "",
        }
      : {}),
  };
}

/** A yes is kept after a restart only where a fence holds the commands, and when it can be written as a rule. */
function keepable(
  families: readonly AllowedFamily[],
  { fenced }: Standing,
): Pick<CommandAnswer, "keepRules"> {
  const rules = families.flatMap((family) => familyRule(family) ?? []);
  return fenced && rules.length === families.length ? { keepRules: rules } : {};
}

export const SAME_COMMAND: Pick<CardYes, "again" | "brief" | "note"> = {
  again: `don't ask again for exactly this command ${UNTIL_CLOSED}`,
  brief: "exactly this command",
  note: "Any other command still asks.",
};

/** `a`, `a and b`, `a, b and c`. */
export function listed(names: readonly string[]): string {
  return names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** The choice for the chat on the card of an edit, a new file or a rename. */
export function editsAnswer(folders: readonly string[]): Pick<CardYes, "again" | "brief" | "note"> {
  return {
    again: `all edits, new files and renames in ${listed(folders)}, in this chat`,
    brief: `all edits in ${listed(folders)}`,
    note: "Omega can also give a file new content; /undo takes that back. Deleting a file, a command that writes over one, and settings files still ask.",
  };
}

function coveredBy(kinds: LineKinds): string {
  const names = [
    ...new Set(
      kinds.steps.flatMap((step) => (step.kind === "runs" ? [`"${step.family.name}"`] : [])),
    ),
  ];
  if (names.length === 0) return "edits and new files";
  return listed(names);
}

/** No name that a pattern of the line stands for reads as an option or leads outside. Undefined reading: not known. */
function patternsAreFiles(folder: OpenFolder, line: string, cwd: string | undefined): boolean {
  const commands = readPlainCommandLine(line);
  const start = realPlace(path.resolve(folder.root, cwd ?? "."));
  if (commands === undefined || start === undefined) return false;
  const patterns = commands.flatMap(({ words }) => words.filter(({ pattern }) => pattern));
  if (patterns.length === 0) return true;
  if (commands.some(({ words }) => words[0].text === "cd")) return false;
  return patterns.every((word) => objectionToPath(folder, start, word) === undefined);
}
