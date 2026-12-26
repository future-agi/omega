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
 */
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { regExpTest, splitLiteral } from "./own-fields.js";
import type { LocalSandbox } from "./sandbox.js";
import type { JsonObject } from "./types.js";

export interface ScratchWriteRefusalNotice extends JsonObject {
  readonly status: "scratch-write-refused";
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

/** The notice for one finished command, when its stderr shows a refused write to a shared temp directory. */
export function detectScratchWriteRefusal(result: {
  readonly exitCode: number;
  readonly stderr?: string;
}): ScratchWriteRefusalNotice | undefined {
  const line = splitLiteral(result.stderr ?? "", "\n").find(
    (text) =>
      regExpTest(REFUSED, text) &&
      regExpTest(SHARED_TEMP_PATH, text) &&
      !regExpTest(REFUSED_READ, text),
  );
  if (line === undefined) return undefined;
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
  const folder = typeof describeTempDirectory === "function" ? describeTempDirectory.call(sandbox).path : undefined;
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
      .filter((entry) => entry.isFile() && statSync(path.join(folder, entry.name)).mtimeMs >= sinceMs - 1_000)
      .map(({ name }) => name);
  } catch {
    return [];
  }
}
