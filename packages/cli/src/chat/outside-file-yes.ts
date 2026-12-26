/**
 * outside-file-yes.ts: the yes of a person to a change of exactly one file outside the open folder.
 *
 * The question is built from the file as it is, and the write does what stood on the card, through the folder of the file
 * held open (pinned-file.ts). Omega's file tools do not run for it, so they reach no more than before, and the model
 * hears only whether it worked: a yes to a write is no yes to a read.
 */
import path from "node:path";
import {
  applyFileEdits,
  isPathInsideRoot,
  type JsonObject,
  lookupSpelling,
  type ToolApprovalRequest,
} from "@omega/core";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { ownField } from "../own-fields.js";
import { editRequestsFromArguments } from "./approval-edit-preview.js";
import { realExistingPrefix } from "./approval-write-scope.js";
import { computeLineDiff } from "./edit-diff.js";
import type { EditAnswer } from "./edit-yes.js";
import type { OutsideFiles, OutsideWriteDone } from "./outside-files.js";
import {
  isOnAnotherComputer,
  isSameName,
  mayBeAskedAbout,
  namedAs,
  realFolder,
  whatHelps,
} from "./outside-folder-refusal.js";
import { LIES_OUTSIDE } from "./own-folder-refusal.js";
import { changePinned, NO_RIGHT, NotChanged, readPinned } from "./pinned-file.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { withoutSecretsOnCard } from "./shown-secrets.js";
import type { ChatConfirmRequest } from "./types.js";
import { countLines, fileWriteResult } from "./utils.js";
import { isLoadedAlone, objectionToEdit } from "./yes-kinds.js";

/** The question about one file outside the open folder. */
export interface OutsideChange {
  /** Its real path. */
  readonly file: string;
  readonly verb: "write" | "edit";
  /** Undefined for a new file. */
  readonly before: string | undefined;
  readonly after: string;
  /** What the card says, and what its answer for the chat keeps. */
  readonly offer: EditAnswer;
  readonly card: Pick<
    ChatConfirmRequest,
    "outsideFolder" | "askedForLackOfTrust" | "workspaceContained"
  >;
  /** The person said yes: this one call may write. */
  readonly allow: () => void;
}

/** The new text of a file, from its text now; undefined when the change does not fit it. */
type Change = (now: string | undefined) => string | undefined;

/** Files that a double click, a shell or the system starts. */
const STARTABLE =
  /\.(?:sh|bash|zsh|fish|command|tool|desktop|ps1|psm1|bat|cmd|vbs|vbe|jse|wsf|hta|reg|lnk|url|scr|pif|scpt|applescript)$/iu;

/**
 * The question, or why there is none in a whole sentence. Undefined where no yes is possible: the refusal says why
 * (outside-folder-refusal.ts).
 */
export function outsideChange(
  request: ToolApprovalRequest,
  tool: string | undefined,
  sandbox: unknown,
  answers: OutsideFiles,
  trustedFolder: boolean,
): OutsideChange | string | undefined {
  const named = ownField(request.arguments, "path");
  const change = changeOf(tool, request.arguments);
  if (!(sandbox instanceof ReadRootSandbox) || typeof named !== "string" || change === undefined)
    return undefined;
  const openFolder = sandbox.primaryRoot;
  const spelled = path.resolve(openFolder, named);
  const roots = sandbox.fileToolWriteRoots();
  const file = realPath(spelled, roots);
  if (file === undefined || !mayBeAskedAbout(spelled, file) || withoutSecretsOnCard(file) !== file)
    return undefined;
  // A link from outside into an open folder: the file tools change that file under its real path.
  if (roots.some((root) => isPathInsideRoot(realFolder(root), file))) return undefined;
  const start = `${namedAs(spelled, file)}${LIES_OUTSIDE}${openFolder}), and Omega did not ask: `;

  let before: string | undefined;
  let mayStart = STARTABLE.test(file);
  try {
    const now = readPinned(file);
    before = now === undefined ? undefined : textOf(now.bytes);
    mayStart ||= now !== undefined && process.platform !== "win32" && (now.mode & 0o111) !== 0;
  } catch (error) {
    return `${start}${whyNot(error)}. If you want it changed, change it yourself.`;
  }
  const after = change(before);
  if (after === undefined && before === undefined) return `${start}there is no such file.`;
  if (after === undefined)
    return `${start}the text to replace is not in it, or more than once. Outside the open folder the model does not see what a file holds, and to write the whole file would lose its other text. ${whatHelps(file, openFolder)}`;

  const isWhole = tool === "file_write" && ownField(request.arguments, "mode") !== "append";
  const lost = before === undefined ? 0 : computeLineDiff(before, after).removed.length;
  const replaces = isWhole && lost > 0;
  const name = path.basename(file);
  const shop = path.basename(openFolder);
  const always = replaces
    ? "it replaces the whole file"
    : mayStart || [before, after].some((text) => text?.startsWith("#!") === true)
      ? `${name} can be started as a program`
      : isLoadedAlone(file)
        ? `programs load ${name} by themselves`
        : (objectionToEdit(
            { root: path.parse(file).root, home: false, searchPath: "", looksForFolders: false },
            file,
          ) ?? otherProject(file, realFolder(openFolder)));
  const title =
    before === undefined
      ? `make a file outside ${shop}`
      : replaces
        ? `replace a whole file outside ${shop}`
        : `change a file outside ${shop}`;
  return {
    file,
    verb: tool === "edit_file" ? "edit" : "write",
    before,
    after,
    offer: {
      covered: always === undefined && trustedFolder && answers.allowsForChat(file),
      card:
        always !== undefined
          ? { title, always }
          : !trustedFolder
            ? { title }
            : {
                title,
                again: `further changes to ${name}, ${UNTIL_CLOSED}`,
                brief: "this file",
                note: "It covers only this one file. /permissions lists it, /approve clear ends it.",
              },
      ...(always === undefined && trustedFolder ? { keep: () => answers.allowForChat(file) } : {}),
    },
    card: {
      workspaceContained: false,
      ...(always === undefined && !trustedFolder ? { askedForLackOfTrust: true } : {}),
      outsideFolder: {
        command: `${tool === "edit_file" ? "edit" : "write"} ${name}`,
        rows: [
          ...(replaces
            ? [`whole file replaced, ${lost} ${lost === 1 ? "line goes" : "lines go"}`]
            : []),
          `outside the open folder ${shop}: ${file}`,
          ...(isSameName(spelled, file) ? [] : [`a link leads there from ${spelled}`]),
        ],
      },
    },
    allow: () =>
      answers.allow(request.callId, { name: request.toolName, arguments: request.arguments }, () =>
        writeOutside(file, before, change, isWhole),
      ),
  };
}

/** Writes what the person said yes to, or throws {@link NotChanged}. */
function writeOutside(
  file: string,
  before: string | undefined,
  change: Change,
  isWhole: boolean,
): OutsideWriteDone {
  let done: OutsideWriteDone | undefined;
  changePinned(file, (now) => {
    const text = now === undefined ? undefined : textOf(now.bytes);
    // An edit and a text at the end fit what the person changed meanwhile. A whole new text would wipe that out unseen.
    const isOther = isWhole ? text !== before : (text === undefined) !== (before === undefined);
    const after = isOther ? undefined : change(text);
    if (after === undefined) throw new NotChanged("it has changed since the question");
    const lines = computeLineDiff(text ?? "", after);
    done = {
      created: text === undefined,
      added: text === undefined ? countLines(after) : lines.added.length,
      removed: lines.removed.length,
    };
    return { bytes: Buffer.from(after, "utf8") };
  });
  return done!;
}

function changeOf(tool: string | undefined, args: JsonObject): Change | undefined {
  if (tool === "edit_file") {
    const edits = editRequestsFromArguments(args);
    if (edits === undefined) return undefined;
    return (now) => {
      const outcome = now === undefined ? undefined : applyFileEdits(now, edits);
      return outcome?.ok === true ? outcome.updated : undefined;
    };
  }
  const content = ownField(args, "content");
  // Bytes cannot be shown on a card, so nobody can say yes to them.
  if (tool !== "file_write" || typeof content !== "string" || content.includes("\0"))
    return undefined;
  if (!["utf8", undefined].includes(ownField(args, "encoding") as string | undefined))
    return undefined;
  if (!["overwrite", "append", undefined].includes(ownField(args, "mode") as string | undefined))
    return undefined;
  return (now) => fileWriteResult(args, now ?? null);
}

/** The text of a file, which has to come back as the same bytes. */
function textOf(bytes: Uint8Array): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!text.includes("\0")) return text;
  } catch {
    // Said below.
  }
  throw new NotChanged("it is no text file");
}

/** Why nothing was written, behind the name of the file. */
export function whyNot(error: unknown): string {
  if (error instanceof NotChanged) return error.message;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return NO_RIGHT;
  return code === "ENOSPC" || code === "EDQUOT"
    ? "the disk is full"
    : `it could not be read or written${code === undefined ? "" : ` (${code})`}`;
}

/** Undefined for a file on another computer, also behind a link or a drive letter. */
function realPath(file: string, opened: readonly string[]): string | undefined {
  try {
    const real = isOnAnotherComputer(file, opened) ? undefined : realExistingPrefix(file);
    return real === undefined || lookupSpelling(real, opened) === undefined ? undefined : real;
  } catch {
    return undefined;
  }
}

/** The project a file belongs to, one of git or one with settings of Omega, when it is another one than the open folder's. */
function otherProject(file: string, openFolder: string): string | undefined {
  const home = realFolder(homedir()); // Omega's folder there belongs to no project
  for (let at = path.dirname(file); ; at = path.dirname(at)) {
    if (existsSync(path.join(at, ".git")) || (at !== home && existsSync(path.join(at, ".omega"))))
      return isPathInsideRoot(at, openFolder)
        ? undefined
        : `it belongs to another project, ${path.basename(at)}`;
    if (path.dirname(at) === at) return undefined;
  }
}
import { UNTIL_CLOSED } from "./kept-families.js";
