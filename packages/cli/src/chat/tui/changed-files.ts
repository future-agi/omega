/**
 * The files behind the `/diff` list: which ones changed, by how many lines, and the diff of each.
 *
 * New files have no size limit of their own, so git is not asked for their diffs. They are measured
 * first, and only as many as fit in {@link NEW_FILES_SHOWN_BYTES} together are read. The others are
 * listed with their size and read when they are opened.
 */
import { constants } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import path from "node:path";
import { computeReviewDiff, gitRunner, type GitRunner, type ReviewScope } from "../git-diff.js";
import type { ReviewDiffResult } from "../git-diff.js";
import { formatResourceBytes } from "../process-resource-usage.js";

export interface ChangedFile {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly isNew: boolean;
  readonly isBinary: boolean;
  readonly diff: string;
  /** The size of a new file whose content was not read yet; {@link ChangedFiles.open} reads it. */
  readonly unreadBytes?: number;
  /** Set when an opened file is larger than what is shown of it: its whole size. */
  readonly cutFromBytes?: number;
}

export interface ChangedFiles {
  readonly files: readonly ChangedFile[];
  /** The file the person asked for with `/diff <path>`. */
  readonly path?: string;
  /** Read a file that has {@link ChangedFile.unreadBytes}. Rejects when it cannot be read. */
  readonly open: (file: ChangedFile) => Promise<ChangedFile>;
}

/** New files are read for the list and the transcript card while they fit in this, all together. */
export const NEW_FILES_SHOWN_BYTES = 1024 * 1024;

/** The most that is shown of one opened file, as much as git may print for one diff. */
export const OPENED_FILE_BYTES = 64 * 1024 * 1024;

/** What the diff header of a new file adds, roughly: thousands of empty files are text too. */
const NEW_FILE_HEADER_BYTES = 256;

/** How many files are open at the same time. */
const READS_AT_ONCE = 32;

/** The list reads git's own words, whatever the person has set up: diff tool, colours, name prefixes, submodules. */
const PLAIN_DIFF_OPTIONS = [
  "--no-ext-diff",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--submodule=short",
];

const plainGit =
  (run: GitRunner): GitRunner =>
  (args, cwd) =>
    run(args[0] === "diff" ? ["diff", ...PLAIN_DIFF_OPTIONS, ...args.slice(1)] : args, cwd);

/** The diff of a scope for `/diff`, and the same as a list of files. `signal` ends the git that runs for it. */
export async function readChangedFiles(
  workspaceRoot: string,
  scope: ReviewScope,
  signal?: AbortSignal,
): Promise<ReviewDiffResult & { readonly changed: ChangedFiles }> {
  const run = gitRunner(signal);
  const unread: ChangedFile[] = [];
  let prefix = "";
  const result = await computeReviewDiff(
    workspaceRoot,
    scope,
    plainGit(run),
    undefined,
    async (names) => {
      // Tracked files are named from the top of the repository; name the new ones the same way.
      const shown = await run(["rev-parse", "--show-prefix"], workspaceRoot);
      prefix = shown.endsWith("\n") ? shown.slice(0, -1) : shown;
      const found = await readNewFiles(workspaceRoot, prefix, names);
      unread.push(...found.unread);
      return found.diffs;
    },
  );
  return {
    ...result,
    changed: {
      files: [...parseChangedFiles(result.diff ?? ""), ...unread],
      ...(scope.rest.length > 0 ? { path: scope.rest } : {}),
      open: (file) => openNewFile(workspaceRoot, prefix, file),
    },
  };
}

async function readNewFiles(
  workspaceRoot: string,
  prefix: string,
  names: readonly string[],
): Promise<{ readonly diffs: string[]; readonly unread: ChangedFile[] }> {
  const measured = await Promise.all(
    names.map(async (name) => {
      const info = await lstat(path.resolve(workspaceRoot, name)).catch(() => undefined);
      // Another repository in this folder is a directory to git. It has its own changes.
      return info?.isFile() === true || info?.isSymbolicLink() === true
        ? { name, size: info.size }
        : undefined;
    }),
  );
  const files = measured.filter((file) => file !== undefined);
  // The small ones first, so that one large data file does not hide the source files next to it.
  const read = new Set<string>();
  let left = NEW_FILES_SHOWN_BYTES;
  for (const file of [...files].sort((a, b) => a.size - b.size)) {
    left -= file.size + NEW_FILE_HEADER_BYTES;
    if (left < 0) break;
    read.add(file.name);
  }
  const diffs: string[] = [];
  const unread: ChangedFile[] = [];
  for (let start = 0; start < files.length; start += READS_AT_ONCE) {
    const batch = files.slice(start, start + READS_AT_ONCE);
    const texts = await Promise.all(
      batch.map(({ name, size }) =>
        read.has(name)
          ? newFileDiff(workspaceRoot, prefix, name, size).then(
              (file) => file.diff,
              () => undefined,
            )
          : undefined,
      ),
    );
    batch.forEach(({ name, size }, index) => {
      const diff = texts[index];
      if (diff !== undefined) diffs.push(diff);
      else {
        unread.push({
          path: `${prefix}${name}`,
          additions: 0,
          deletions: 0,
          isNew: true,
          isBinary: false,
          diff: "",
          unreadBytes: size,
        });
      }
    });
  }
  return { diffs, unread };
}

/** `6 new files (180 MB) are`: the files whose content is only in the list, or nothing when there are none. */
export function describeUnreadFiles(files: readonly ChangedFile[]): string | undefined {
  const unread = files.filter((file) => file.unreadBytes !== undefined);
  if (unread.length === 0) return undefined;
  const bytes = unread.reduce((sum, file) => sum + (file.unreadBytes ?? 0), 0);
  return `${unread.length} new ${unread.length === 1 ? "file" : "files"} (${formatResourceBytes(bytes)}) ${unread.length === 1 ? "is" : "are"}`;
}

async function openNewFile(
  workspaceRoot: string,
  prefix: string,
  file: ChangedFile,
): Promise<ChangedFile> {
  const name = file.path.slice(prefix.length);
  const { diff, size } = await newFileDiff(workspaceRoot, prefix, name, OPENED_FILE_BYTES);
  const [opened] = parseChangedFiles(diff);
  return {
    ...(opened ?? file),
    ...(size > OPENED_FILE_BYTES ? { cutFromBytes: size } : {}),
  };
}

/** The diff git prints for a new file, of its first `most` bytes. A link is shown as its target and never followed. */
async function newFileDiff(
  workspaceRoot: string,
  prefix: string,
  name: string,
  most: number,
): Promise<{ readonly diff: string; readonly size: number }> {
  const file = path.resolve(workspaceRoot, name);
  const info = await lstat(file);
  let data: Buffer;
  if (info.isSymbolicLink()) data = Buffer.from(await readlink(file), "utf8");
  else if (info.isFile()) data = await readStart(file, Math.min(most, info.size));
  else throw new Error("not a regular file");
  const mode = info.isSymbolicLink() ? "120000" : (info.mode & 0o111) === 0 ? "100644" : "100755";
  const oldName = quoteGitPath(`a/${prefix}${name}`);
  const newName = quoteGitPath(`b/${prefix}${name}`);
  const header = `diff --git ${oldName} ${newName}\nnew file mode ${mode}\n`;
  if (data.length === 0) return { diff: header, size: info.size };
  // git's own rule for what is not text.
  if (data.subarray(0, 8000).includes(0)) {
    return {
      diff: `${header}Binary files /dev/null and ${newName} differ\n`,
      size: info.size,
    };
  }
  if (info.size > data.length) data = data.subarray(0, data.lastIndexOf(10) + 1 || data.length);
  const { lines, text } = addedLines(data);
  // git ends a name that has a space with a tab.
  const end = newName.includes(" ") && !newName.startsWith('"') ? "\t" : "";
  return {
    diff: `${header}--- /dev/null\n+++ ${newName}${end}\n@@ -0,0 +1${lines === 1 ? "" : `,${lines}`} @@\n${text}`,
    size: info.size,
  };
}

/** The first `bytes` of a file, never more, also when it grows while it is read. */
async function readStart(file: string, bytes: number): Promise<Buffer> {
  // A file that was replaced by a link after it was measured is not followed either.
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const data = Buffer.allocUnsafe(bytes);
    let read = 0;
    while (read < bytes) {
      const { bytesRead } = await handle.read(data, read, bytes - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return data.subarray(0, read);
  } finally {
    await handle.close();
  }
}

const NEWLINE = 0x0a;
const PLUS = 0x2b;
const MINUS = 0x2d;

/** `data` with a `+` before each line. It works on bytes: millions of short strings freeze the terminal. */
function addedLines(data: Buffer): { readonly lines: number; readonly text: string } {
  const ended = data[data.length - 1] === NEWLINE;
  let lines = ended ? 0 : 1;
  for (let from = 0; from < data.length; from += 1) if (data[from] === NEWLINE) lines += 1;
  const marked = Buffer.allocUnsafe(data.length + lines);
  let to = 0;
  let lineStart = true;
  for (let from = 0; from < data.length; from += 1) {
    const byte = data[from]!;
    if (lineStart) marked[to++] = PLUS;
    marked[to++] = byte;
    lineStart = byte === NEWLINE;
  }
  return {
    lines,
    text: `${marked.toString("utf8")}${ended ? "" : "\n\\ No newline at end of file\n"}`,
  };
}

/**
 * The files of a unified diff that git printed. A name comes only from the lines above a file's first
 * hunk, and a count only from the lines in its hunks, so no content can pass for either.
 */
export function parseChangedFiles(diff: string): readonly ChangedFile[] {
  const files: ChangedFile[] = [];
  let start = diff.startsWith("diff --git ") ? 0 : diff.indexOf("\ndiff --git ") + 1;
  if (start === 0 && !diff.startsWith("diff --git ")) return files;
  while (start < diff.length) {
    // Each line of a hunk begins with a space, `+`, `-` or `\`, so this is always a new file.
    const next = diff.indexOf("\ndiff --git ", start);
    const end = next < 0 ? diff.length : next + 1;
    files.push(parseFile(diff, start, end));
    start = end;
  }
  return files;
}

function parseFile(diff: string, start: number, end: number): ChangedFile {
  let name: string | undefined;
  let isNew = false;
  let isBinary = false;
  let at = start;
  const lineEnd = (): number => {
    const newline = diff.indexOf("\n", at);
    return newline < 0 || newline > end ? end : newline;
  };
  for (; at < end && !diff.startsWith("@@", at); at = lineEnd() + 1) {
    const line = diff.slice(at, lineEnd());
    if (line.startsWith("diff --git ")) {
      // The two names differ only for a rename, which has its own lines: else each is one half.
      const names = line.slice("diff --git ".length);
      name = withoutSide(decodeGitPath(names.slice(0, (names.length - 1) / 2)));
    } else if (line.startsWith("new file mode ")) isNew = true;
    else if (line.startsWith("Binary files ")) isBinary = true;
    else if (line.startsWith("rename to ")) name = decodeGitPath(line.slice("rename to ".length));
    else if (line.startsWith("copy to ")) name = decodeGitPath(line.slice("copy to ".length));
  }
  let additions = 0;
  let deletions = 0;
  for (; at < end; at = lineEnd() + 1) {
    const mark = diff.charCodeAt(at);
    if (mark === PLUS) additions += 1;
    else if (mark === MINUS) deletions += 1;
  }
  const text = diff.slice(start, end);
  return {
    path: name ?? "",
    additions,
    deletions,
    isNew,
    isBinary,
    diff: text.endsWith("\n") ? text.slice(0, -1) : text,
  };
}

function withoutSide(name: string): string {
  return name.startsWith("a/") ? name.slice(2) : name;
}

const ESCAPES: readonly (readonly [letter: string, character: string])[] = [
  ["a", "\u0007"],
  ["b", "\b"],
  ["t", "\t"],
  ["n", "\n"],
  ["v", "\v"],
  ["f", "\f"],
  ["r", "\r"],
  ['"', '"'],
  ["\\", "\\"],
];
const CHARACTER_OF = new Map(ESCAPES);
const LETTER_OF = new Map(ESCAPES.map(([letter, character]) => [character, letter] as const));

/** A name as git writes it: as it is, or in quotes when it has a character that a header cannot hold. */
export function quoteGitPath(name: string): string {
  const bytes = Buffer.from(name, "utf8").toString("latin1");
  const quoted = bytes.replace(/[^ -~]|["\\]/gu, (character) => {
    const letter = LETTER_OF.get(character);
    return `\\${letter ?? character.charCodeAt(0).toString(8).padStart(3, "0")}`;
  });
  return quoted === bytes ? name : `"${quoted}"`;
}

/** The name behind {@link quoteGitPath}. */
export function decodeGitPath(written: string): string {
  if (!written.startsWith('"')) return written;
  const bytes = Buffer.from(written.slice(1, -1), "utf8").toString("latin1");
  const plain = bytes.replace(/\\([0-7]{3}|.)/gu, (_, code: string) =>
    code.length === 3
      ? String.fromCharCode(Number.parseInt(code, 8))
      : (CHARACTER_OF.get(code) ?? code),
  );
  return Buffer.from(plain, "latin1").toString("utf8");
}

/** The file `/diff <path>` means: its name from the top of the repository, or the end of one name only. */
export function findChangedFile(files: readonly ChangedFile[], asked: string): number {
  const name = asked.replaceAll("\\", "/").replace(/^\.\//u, "");
  const exact = files.findIndex((file) => file.path === asked || file.path === name);
  if (exact >= 0) return exact;
  const ends = files.flatMap((file, index) => (file.path.endsWith(`/${name}`) ? [index] : []));
  return ends.length === 1 ? ends[0]! : -1;
}
