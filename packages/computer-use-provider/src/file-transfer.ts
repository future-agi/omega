import { createHash } from "node:crypto";

import { ComputerDesktopError, type ComputerFileTransferReason } from "./desktop-error.js";

/**
 * Moving one binary file into or out of a computer-use desktop, for host code, not as a model tool.
 *
 * Both shipped desktops run {@link COMPUTER_FILE_TRANSFER_SCRIPT} through their own exec. Paths are relative to one
 * folder, the file root; the script refuses a root or path that holds a symbolic link, and any entry that is not a regular file.
 */

/** The most bytes one transfer moves, the same cap as the browser upload. */
export const OMEGA_COMPUTER_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** The folder the Docker desktop transfers files in by default. */
export const DEFAULT_COMPUTER_FILE_ROOT = "/home/omega/Downloads";

export type { ComputerFileTransferReason };

const MESSAGES: Readonly<Record<ComputerFileTransferReason, string>> = {
  invalid_path: "the file path must be relative to the file root: 1 to 1024 characters, `/`-separated segments, none empty, `.` or `..`, and no control character",
  link: "the file root or the path holds a symbolic link, or the file has more than one hard link, which a transfer refuses",
  not_regular_file: "the path is not a regular file",
  not_found: "the file was not found",
  too_large: `the file is over the ${OMEGA_COMPUTER_MAX_FILE_BYTES}-byte transfer limit`,
  failed: "the file transfer failed",
  unconfirmed: "the upload reported no confirmation; the file may have been replaced, so read it back before sending it again"
};

/** A file transfer that was refused or failed; `reason` is fixed and the message holds no file bytes, path or desktop output. */
export class ComputerFileTransferError extends ComputerDesktopError {
  declare readonly reason: ComputerFileTransferReason;
  constructor(reason: ComputerFileTransferReason, message: string = MESSAGES[reason]) {
    super(reason, message);
    this.name = "ComputerFileTransferError";
  }
}

/** A path relative to the file root, or a thrown `invalid_path` error. */
export function checkTransferPath(path: string): string {
  const bad = typeof path !== "string" || path.length < 1 || path.length > 1024 || path.startsWith("/")
    // eslint-disable-next-line no-control-regex
    || /[\u0000-\u001f\u007f]/.test(path) || path.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
  if (bad) throw new ComputerFileTransferError("invalid_path");
  return path;
}

/** The file root option: absolute, canonical, not `/`; throws on anything else. */
export function checkFileRoot(root: string): string {
  // eslint-disable-next-line no-control-regex
  if (typeof root !== "string" || !root.startsWith("/") || root.includes("\0") || root.split("/").includes("..") || root === "/" || /[\u0000-\u001f\u007f]/.test(root) || root.endsWith("/") || root.includes("//") || root.split("/").includes(".")) {
    throw new Error(`fileRoot must be an absolute folder path with no '.' or '..' segment, empty segment or control character, and not '/'; got ${JSON.stringify(root)}`);
  }
  return root;
}

/** Throws unless `data` is within the transfer cap. */
export function checkUploadSize(data: Uint8Array): void {
  if (data.length > OMEGA_COMPUTER_MAX_FILE_BYTES) throw new ComputerFileTransferError("too_large");
}

const sha256Hex = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/**
 * The script's positional arguments: mode (`up` or `down`), root (empty means `$HOME/Downloads`, resolved in the
 * desktop), relative path, byte cap, and for `up` the byte count and sha-256 (hex) of the bytes the host sends.
 * Nothing is interpolated into the script text.
 */
export function transferArguments(mode: "up", root: string, path: string, data: Uint8Array): string[];
export function transferArguments(mode: "down", root: string, path: string): string[];
export function transferArguments(mode: "up" | "down", root: string, path: string, data?: Uint8Array): string[] {
  const base = [mode, root, path, String(OMEGA_COMPUTER_MAX_FILE_BYTES)];
  return mode === "up" && data !== undefined ? [...base, String(data.length), sha256Hex(data)] : base;
}

/** The arguments of {@link COMPUTER_WRITE_FILE_SCRIPT}: the absolute path, then the byte count and sha-256 (hex) of the bytes sent. */
export function writeFileArguments(path: string, data: Uint8Array): string[] {
  return [path, String(data.length), sha256Hex(data)];
}

/**
 * Maps the script's exit code to a thrown {@link ComputerFileTransferError}; copies nothing from the script's output. A `not_found` error
 * names `path`, the relative path the caller passed (already checked by {@link checkTransferPath}), and never a path on the host.
 */
export function failTransfer(exitCode: number | null, path?: string): never {
  switch (exitCode) {
    case 10: throw new ComputerFileTransferError("invalid_path");
    case 11: throw new ComputerFileTransferError("link");
    case 12: throw new ComputerFileTransferError("not_regular_file");
    case 13: throw path === undefined ? new ComputerFileTransferError("not_found") : new ComputerFileTransferError("not_found", `${path} was not found in the desktop workspace; upload it first with uploadFile`);
    case 14: throw new ComputerFileTransferError("too_large");
    case 15: throw new ComputerFileTransferError("failed", "the desktop has no HOME for the default file root; set the fileRoot option");
    case 16: throw new ComputerFileTransferError("failed", "the upload byte count or digest was not valid");
    default: throw new ComputerFileTransferError("failed");
  }
}

/** Throws the `unconfirmed` error of an upload whose output carried no valid tag: the rename may have happened, so no reason is taken from the exit code. */
export function failUnconfirmed(): never {
  throw new ComputerFileTransferError("unconfirmed");
}

/**
 * Throws for an upload whose stderr carried no valid success tag. Only a refusal the script itself announced, `#omega-refused <exit code>` as the last
 * line of stderr, before any rename and with the exit code the executor reported, is reported by the reason that code names; anything else
 * (no marker, a marker for another code, an executor fault) is `unconfirmed`, because the rename may have happened.
 */
export function failUpload(stderr: string, exitCode: number | null): never {
  const lines = (stderr.endsWith("\n") ? stderr.slice(0, -1) : stderr).split("\n");
  const marker = /^#omega-refused (\d{1,3})$/.exec(lines[lines.length - 1] ?? "");
  if (marker !== null && Number(marker[1]) === exitCode && lines.filter((line) => line.includes("#omega-refused")).length === 1) failTransfer(exitCode);
  failUnconfirmed();
}

/** The fixed message of a failed `writeFile`. */
export const WRITE_FAILED = "the file write failed";

/** Maps a failed {@link COMPUTER_WRITE_FILE_SCRIPT} run to the one fixed `failed` error both desktops throw from `writeFile`. */
export function failWrite(): never {
  throw new ComputerFileTransferError("failed", WRITE_FAILED);
}

/**
 * True only when the last line of a write or upload's stderr is the script's success tag, `#omega-written <bytes> <sha256>`,
 * printed after the rename, and the byte count and digest equal those of the bytes the host sent. The count has no leading
 * zero and the digest is 64 lower-case hex characters. A missing, malformed, repeated or mismatched tag is false, and
 * so is a tag that is not the last line. Only the script writes to stderr: the file's own bytes do not reach it, so they cannot carry a tag.
 */
export function checkWritten(stderr: string, data: Uint8Array): boolean {
  const lines = (stderr.endsWith("\n") ? stderr.slice(0, -1) : stderr).split("\n");
  const tag = /^#omega-written (0|[1-9]\d{0,11}) ([0-9a-f]{64})$/.exec(lines[lines.length - 1] ?? "");
  if (tag === null || lines.filter((line) => line.includes("#omega-written")).length !== 1) return false;
  return tag[1] === String(data.length) && tag[2] === sha256Hex(data);
}

/** The stderr an executor held when it failed after running a command, kept off the error's own fields so no message or log shows it. */
const FAULT_STDERR = new WeakMap<object, string>();
/** Records `stderr` as the command's stderr for an executor fault; returns the error. */
export function attachFaultStderr<T extends Error>(error: T, stderr: string): T {
  FAULT_STDERR.set(error, stderr);
  return error;
}
/** The stderr {@link attachFaultStderr} recorded for `error`, if any. A write checks it for its tag, since a fault after the rename leaves the file written. */
export function faultStderr(error: unknown): string | undefined {
  return typeof error === "object" && error !== null ? FAULT_STDERR.get(error) : undefined;
}

/**
 * Throws a `failed` transfer error unless a download's stdout holds exactly the byte count and the sha-256 the script
 * printed on its last stderr line, `#omega-count <bytes> <digest>`, after it copied the file. Earlier stderr text, such as
 * a warning, is ignored. A runner or provider that cut, padded, altered or dropped stdout cannot report success, and neither
 * can one that merges stderr into stdout: the tagged line then sits in the data and the lengths differ.
 */
export function checkDownloadIntegrity(stdout: Uint8Array, stderr: string): void {
  const tag = /(?:^|\n)#omega-count (\d{1,12}) ([0-9a-f]{64})\s*$/.exec(stderr);
  if (tag === null || Number(tag[1]) !== stdout.length || tag[2] !== sha256Hex(stdout)) throw new ComputerFileTransferError("failed");
}

/**
 * Run as `sh -c SCRIPT sh <mode> <root> <path> <cap> [<count> <sha256>]`; `up` needs the count and the sha-256 (hex) of the bytes the host sends.
 * Exit codes: 0 done, 10 invalid path, 11 link, 12 not a regular file, 13 not found, 14 too large, 15 no HOME, 16 invalid count or digest, 1 anything else
 * (including a missing tool). A failed upload that did not reach the rename ends its stderr with `\n#omega-refused <exit code>\n`; without it the host reports `unconfirmed`, as it does when the executor rejects an upload without the command's stderr. Upload reads at most cap+1 bytes of stdin into a temp file in the parent folder, exits 1 unless it holds exactly
 * count bytes with that digest, renames it over the name, and prints `\n#omega-written <count> <sha256>\n` on stderr, so the host can tell a write that
 * reached the rename from one that did not (a failure before it prints no tag). Download writes at most cap+1 bytes of the file to stdout, opened without following a link or
 * waiting on a pipe, then reads the file once more for its digest, exits 1 if its inode, size or times changed during the two reads, prints
 * `#omega-count <bytes> <sha256>` as the last line of stderr (the host requires stdout to match), then checks the path again and exits 11 when a link appeared.
 * Every count is read as arithmetic, so a `wc` that pads its output gives the same number. Needs GNU coreutils (`realpath`, `mv -T`, `stat -c`,
 * `dd iflag=nofollow`, `sha256sum`); a download of a file with a link count above 1 exits 11 (the caller then drops the bytes).
 */
export const COMPUTER_FILE_TRANSFER_SCRIPT = [
  'mode=$1; root=$2; rel=$3; cap=$4; c=${5:-}; h=${6:-}',
  'w=',
  'tmp=',
  'trap \'rc=$?; rm -f -- "$tmp"; if [ "$rc" -ne 0 ] && [ -z "$w" ] && [ "$mode" = up ]; then printf "\\n#omega-refused %s\\n" "$rc" >&2; fi\' EXIT',
  'trap \'exit 143\' TERM HUP INT PIPE',
  'if [ "$mode" = up ]; then',
  "  case $c in ''|*[!0-9]*) exit 16 ;; esac; [ ${#c} -le 12 ] || exit 16",
  "  case $h in ''|*[!0-9a-f]*) exit 16 ;; esac; [ ${#h} -eq 64 ] || exit 16",
  'fi',
  'for t in realpath mkdir mktemp head wc rm mv stat dd sha256sum; do command -v "$t" >/dev/null 2>&1 || exit 1; done',
  'if [ -z "$root" ]; then [ -n "${HOME:-}" ] || exit 15; root=$HOME/Downloads; fi',
  'case $root in /*) ;; *) exit 10 ;; esac',
  'realpath -m / >/dev/null 2>&1 || exit 1',
  '[ "$root" != / ] || exit 10',
  "case $rel in ''|/*|*//*|*/|.|..|./*|*/.|*/./*|../*|*/..|*/../*) exit 10 ;; esac",
  'full=$root/$rel',
  'r=$(realpath -m -- "$root") || exit 1',
  '[ "$r" = "$root" ] || exit 11',
  'r=$(realpath -m -- "$full") || exit 1',
  '[ "$r" = "$full" ] || exit 11',
  'if [ "$mode" = up ]; then',
  '  if [ -e "$full" ] && [ ! -f "$full" ]; then exit 12; fi',
  '  parent=${full%/*}',
  '  mkdir -p -- "$parent" || exit 1',
  '  r=$(realpath -e -- "$parent") || exit 1',
  '  [ "$r" = "$parent" ] || exit 11',
  '  r=$(realpath -m -- "$full") || exit 1',
  '  [ "$r" = "$full" ] || exit 11',
  '  tmp=$(mktemp -- "$parent/.omega-upload.XXXXXX") || exit 1',
  '  head -c $((cap + 1)) >"$tmp" || { rm -f -- "$tmp"; exit 1; }',
  '  n=$(wc -c <"$tmp") || { rm -f -- "$tmp"; exit 1; }',
  '  n=$((n))',
  '  [ "$n" -le "$cap" ] || { rm -f -- "$tmp"; exit 14; }',
  '  [ "$n" -eq "$c" ] || { rm -f -- "$tmp"; exit 1; }',
  '  d=$(sha256sum <"$tmp") || { rm -f -- "$tmp"; exit 1; }',
  '  [ "${d%% *}" = "$h" ] || { rm -f -- "$tmp"; exit 1; }',
  '  w=1',
  '  mv -T -- "$tmp" "$full" || { w=; exit 1; }',
  '  tmp=',
  '  printf \'\\n#omega-written %s %s\\n\' "$n" "${d%% *}" >&2',
  '  exit 0',
  'fi',
  '[ -e "$full" ] || exit 13',
  '[ -f "$full" ] || exit 12',
  'n=$(stat -c %s -- "$full") || exit 1',
  'n=$((n))',
  'l=$(stat -c %h -- "$full") || exit 1',
  '[ "$l" -le 1 ] || exit 11',
  '[ "$n" -le "$cap" ] || exit 14',
  "b=$(stat -c '%i %s %y %z' -- \"$full\") || exit 1",
  'dd if="$full" iflag=nofollow,nonblock,count_bytes bs=65536 count=$((cap + 1)) status=none || exit 1',
  'd=$(dd if="$full" iflag=nofollow,nonblock,count_bytes bs=65536 count=$((cap + 1)) status=none | sha256sum) || exit 1',
  "a=$(stat -c '%i %s %y %z' -- \"$full\") || exit 1",
  '[ "$a" = "$b" ] || exit 1',
  'printf \'\\n#omega-count %s %s\\n\' "$n" "${d%% *}" >&2',
  'r=$(realpath -m -- "$full") || exit 1',
  '[ "$r" = "$full" ] || exit 11'
].join("\n");

/**
 * Run as `sh -c SCRIPT sh <path> <count> <sha256>` with the content on stdin: writes at most count+1 bytes of stdin to a temp file in the
 * path's folder, and renames it over the path only when it holds exactly count bytes with that digest. After the rename it prints
 * `\n#omega-written <count> <sha256>\n` on stderr, and the host requires that tag with the count and digest it sent. Three outcomes: a failure before
 * the rename leaves the path as it was and prints no tag; the tag proves the write whatever fault follows; no tag or a wrong one is unknown, and the
 * path may have been replaced. A link at the path is resolved first, so the file it names is replaced; an existing file keeps its permission bits and a
 * new one gets what the umask allows. A path ending in `/`, `/.`, `/..` or a newline (also after `realpath`), an existing target that is not a regular
 * file (a pipe, socket or device), and an existing file the exec user cannot write are refused. Exit codes: 0 done, 10 path not absolute or ending in `/`,
 * `/.`, `/..` or a newline, 12 not a regular file, 16 invalid count or digest, 1 anything else (including a missing tool). The temp file is removed on
 * every exit, signals included. Needs GNU coreutils (`realpath`, `mktemp`, `mv -T`, `chmod --reference`, `sha256sum`).
 */
export const COMPUTER_WRITE_FILE_SCRIPT = [
  'p=$1; c=${2:-}; h=${3:-}',
  "case $c in ''|*[!0-9]*) exit 16 ;; esac; [ ${#c} -le 12 ] || exit 16",
  "case $h in ''|*[!0-9a-f]*) exit 16 ;; esac; [ ${#h} -eq 64 ] || exit 16",
  'case $p in /*) ;; *) exit 10 ;; esac',
  'nl=$(printf \'\\nx\'); nl=${nl%x}',
  'case $p in */|*/.|*/..|*"$nl") exit 10 ;; esac',
  'for t in realpath mktemp head wc rm mv chmod sha256sum; do command -v "$t" >/dev/null 2>&1 || exit 1; done',
  'tmp=',
  'trap \'rm -f -- "$tmp"\' EXIT',
  'trap \'exit 143\' TERM HUP INT PIPE',
  'p=$(realpath -m -- "$p" && printf x) || exit 1; p=${p%x}; p=${p%"$nl"}',
  'case $p in /*) ;; *) exit 1 ;; esac',
  'case $p in *"$nl") exit 10 ;; esac',
  '[ ! -e "$p" ] || [ -f "$p" ] || exit 12',
  '[ ! -e "$p" ] || [ -w "$p" ] || exit 1',
  'parent=${p%/*}; [ -n "$parent" ] || parent=/',
  'tmp=$(mktemp -- "$parent/.omega-write.XXXXXX") || exit 1',
  'head -c $((c + 1)) >"$tmp" || exit 1',
  'n=$(wc -c <"$tmp") || exit 1',
  'n=$((n))',
  '[ "$n" -eq "$c" ] || exit 1',
  'd=$(sha256sum <"$tmp") || exit 1',
  '[ "${d%% *}" = "$h" ] || exit 1',
  'if [ -e "$p" ]; then chmod --reference="$p" -- "$tmp" || exit 1; else chmod "$(printf %o $((0666 & ~$(umask))))" -- "$tmp" || exit 1; fi',
  'mv -T -- "$tmp" "$p" || exit 1',
  'tmp=',
  'printf \'\\n#omega-written %s %s\\n\' "$n" "${d%% *}" >&2'
].join("\n");
