// `omega deploy logs --build --local-docker` (and `--release`, the release command's run kept the same way): one concern. A deployment's own image build prints its output through
// `onLine`; the LAST 2 MiB of it is kept per revision beside the record as build-r<n>.log (0600, written to a temporary
// file and renamed, so a half-written log is never read) and read back by line, never through a link. Credentials are
// masked where the log is PRINTED (the CLI's output redactor), as every other output is; a failed revision's kept output
// is also masked before it is WRITTEN (maskRevisionOutput).
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REDACTED_PLACEHOLDER, redactSecretsInText } from "@omega/core";
import { LocalDeployError, recordDirectory } from "./local-record.js";

/** The most bytes of a build's output kept per revision. */
export const LOCAL_BUILD_LOG_MAX_BYTES = 2 * 1024 * 1024;

const fileOf = (root: string, name: string, revision: number): string => path.join(recordDirectory(root, name), `build-r${revision}.log`);

export interface BuildLogRecorder { line(text: string): void; finish(): void }

/** Collects a build's lines, keeping the newest 2 MiB; `finish` writes them (also after a failed build). */
export function recordBuildLog(root: string, name: string, revision: number, file = `build-r${revision}.log`): BuildLogRecorder {
  const lines: string[] = [];
  let bytes = 0;
  return {
    line(text) {
      lines.push(text);
      bytes += Buffer.byteLength(text) + 1;
      while (bytes > LOCAL_BUILD_LOG_MAX_BYTES && lines.length > 1) bytes -= Buffer.byteLength(lines.shift()!) + 1;
    },
    finish() {
      const target = path.join(recordDirectory(root, name), file), temporary = `${target}.${process.pid}.tmp`;
      try {
        let content = lines.map((text) => `${text}\n`).join("");
        if (Buffer.byteLength(content) > LOCAL_BUILD_LOG_MAX_BYTES) content = content.slice(content.length - LOCAL_BUILD_LOG_MAX_BYTES); // one oversized line
        writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
        renameSync(temporary, target);
      } catch { try { unlinkSync(temporary); } catch { /* nothing was written */ } } // A kept log is a courtesy: never fail a deploy for it.
    }
  };
}

/** The kept build output of a revision, as lines. Throws when none was kept or the file is not a plain file. */
export function readLocalBuildLog(options: { readonly projectRoot: string; readonly name: string; readonly revision: number }): string[] {
  return readKept(fileOf(options.projectRoot, options.name, options.revision), `no build log was kept for revision ${options.revision} (it was deployed before build logs were kept, or never built here)`,
    `The build log of revision ${options.revision}`);
}

/** A release command run as kept beside the build logs: its revision, exit code (null: timed out), when it ended, and its output. */
export interface LocalReleaseLog {
  readonly revision: number; readonly exitCode: number | null; readonly timedOut: boolean; readonly at: string; readonly lines: readonly string[];
  /** How long it ran and its limit, in seconds; absent on a run kept before they were. */
  readonly seconds?: number; readonly timeoutS?: number;
  /** The sha-256 (hex) of the command that ran (releaseCommandSha256); absent on a run kept before it was, which names no command. */
  readonly commandSha256?: string;
}

/** What a kept release run's trailer says of the command that ran: its sha-256 in hex, never its text. */
export function releaseCommandSha256(command: string): string { return createHash("sha256").update(command, "utf8").digest("hex"); }

/** The revisions with a kept release run, newest first. */
function keptReleaseRevisions(directory: string): number[] {
  let names: string[] = [];
  try { names = readdirSync(directory); } catch { /* no record directory: nothing was kept */ }
  return names.map((file) => /^release-r([1-9][0-9]{0,15})\.log$/.exec(file)?.[1]).filter((n) => n !== undefined).map(Number).sort((a, b) => b - a);
}

/** The kept release command run of `revision`, else the newest one kept (failed or not). Throws when none was kept or it is not a plain file. */
export function readLocalReleaseLog(options: { readonly projectRoot: string; readonly name: string; readonly revision?: number }): LocalReleaseLog {
  const directory = recordDirectory(options.projectRoot, options.name);
  let revision = Object.hasOwn(options, "revision") ? options.revision : undefined;
  if (revision === undefined) {
    revision = keptReleaseRevisions(directory)[0] ?? 0;
    if (revision === 0) throw new LocalDeployError(`No release command has run for ${options.name} here.`);
  }
  const lines = readKept(path.join(directory, `release-r${revision}.log`), `No release command has run for revision ${revision} of ${options.name} here.`, `The release log of revision ${revision}`);
  let trailer: unknown;
  try { trailer = JSON.parse(lines.at(-1) ?? ""); } catch { trailer = undefined; }
  const field = (value: unknown, key: string): unknown => typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
  const run = field(trailer, "release"), exitCode = field(run, "exitCode"), timedOut = field(run, "timedOut"), at = field(run, "at");
  if (field(run, "revision") !== revision || !(exitCode === null || Number.isSafeInteger(exitCode)) || typeof timedOut !== "boolean" || typeof at !== "string") {
    throw new LocalDeployError(`The release log of revision ${revision} is incomplete; refused.`);
  }
  const seconds = field(run, "seconds"), timeoutS = field(run, "timeoutS"), commandSha256 = field(run, "commandSha256");
  return { revision, exitCode: exitCode as number | null, timedOut, at, ...(typeof seconds === "number" && Number.isFinite(seconds) ? { seconds } : {}),
    ...(typeof timeoutS === "number" && Number.isSafeInteger(timeoutS) ? { timeoutS } : {}),
    ...(typeof commandSha256 === "string" && /^[0-9a-f]{64}$/.test(commandSha256) ? { commandSha256 } : {}), lines: lines.slice(0, -1) };
}

/**
 * The newest kept run of `command` (matched by its sha-256), for status to name beside the recorded command. A run of another command
 * is passed over; a newer run that names no command (kept before the trailer did) or cannot be read makes the answer unknown, so
 * undefined, as it is when none of `command` was kept: it never guesses. With `succeeded`, the newest such run that exited 0.
 */
export function readLastReleaseRunOf(options: { readonly projectRoot: string; readonly name: string; readonly command: string;
  /** Only a run that exited 0: the last success, which may be older than the last attempt. */
  readonly succeeded?: boolean }): LocalReleaseLog | undefined {
  const wanted = releaseCommandSha256(options.command);
  for (const revision of keptReleaseRevisions(recordDirectory(options.projectRoot, options.name))) {
    let run: LocalReleaseLog;
    try { run = readLocalReleaseLog({ projectRoot: options.projectRoot, name: options.name, revision }); } catch { return undefined; }
    if (!Object.hasOwn(run, "commandSha256")) return undefined;
    if (run.commandSha256 === wanted && (Object.hasOwn(options, "succeeded") && options.succeeded === true ? run.exitCode === 0 : true)) return run;
  }
  return undefined;
}

/** A kept log's lines, read through no link. */
function readKept(file: string, missing: string, what: string): string[] {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) {
    const code = error instanceof Error && Object.hasOwn(error, "code") ? (error as unknown as { code: unknown }).code : undefined;
    if (code === "ENOENT") throw new LocalDeployError(missing);
    throw new LocalDeployError(`${what} is not a regular file; refused.`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > LOCAL_BUILD_LOG_MAX_BYTES) throw new LocalDeployError(`${what} is not a regular file of at most 2 MiB; refused.`);
    return readFileSync(fd, "utf8").split("\n").filter((text, index, all) => !(index === all.length - 1 && text === ""));
  } finally { closeSync(fd); }
}

const revisionLogOf = (root: string, name: string, revision: number): string => path.join(recordDirectory(root, name), `revision-r${revision}.log`);

/** A kept revision log, or the temporary file one is written through; keep-data teardown removes them (they hold raw output). */
export const REVISION_LOG_FILE = /^revision-r\d+\.log(?:\.\d+\.tmp)?$/u;

/**
 * Keeps a failed revision's last container output beside the record as revision-r<n>.log (0600, the newest 2 MiB, written to a
 * temporary file and renamed), so `omega deploy logs --revision <n>` reads it after its container is removed. Returns whether
 * it was kept; a kept log is a courtesy, so a write failure never fails the caller.
 */
export function keepRevisionLog(root: string, name: string, revision: number, text: string, secretValues: readonly string[] = []): boolean {
  const target = revisionLogOf(root, name, revision), temporary = `${target}.${process.pid}.tmp`;
  try {
    // Masked before the cut, so the cut can never leave part of a secret value behind.
    let bytes = Buffer.from(maskRevisionOutput(text, secretValues), "utf8");
    if (bytes.byteLength > LOCAL_BUILD_LOG_MAX_BYTES) {
      // The newest 2 MiB as bytes, never decoded and encoded again; it starts on a character, not inside one the cut split.
      let start = bytes.byteLength - LOCAL_BUILD_LOG_MAX_BYTES;
      while (start < bytes.byteLength && (bytes[start]! & 0xc0) === 0x80) start += 1;
      bytes = bytes.subarray(start);
    }
    // A temporary file an earlier run of this pid left behind would refuse the create-only write.
    try { unlinkSync(temporary); } catch { /* none was left */ }
    writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
    renameSync(temporary, target);
    return true;
  } catch { try { unlinkSync(temporary); } catch { /* nothing was written */ } return false; }
}

/** The shortest secret value the deploy holds that a failed revision's output is masked for by value. */
const OWN_SECRET_MIN_LENGTH = 4;

/**
 * A failed revision's output as it may be kept on disk or quoted in an error: every secret value the deploy holds (each
 * --secret and env-file secret, and the serve token) and every known secret shape (sk-…, AKIA…, bearer headers, …) replaced
 * by the marker the CLI prints, `[redacted]`. The deploy's own values go first, literally and longest first, from 4
 * characters: the shared free-text redactor, which runs after them for the shapes, leaves values shorter than 8 so common
 * words survive, but a value this deploy holds is masked even when short (masking a short common word with it is accepted).
 */
export function maskRevisionOutput(text: string, secretValues: readonly string[]): string {
  const own = [...new Set(secretValues)].filter((value) => typeof value === "string" && value.length >= OWN_SECRET_MIN_LENGTH)
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of own) out = replaceLiteral(out, value);
  return redactSecretsInText(out, { values: [...secretValues] });
}

/** Every occurrence of `value` in `text` replaced by the marker; by index, so no separator's Symbol.split or Symbol.replace runs. */
function replaceLiteral(text: string, value: string): string {
  let out = "", kept = 0;
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, kept)) {
    out += text.slice(kept, at) + REDACTED_PLACEHOLDER;
    kept = at + value.length;
  }
  return kept === 0 ? text : out + text.slice(kept);
}

/** Forgets revision n's kept log before revision n starts again (a rollback reuses its number), so a later success never reads as failed. */
export function removeRevisionLog(root: string, name: string, revision: number): void {
  try { unlinkSync(revisionLogOf(root, name, revision)); } catch { /* none was kept */ }
}

/** A failed revision's kept container output, as lines; undefined when none was kept or the file is not a plain file. */
export function readRevisionLog(root: string, name: string, revision: number): string[] | undefined {
  let fd: number;
  try { fd = openSync(revisionLogOf(root, name, revision), constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > LOCAL_BUILD_LOG_MAX_BYTES) return undefined;
    return readFileSync(fd, "utf8").split("\n").filter((text, index, all) => !(index === all.length - 1 && text === ""));
  } finally { closeSync(fd); }
}

/** The last non-empty line of a container's output, without control characters and at most 200 characters; undefined when there is none. */
export function lastLogLine(text: string): string | undefined {
  const line = text.split(/\r?\n/u).map((item) => item.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "").replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").trim()).filter((item) => item !== "").at(-1);
  return line === undefined ? undefined : line.length > 200 ? `${line.slice(0, 199)}…` : line;
}
