/**
 * command-output-spill.ts — a command's output, kept whole when it is too long to show.
 *
 * The failure this replaces: `shell` and `terminal_exec` returned the first 20,000 characters of stdout and dropped
 * the rest. Nothing was saved, and the notice named no file and no next step. On LAB rollouts (phase-0 report C1,
 * 2026-10-19) GLM-5 extracted each source document once with `python3 read_doc.py` and saw 20,025 characters of a
 * 70-90K-character document, so facts past the cut never reached it; `| tail -500` could not help, because the
 * tail's own output was cut at its head.
 *
 * Now an output over its budget comes back as its head and its tail with a short marker in the gap, after a notice
 * that says how many characters were left out, on which lines, where the full text is saved, and the exact calls that
 * continue from the first line not shown: `file_read` when the sandbox can serve it, and always a `sed` page for the
 * shell that ran the command. The notice leads the stream, so a context manager that keeps only the start of a long
 * tool result still shows it.
 *
 * Where: the sandbox's `toolOutputDir`, else `.tool-output/` at the sandbox root. No protected-path token used by
 * any surface is part of that name (the web sandbox refuses any command that mentions `.omega`). The folder ignores
 * itself for git, holds at most {@link COMMAND_OUTPUT_SPILL_MAX_FILES} files and
 * {@link COMMAND_OUTPUT_SPILL_MAX_BYTES} bytes (each file's size is in its name, so no sandbox needs a stat call),
 * and one file holds at most {@link COMMAND_OUTPUT_SAVE_MAX_BYTES}. When the runtime redacts tool results, the saved
 * copy is redacted too, line for line. A sandbox that refuses the save is not asked again.
 */
import { randomBytes } from "node:crypto";
import {
  commandOutputShellPage,
  countCommandOutputLines,
  firstCommandOutputLines,
  fitCommandOutputBytes,
  viewBetween,
  viewCommandOutput,
  viewCommandOutputWithHeadShare,
  type CommandOutputView
} from "./command-output-view.js";
import {
  collapsingTerminalProgressAndRepeats,
  extractingSalientHunks
} from "./salience-output-compressor.js";
import { pause, runInSteps } from "./run-in-steps.js";
import { redactingKeepingLines, secretAround } from "./runtime-tool-result-screen.js";
import type { Sandbox } from "./types.js";

export {
  COMMAND_OUTPUT_DEFAULT_CHARS,
  COMMAND_STDERR_DEFAULT_CHARS,
  viewCommandOutput,
  type CommandOutputView
} from "./command-output-view.js";

/** Where over-budget command output is saved when the sandbox names no `toolOutputDir`, relative to its root. */
export const COMMAND_OUTPUT_SPILL_DIR = ".tool-output";
/** Saved outputs kept per folder; the oldest are deleted as new ones arrive. */
export const COMMAND_OUTPUT_SPILL_MAX_FILES = 100;
/** Bytes of saved output kept per folder; the oldest files are deleted first. */
export const COMMAND_OUTPUT_SPILL_MAX_BYTES = 64 * 1024 * 1024;
/** The most one saved file holds. A longer output keeps its start, up to a line boundary, and the notice says so. */
export const COMMAND_OUTPUT_SAVE_MAX_BYTES = 16 * 1024 * 1024;
/** Saved file names: a 13-digit millisecond stamp first, so sorting by name sorts oldest first; the size last. */
const SPILL_FILE_NAME = /^\d{13}-[A-Za-z0-9_.-]+-(\d+)b\.txt$/u;
/** Errors that mean the sandbox will refuse every save: a capability denial, or no permission to write. */
const REFUSAL_CODES: ReadonlySet<string> = new Set(["syscall_denied", "EACCES", "EPERM", "EROFS"]);
/** Sandboxes that refused a save, with the reason. Later outputs are not saved there; the entry ends with the sandbox. */
const refusedSaves = new WeakMap<Sandbox, string>();

/** What {@link spillCommandOutput} needs to return one output stream within its budget and save the rest. */
export interface SpillCommandOutputOptions {
  /** The tool and the stream, used only in the saved file's name. */
  readonly tool: string;
  readonly stream: "stdout" | "stderr";
  /** Characters of the output shown inline. */
  readonly budget: number;
  /** What the agent's file-reading tool is called; the continuation names it. */
  readonly readToolName: string;
  /** The largest file that tool opens. A larger saved output is continued only with `sed`. */
  readonly readLimitBytes: number;
  /** Bytes the command wrote to this stream, when the sandbox kept fewer (`SandboxCommandResult.stdoutTotalBytes`). */
  readonly writtenBytes?: number;
  /** Redact secret-shaped spans in the saved copy (line breaks kept): set when the runtime redacts tool results. */
  readonly redactSecrets?: boolean;
  /**
   * For an output over its budget: joins lines that are exactly the same and progress that writes over itself, each with
   * a mark that counts what is left out, and shows errors from the omitted middle with their line numbers. The full
   * output is saved. An output within its budget stays byte for byte. Default false.
   */
  readonly salienceCompression?: boolean;
}

/** What {@link spillCommandOutput} returns for one output stream: the tool's text and, when it saved the output, where. */
export interface SpilledCommandOutput {
  /** What the tool returns: the output itself, or its head and tail after the notice. */
  readonly text: string;
  /** Path of the saved copy, as the notice names it, when it was saved. */
  readonly savedTo?: string;
}

/** The folder a sandbox's over-budget command output goes to: its `toolOutputDir`, else {@link COMMAND_OUTPUT_SPILL_DIR}. */
export function commandOutputDirOf(sandbox: Sandbox): string {
  const dir = withoutTrailingSlashes(withForwardSlashes(sandbox.toolOutputDir ?? ""));
  return dir.length > 0 ? dir : COMMAND_OUTPUT_SPILL_DIR;
}

/**
 * The text a tool returns for one output stream. Within budget it is the output, byte for byte. Over budget, the
 * output is saved and the tool returns a notice naming the saved file and the calls that read the rest, then the
 * head and tail. If saving fails, the notice says so and how to capture the output instead.
 */
export async function spillCommandOutput(
  sandbox: Sandbox,
  output: string,
  options: SpillCommandOutputOptions
): Promise<SpilledCommandOutput> {
  const cut = sandboxCutNote(output, options.writtenBytes);
  const planned = options.salienceCompression === true
    ? (isApexTailWeightEnabled()
        ? viewCommandOutputWithHeadShare(output, options.budget, COMMAND_OUTPUT_APEX_HEAD_SHARE)
        : viewCommandOutput(output, options.budget))
    : (isApexTailWeightEnabled()
        ? shapeCommandOutput(output, options.budget, COMMAND_OUTPUT_APEX_HEAD_SHARE)
        : shapeCommandOutput(output, options.budget));
  if (planned === undefined) {
    return {
      text: whole(
        options.salienceCompression === true || viewCommandOutput(output, options.budget) === undefined
          ? output
          : collapseCarriageReturns(output),
        cut
      )
    };
  }
  const masked = options.redactSecrets === true ? await runInSteps(redactingKeepingLines(output)) : output;
  await pause();
  if (options.salienceCompression === true) {
    const joined = await runInSteps(collapsingTerminalProgressAndRepeats(masked));
    if (joined.text !== masked && viewCommandOutput(joined.text, options.budget) === undefined) {
      const saved = await saveOutput(sandbox, output, masked, options);
      const notice = [
        "Output too long to show whole: what repeats exactly is left out where a mark says so.",
        "path" in saved ? savedWhere(saved, cut !== undefined) : `Saving the full output failed (${saved.failure}).`
      ].join(" ");
      return { text: `[${notice}]\n${whole(joined.text, cut)}`, ...("path" in saved ? { savedTo: saved.path } : {}) };
    }
  }
  // The screen that hides secrets from the model reads what is shown: a cut inside a secret would leave it half of one.
  await pause();
  const view = options.redactSecrets !== true ? planned : viewBetween(
    output,
    secretAround(output, planned.omittedStart)?.start ?? planned.omittedStart,
    secretAround(output, planned.omittedEnd)?.end ?? planned.omittedEnd
  );
  const lines = view.firstOmittedLine === view.lastOmittedLine
    ? `line ${view.firstOmittedLine}`
    : `lines ${view.firstOmittedLine}-${view.lastOmittedLine}`;
  const omitted = `${view.omittedChars} chars omitted (${lines} of ${view.totalLines})`;
  const saved = await saveOutput(sandbox, output, masked, options);
  const notice = [
    `Output too long to show whole: ${omitted}.`,
    ...(cut !== undefined ? [`${cut}.`] : []),
    "path" in saved
      ? continuation(sandbox, saved, view, options, cut !== undefined)
      : `Saving the full output failed (${saved.failure}); rerun the command with its output redirected to a file in ` +
        "the workspace and page through that file."
  ].join(" ");
  const separator = view.head.length === 0 || view.head.endsWith("\n") ? "" : "\n";
  let middleDiagnostics = "";
  if (options.salienceCompression === true) {
    // These lines get a number in front and lose their end when they are long, so they come from the masked copy, line for line.
    const from = masked === output ? view.omittedStart : firstCommandOutputLines(masked, view.firstOmittedLine - 1).length;
    const to = masked === output ? view.omittedEnd : firstCommandOutputLines(masked, view.lastOmittedLine).length;
    const extracted = await runInSteps(extractingSalientHunks(masked, from, to, {
      maxSalienceChars: Math.min(3_200, Math.floor(options.budget * 0.25))
    }));
    if (extracted.text.length > 0) {
      middleDiagnostics = `${extracted.text}\n`;
    }
  }
  const text = `[${notice}]\n${view.head}${separator}[… ${omitted} …]\n${middleDiagnostics}${view.tail}`;
  // The cut view must never be longer than the output it stands for.
  if (text.length >= output.length) return { text: whole(output, cut) };
  return "path" in saved ? { text, savedTo: saved.path } : { text };
}

interface SavedOutput {
  readonly path: string;
  /** The raw output's lines that the saved copy holds; with redaction on, the copy has the same lines, redacted. */
  readonly rawKept: string;
  readonly savedBytes: number;
  /** Bytes of the copy before the per-file cap, so a cut can be reported. */
  readonly fullBytes: number; /** The file tools of the sandbox do not reach the copy: only the shell reads it. */ readonly unreadable?: boolean;
}

/** Where to read on: the saved path, what it holds, and the routes that continue from the first line not shown. */
function continuation(
  sandbox: Sandbox,
  saved: SavedOutput,
  view: CommandOutputView,
  options: SpillCommandOutputOptions,
  sandboxCut: boolean
): string {
  const where = savedWhere(saved, sandboxCut);
  // A copy that ends before the omitted text has nothing to continue with.
  if (saved.rawKept.length <= view.omittedStart) return where;
  const page = `\`${commandOutputShellPage(saved.rawKept, view, saved.path, options.budget)}\``;
  // The shell's working directory can differ from the root; an absolute folder needs no anchor.
  const shell = isAbsolute(saved.path) ? `in the shell with ${page}` : `in the shell, from the workspace root, with ${page}`;
  const readable = typeof sandbox.readFileBytes === "function" && saved.savedBytes <= options.readLimitBytes && saved.unreadable !== true;
  return readable
    ? `${where} Continue with ${options.readToolName} ${JSON.stringify({ path: saved.path, offset: view.firstOmittedLine })}, or ${shell}.`
    : `${where} Continue ${shell}.`;
}

function savedWhere(saved: SavedOutput, sandboxCut: boolean): string {
  return saved.savedBytes < saved.fullBytes
    ? `Saved to ${saved.path}: the first ${saved.savedBytes} bytes (lines 1-${countCommandOutputLines(saved.rawKept)}); ` +
      "the rest was not kept."
    : `${sandboxCut ? "What the sandbox kept is" : "Full output"} saved to ${saved.path}.`;
}

/** `copy` is the output as it may be saved: with its secrets masked, line for line, when the options say so. */
async function saveOutput(
  sandbox: Sandbox,
  output: string,
  copy: string,
  options: SpillCommandOutputOptions
): Promise<SavedOutput | { readonly failure: string }> {
  await pause(); // the text can have many megabytes, and each look at all of it takes its time
  const refused = refusedSaves.get(sandbox);
  if (refused !== undefined) return { failure: `${refused}; not retried in this sandbox` };
  const kept = fitCommandOutputBytes(copy, COMMAND_OUTPUT_SAVE_MAX_BYTES);
  await pause();
  const savedBytes = Buffer.byteLength(kept, "utf8");
  const dir = commandOutputDirOf(sandbox);
  const stamp = String(Date.now()).padStart(13, "0");
  const tool = options.tool.replace(/[^A-Za-z0-9_.-]/gu, "_");
  // The random suffix keeps two calls in the same millisecond apart; provider call ids can repeat, so none is used.
  const name = `${stamp}-${tool}-${options.stream}-${randomBytes(3).toString("hex")}-${savedBytes}b.txt`;
  const path = `${dir}/${name}`;
  let folder: SpillFolder = sandbox; try {
    folder = await writeSpill(sandbox, dir, path, kept);
  } catch (error) {
    const failure = failureReason(error);
    if (REFUSAL_CODES.has(String((error as { code?: unknown } | null)?.code))) refusedSaves.set(sandbox, failure);
    return { failure };
  }
  await tidySpillDir(folder, dir, name);
  // Redaction keeps every line break, so the copy's lines are the raw output's lines.
  const lines = options.redactSecrets === true && kept !== output ? countCommandOutputLines(kept) : undefined;
  await pause();
  return {
    path,
    rawKept: lines === undefined ? kept : firstCommandOutputLines(output, lines),
    savedBytes,
    fullBytes: Buffer.byteLength(copy, "utf8"), ...(folder !== sandbox && !(await fileToolsReach(sandbox, path)) ? { unreadable: true } : {})
  };
}

/** Keep the folder out of git and bounded. Best effort: a failure here never costs the output just saved. */
async function tidySpillDir(sandbox: SpillFolder, dir: string, keep: string): Promise<void> {
  let names: string[];
  try {
    names = await sandbox.listFiles(dir);
  } catch {
    return;
  }
  if (!names.includes(".gitignore")) {
    try {
      await sandbox.writeFile(`${dir}/.gitignore`, "# Command output Omega saved because it was too long to show.\n*\n");
    } catch {
      // A workspace that refuses the ignore file still keeps the saved output.
    }
  }
  if (sandbox.deleteFile === undefined) return;
  const saved = names
    .map((name) => ({ name, bytes: Number(SPILL_FILE_NAME.exec(name)?.[1] ?? Number.NaN) }))
    .filter((file) => Number.isFinite(file.bytes))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  let files = saved.length;
  let bytes = saved.reduce((sum, file) => sum + file.bytes, 0);
  for (const file of saved) {
    if (files <= COMMAND_OUTPUT_SPILL_MAX_FILES && bytes <= COMMAND_OUTPUT_SPILL_MAX_BYTES) break;
    if (file.name === keep) continue;
    try {
      await sandbox.deleteFile(`${dir}/${file.name}`);
    } catch {
      // A concurrent call may have deleted it already.
    }
    files -= 1;
    bytes -= file.bytes;
  }
}

/** The output shown whole, with the sandbox's own cut, if any, said after it. */
function whole(output: string, cut: string | undefined): string {
  return cut === undefined ? output : `${output}${output === "" || output.endsWith("\n") ? "" : "\n"}[${cut}.]`;
}

/** Says that the sandbox itself kept only part of the stream, when it did. */
function sandboxCutNote(output: string, writtenBytes: number | undefined): string | undefined {
  const kept = Buffer.byteLength(output, "utf8");
  if (writtenBytes === undefined || writtenBytes <= kept) return undefined;
  // A local or Docker sandbox past its `maxOutputBytes` keeps the first and last parts, with its marker line between them.
  if (output.includes(SANDBOX_OUTPUT_MARKER_START) && output.includes(SANDBOX_OUTPUT_MARKER_KEPT)) {
    return `The sandbox kept the first and last parts of the ${writtenBytes} bytes the command wrote; its marker line says how many bytes it dropped between them, which were never captured`;
  }
  return `The sandbox kept only the first ${kept} of the ${writtenBytes} bytes the command wrote; the rest was never captured`;
}

function failureReason(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
  return message.length <= 120 ? message : `${message.slice(0, 117)}...`;
}

/**
 * The `maxOutputBytes` the `shell` and `terminal_exec` tools give a sandbox command: twice
 * {@link COMMAND_OUTPUT_SAVE_MAX_BYTES}. A local or Docker sandbox keeps the first and last halves of its cap, so it keeps
 * the whole first 16 MiB that a saved file holds, and the real end of the output for the tail. A sandbox policy's smaller
 * `maxOutputBytes` still wins. Declared last, so the change leaves every earlier line where it was.
 */
export const COMMAND_OUTPUT_SANDBOX_KEEP_BYTES = 2 * COMMAND_OUTPUT_SAVE_MAX_BYTES;

/** How the marker line of a sandbox's `maxOutputBytes` cut begins, and what follows the count (`sandbox-output-capture.ts`). */
const SANDBOX_OUTPUT_MARKER_START = "[omega sandbox: ";
const SANDBOX_OUTPUT_MARKER_KEPT = " omitted here; kept the first ";

// Imported last so that no line above it moves (the docs cite this file by line number).
import { readdir } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { mkdirInside, replaceFileInside, unlinkInside } from "./confined-file-io.js";
import { shellResolutionTarget } from "./shell-resolution.js";

/** What saving needs of a folder: the sandbox itself, or a folder of this host ({@link hostFolder}). */
type SpillFolder = Pick<Sandbox, "writeFile" | "listFiles" | "deleteFile">;

/**
 * Saves `text` at `path` and returns what it was saved with. The sandbox is always asked first, so a sandbox or a grant
 * that refuses writes still decides. Only when a sandbox of this host says no because its host put `toolOutputDir`
 * outside the root, where its own file operations never go, is the copy written there directly: the folder comes from
 * the host and the file name from here, neither from the model.
 */
async function writeSpill(sandbox: Sandbox, dir: string, path: string, text: string): Promise<SpillFolder> {
  try {
    await sandbox.writeFile(path, text);
    return sandbox;
  } catch (error) {
    if (!isOutsideOnHost(sandbox, dir) || !(error instanceof Error) || !error.message.includes("escapes root")) throw error;
  }
  const folder = hostFolder(dir);
  await folder.writeFile(path, text);
  return folder;
}

/** Whether `dir` is a folder of this host outside the root. The paths of a container or a remote machine are not of this host. */
function isOutsideOnHost(sandbox: Sandbox, dir: string): boolean {
  if (sandbox.root === undefined || !isAbsolute(dir) || shellResolutionTarget(sandbox) !== "local") return false;
  const from = relative(sandbox.root, dir);
  return isAbsolute(from) || /^\.\.(?:[\\/]|$)/u.test(from);
}

/** Files directly in `dir`, for this user only, and never through a link that leads out of it. */
function hostFolder(dir: string): SpillFolder {
  return {
    writeFile: async (file, text) => {
      await mkdirInside(dir, dir);
      await replaceFileInside(dir, file, (handle) => handle.writeFile(text, "utf8"), { mode: 0o600 });
    },
    listFiles: () => readdir(dir),
    deleteFile: (file) => unlinkInside(dir, file)
  };
}

/** Whether the sandbox lets its file tools read a copy outside the root (`extraReadOnlyPaths` of a `LocalSandbox`). */
async function fileToolsReach(sandbox: Sandbox, path: string): Promise<boolean> {
  try {
    await sandbox.readFileBytes?.(path, 1);
    return true;
  } catch {
    return false;
  }
}

/** A path of Windows as bash and Node both read it. Elsewhere a backslash is part of a name. */
function withForwardSlashes(dir: string): string {
  return process.platform === "win32" ? dir.replace(/\\/gu, "/") : dir;
}
import { withoutTrailingSlashes } from "./path-segment.js";

import { COMMAND_OUTPUT_APEX_HEAD_SHARE, isApexTailWeightEnabled } from "./omega-apex-organs.js";
import { collapseCarriageReturns, shapeCommandOutput } from "./runtime-velocity/output-shaping.js";
