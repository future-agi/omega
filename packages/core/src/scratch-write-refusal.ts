/**
 * scratch-write-refusal — a notice on a shell result when a step could not write to a shared temp directory.
 *
 * Why: under shell confinement a command may write only the workspace and the sandbox's own temp directory
 * (`$TMPDIR`). The habits agents bring (`cmd > /tmp/build.log; tail /tmp/build.log`, `mkdir /tmp/wip`, `mktemp`)
 * fail with "Permission denied". In a `;` chain the exit code is the last command's, so the line reports 0 and
 * the agent misses that its build never ran. Agents then retried blindly or made scratch folders inside the repo.
 *
 * The notice is behavioral: it appears only when the command's own stderr shows a write to `/tmp`, `/var/tmp` or
 * the macOS per-user temp tree being refused, whatever the exit code. Nothing is blocked or rewritten.
 *
 * A refused write to any other place gets one too when the line exited 0 all the same (`echo x > ~/notes.txt; ls`): nobody
 * else says that a part of it did not happen.
 */
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { regExpTest, splitLiteral } from "./own-fields.js";
import type { LocalSandbox } from "./sandbox.js";
import type { JsonObject } from "./types.js";

export interface ScratchWriteRefusalNotice extends JsonObject {
  readonly status: "scratch-write-refused" | "write-refused";
  /** The stderr line that showed the refusal (at most 300 characters). */
  readonly line: string;
  readonly message: string;
}

/** What a folder of the sandbox's own means for a file in it (sandbox-temp-directory.ts). */
const TEMP_FILES_GO = '"$TMPDIR" is deleted when this session ends.';

const REFUSED = /permission denied|operation not permitted|read-only file system/iu;
/** An absolute path in `/tmp`, `/var/tmp` or `/var/folders` (macOS per-user temp), with or without `/private`. */
const SHARED_TEMP_PATH =
  /(?:^|[\s'"`‘“(:=])(?:\/private)?\/(?:tmp|var\/tmp|var\/folders)(?=[/\s'"`’”):]|$)/u;

/** A refused read, not a write: a program that only reads, `cd`, or an error that says what it could not read. */
const REFUSED_READ =
  /^\s*(?:\S*\/)?(?:find|[ef]?grep|rg|cat|head|tail|less|wc|stat|file|diff|ls|du|tree):|: cd: |for reading|cannot (?:access|stat|read)/u;

/** A program that says itself that it could not write. */
const REFUSED_WRITE =
  /^\s*(?:\S*\/)?(tee|touch|mkdir|mktemp|cp|mv|ln|install|truncate|dd|rm|rmdir|sed): (?!can't read |cannot open .* for reading)/u;
/** The file is there, and only its owner, its rights or its time are not as wished. */
const ONLY_ITS_MARKS =
  /\bowner(?:ship)?\b|preserv|\btimes?\b|\bpermissions? of\b|change permissions/iu;
/** A line that has an answer for a step that fails: it asks whether it can write there, or goes another way then. */
const HAS_AN_ANSWER = /\|\||(?:^|[\s;&|(])(?:if|while|until|!)\s/u;
/** What a shell says about the file behind a `>`, and about one that it reads or starts: `bash: line 1: /a/b: Permission denied`. */
const SHELL_REFUSED =
  /^\s*(?:\S*\/)?(?:ba|da|z|k)?sh: (?:line )?(?:\d+: )?(cannot create )?(.+): (?:permission denied|operation not permitted|read-only file system)\s*$/iu;
/** The word behind each `>` of a line. */
const WRITTEN_TO = />[|&>]?\s*(?:"([^"]*)"|'([^']*)'|([^\s;&|<>()"']+))/gu;

/** Whether the line starts `program` itself: at its beginning, behind a sign of the shell, or behind a word that starts another one. */
function starts(command: string, program: string): boolean {
  const before = String.raw`(?:^|[;&|({\n]|(?:^|\s)(?:then|do|else|sudo|time|nice|nohup|command|env|xargs)\s)`;
  return new RegExp(
    `${before}\\s*(?:\\w+=\\S*\\s+)*(?:[^\\s;&|'"]*/)?${program}(?=$|[\\s;&|)])`,
    "u",
  ).test(command);
}

/** Whether `text`, a line of the command's stderr, says that `command` could not write a file. */
function saysRefusedWrite(text: string, command: string): boolean {
  if (!regExpTest(REFUSED, text) || regExpTest(REFUSED_READ, text)) return false;
  const [, program] = REFUSED_WRITE.exec(text) ?? [];
  // A test or a log can print such a line from somewhere else: only a program that the line itself starts counts.
  if (program !== undefined) return starts(command, program) && !regExpTest(ONLY_ITS_MARKS, text);
  const [, creates, place] = SHELL_REFUSED.exec(text) ?? [];
  if (place === undefined) return false;
  if (creates !== undefined) return true;
  const home = (word: string): string =>
    word.replace(/^(?:~(?=\/)|\$HOME\b|\$\{HOME\})/u, () => homedir());
  return [...command.matchAll(WRITTEN_TO)].some(([, a, b, c]) => home(a ?? b ?? c ?? "") === place);
}

/**
 * The notice for one finished command, when its stderr shows a refused write to a shared temp directory, or to any place while
 * the line exited 0.
 */
export function detectScratchWriteRefusal(
  result: {
    readonly exitCode: number;
    readonly stderr?: string;
  },
  command = "",
): ScratchWriteRefusalNotice | undefined {
  const lines = splitLiteral(result.stderr ?? "", "\n");
  const line = lines.find(
    (text) =>
      regExpTest(REFUSED, text) &&
      regExpTest(SHARED_TEMP_PATH, text) &&
      !regExpTest(REFUSED_READ, text),
  );
  if (line === undefined) {
    const isHidden = result.exitCode === 0 && !regExpTest(HAS_AN_ANSWER, command);
    const other = isHidden ? lines.find((text) => saysRefusedWrite(text, command)) : undefined;
    if (other === undefined) return undefined;
    const said = other.trim().slice(0, 300);
    return {
      status: "write-refused",
      line: said,
      message: `The command line exited 0 only because its last step succeeded: an earlier step was refused, so that part did not happen (${said}). Do not say that it was done.`,
    };
  }
  const exited =
    result.exitCode === 0
      ? "The command line exited 0 only because its last step succeeded: an earlier step failed, so its output was not saved and anything after it that read that file read nothing."
      : "A step of this command failed because it could not write there.";
  return {
    status: "scratch-write-refused",
    line: line.trim().slice(0, 300),
    message:
      `${exited} This shell cannot write /tmp, /var/tmp or the shared temp directory. Put scratch files and logs ` +
      'under "$TMPDIR", this shell\'s own temp directory (for example `cmd > "$TMPDIR/build.log" 2>&1` or ' +
      '`mktemp -d -p "$TMPDIR"`), then re-run the failed step. Do not make scratch folders inside the repository. ' +
      `${TEMP_FILES_GO} So a file that the person asked for, or the only copy of their work (a patch, a backup), does not go there: write it into their project.`,
  };
}

export interface TemporaryFilesNotice extends JsonObject {
  readonly status: "temporary-files";
  readonly message: string;
}

/** The variables that name the folder, in a POSIX shell, in PowerShell and in cmd, and its own name. */
const NAMES_TEMP = /\$\{?(?:TMPDIR|TEMP|TMP)\b|\$env:TE?MP\b|%TE?MP%|omega-tmp-/iu;
const TOLD_AT_MOST = 5;
/** Files that a result has named already, for each sandbox. */
const told = new WeakMap<object, Set<string>>();

/**
 * The notice for a command that left a new file in the sandbox's own temp directory: it is gone when the session ends. An
 * agent had saved a person's uncommitted work there and then thrown the original away. Each file is named once. Only a line
 * that names the directory is looked at, so an ordinary command costs nothing.
 */
export function noteTemporaryFiles(
  sandbox: object,
  { command, startedAtMs }: { readonly command: string; readonly startedAtMs: number },
): TemporaryFilesNotice | undefined {
  if (!regExpTest(NAMES_TEMP, command)) return undefined;
  const { describeTempDirectory } = sandbox as Partial<LocalSandbox>;
  const folder =
    typeof describeTempDirectory === "function"
      ? describeTempDirectory.call(sandbox).path
      : undefined;
  if (folder === undefined) return undefined;
  const known = told.get(sandbox) ?? new Set<string>();
  told.set(sandbox, known);
  const fresh = newFilesIn(folder, startedAtMs).filter((name) => !known.has(name));
  if (fresh.length === 0) return undefined;
  for (const name of fresh) known.add(name);
  const more = fresh.length - TOLD_AT_MOST;
  return {
    status: "temporary-files",
    message: `New in "$TMPDIR": ${fresh.slice(0, TOLD_AT_MOST).join(", ")}${more > 0 ? ` and ${more} more` : ""}. ${TEMP_FILES_GO} What the person is to keep belongs into their project (\`git clean\` spares it there with \`-e NAME\`).`,
  };
}

function newFilesIn(folder: string, sinceMs: number): readonly string[] {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() && statSync(path.join(folder, entry.name)).mtimeMs >= sinceMs - 1_000,
      )
      .map(({ name }) => name);
  } catch {
    return [];
  }
}
