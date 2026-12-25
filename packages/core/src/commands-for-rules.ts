/**
 * The commands of a command line, for rules that deny or ask about a command by its text: every one of them counts, wherever it
 * stands in the line. They are the texts that the `deny` and `requireApprovalFor` rules of `commandApproval` are compared with.
 */
import { withPlainProgramNames } from "./program-names.js";
import { childEnvironment } from "./sandbox-request.js";
import { guardShellCommandReading, type ShellLineReadingPolicy } from "./shell-line-guard.js";
import { UNFOLLOWED_PROGRAMS, UNREAD_PROGRAMS } from "./shell-line-programs.js";
import {
  formatOmegaShellArgv,
  readFilledScripts,
  readShellLineAtAnyDepth,
  readShellSegments,
  ShellReadBudget,
  ShellReadingTooLarge,
  withinShellReadBudget,
} from "./worker-command-segments.js";

/** What {@link commandsWrittenIn} and {@link commandsStartedBy} find. */
export interface CommandsForRules {
  /** Each command as text, also with the plain name of its program (`git` for `git.exe`). `npm ci && npm publish` holds two. */
  readonly commands: readonly string[];
  /** A part of the line was not read, so a command may be missing: it is too long, nested too deeply, or has an end that is not certain. */
  readonly unread: boolean;
}

/** A command as it is about to be started. */
export interface CommandToRead {
  /** The program and its arguments. */
  readonly argv: readonly string[];
  /** The command line, where the program is only the shell that Omega runs it with (`bash -lc LINE`): that shell is no command of the line. */
  readonly line?: string;
  /** Where it starts. */
  readonly cwd: string;
  /** The variables it gets, as far as they are known. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
}

/** The commands that are written in `line`: behind `&&`, `||`, `;`, `|` and a line break, in `$( )`, in the script of a shell, and behind a wrapper such as `env`. */
export function commandsWrittenIn(line: string): CommandsForRules {
  const commands = new Set<string>();
  let unread = false;
  const read = (text: string, reader: () => readonly string[]): void => {
    try {
      for (const command of withinShellReadBudget(new ShellReadBudget(text.length), reader))
        addTo(commands, command);
    } catch (error) {
      if (!(error instanceof ShellReadingTooLarge || error instanceof RangeError)) throw error; // RangeError: nested too deep
      unread = true;
    }
  };
  for (const text of new Set([line, withPlainProgramNames(line)])) {
    read(text, () => {
      const { all, ruled } = readShellSegments(text);
      const { tooDeep, notCertain } = readShellLineAtAnyDepth(text);
      // The plain names can move an end: a small `eof` does not end the here-document of `<<EOF`.
      if (text === line && (tooDeep || notCertain === true)) unread = true;
      return [...all, ...ruled];
    });
    read(text, () => {
      const scripts = readFilledScripts(text);
      if (text === line && scripts.unread) unread = true;
      return scripts.commands;
    });
  }
  return { commands: [...commands], unread };
}

/**
 * The same, and the programs that the line starts by what it sets itself: `RUN=npm; $RUN publish`, a here-document for a shell, a
 * function. A variable that the line does not set counts with the value the command gets, where that is known, and as empty
 * (`$X npm publish`); so does what a `$( )` prints. Of `${X:-npm}` and `${X:+npm}` the word counts, too. In front of a `/` only a
 * variable that nothing gives a value is empty: `DIR=$(pwd); ls "$DIR/etc"` does not list `/etc`.
 */
export async function commandsStartedBy({
  argv,
  line,
  cwd,
  env,
  stdin,
}: CommandToRead): Promise<CommandsForRules> {
  const written = commandsWrittenIn(line ?? formatOmegaShellArgv(argv));
  const commands = new Set(written.commands);
  let { unread } = written;
  const tell = (words: readonly (string | undefined)[]): void => {
    if (words === UNFOLLOWED_PROGRAMS || words === UNREAD_PROGRAMS) unread = true;
    else if (words[0] !== "") addTo(commands, words.map((word) => word ?? "<unknown>").join(" ")); // `"$X" npm` starts nothing
  };
  const known = Object.assign(childEnvironment(), env); // without a prototype: no variable is called `constructor`
  for (const reading of readingsOf([...argv, stdin ?? ""].join("\n"), known)) {
    const { unfinished } = await guardShellCommandReading(
      argv,
      {
        root: cwd,
        cwd,
        denylist: [],
        deniedProgram: () => false,
        onProgram: tell,
        onScriptProgram: tell,
        ...(stdin === undefined ? {} : { stdin }),
        ...reading,
      },
      () => ({}),
    );
    if (unfinished !== undefined) unread = true;
  }
  return { commands: [...commands], unread };
}

/** How often a line is read, and with which variables: once more where one that is not known may be empty, or may stand for a word. */
function readingsOf(
  text: string,
  env: CommandToRead["env"],
): Pick<ShellLineReadingPolicy, "env" | "unknownAs" | "given">[] {
  if (!/[$`]/.test(text)) return [{ env }];
  const names = Array.from(text.matchAll(/\$\{?[!#]?(\w+)/g), ([, name]) => name!);
  const given = new Set(names.filter((name) => (env[name] ?? "") !== ""));
  return [
    { env },
    { env, unknownAs: "empty" },
    ...(given.size > 0 ? [{ env: childEnvironment(), unknownAs: "empty", given } as const] : []),
    ...(/\$\{[^}]*\+|\w=/.test(text) ? [{ env, unknownAs: "set" } as const] : []),
  ];
}

function addTo(commands: Set<string>, command: string): void {
  for (const text of [command, withPlainProgramNames(command)])
    if (text.trim() !== "") commands.add(text.trim());
}
