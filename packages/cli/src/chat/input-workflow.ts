import { notThePerson } from "./who-speaks-in-lines.js";
import type { OutputEnds } from "./tui/whole-output.js";
import path from "node:path";
import { keptWithTyped } from "./kept-files.js"; import { isChatInsideOmega } from "./tool-call-ancestry.js";
import {
  classifyOmegaCommandRisk,
  planTerminalExecCommand,
  resolveShellForTarget,
  zshCommandLineDivergence,
  shellExecutableForSandbox,
  shellResolutionTarget,
  terminalExecSpawnArgv,
  type LocalSandbox,
  type OmegaCommandRiskLevel,
  type SandboxCommandResult
} from "@omega/core";
import type { ChatConfirmRequest, ChatCommandIo } from "./types.js"; import { chatShellConfined, rateLineWhereItRuns } from "./shell-confinement-posture.js";
import type { QuickShellNoResult } from "./tui/quick-shell-cancel.js";
import type { TypedFolder } from "./typed-folder.js";
import { shellTerminationLabel } from "./tui/tool-result-summary.js";
import { createChatActivityIndicator } from "./activity-indicator.js"; import { allSaid, readGitWork, type GitWorkOnCard } from "./git-work-card.js";
import { writeOut } from "./utils.js"; import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js"; import { withoutPasted } from "./hidden-keys.js";
import { assertPlainAttachmentFile, attachmentKind, attachmentOnDisk } from "./image-input.js"; import { MENTIONED_FILE_READ_BYTES, mentionedFile, type MentionedFile } from "./mentioned-files.js";
import { maskEchoedValue } from "../environment-variable-name.js";
import { quickShellDisplayText } from "./quick-shell-output.js";
import {
  buildK1Display, createK1Identity, k1OriginalRedactions,
  type K1ByteDomain, type K1FieldInput, type K1Part, type K1Requirement, type K1Section
} from "./decision-surface-envelope.js";
import { sandboxScopeFromSandbox } from "./approval-gate.js";
import { givenText } from "./start-and-end.js";
import { pastedPictureIsGone } from "./pasted-picture.js";
import { openFolder } from "./looking-commands.js";
import { kindsOfLine, nameOfFolder, whyAlwaysAsked, whyAsked } from "./yes-kinds.js";
import { UNFINISHED_LINE_FACTOR, unfinishedLine, unfinishedLineRefusal, yesToUnfinishedLine } from "./unfinished-line.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js"; import { openForNextRun } from "./opened-files.js"; import { filesToOpen } from "./refused-anyway.js";

const FILE_MENTION_MAX_LINES = 400;
const DIR_MENTION_MAX_ENTRIES = 60;
/** A name with spaces stands in quotes, as the full screen writes it: `@"docs/My Plan.md"`. */
const MENTION = /(?:^|\s)@(?:"(?<quoted>(?:\\.|[^"\\])+)"|(?<path>[^\s@]+))/g;
const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";
const QUICK_SHELL_VALID = ["! <command>", "! --json <command>"] as const;
const QUICK_SHELL_EXAMPLES = ["!git status --short", "! --json npm test"] as const;

export interface ResolveFileMentionsResult {
  readonly input: string;
  readonly notices: readonly string[];
  /** The mentioned pictures, PDFs, sounds and films, in the order of the text, for a caller that asked for them. Left out when there are none. */
  readonly files?: readonly MentionedFile[];
}

export interface EditorSelectionMention {
  readonly activeFile?: string | null;
  readonly workspaceRoot?: string;
  readonly selection?: {
    readonly text: string;
    readonly startLine: number;
    readonly endLine: number;
  } | null;
  readonly error?: string;
}

/** For a line of the person on the full screen: it says that it runs, and Esc ends it, so no clock has to. The longest that a timer takes. */
export const UNTIL_IT_ENDS_MS = 2_147_483_647;

/** The terminal in which the chat stands, for a program of the person that needs the keyboard. */
export interface PersonsTerminal {
  /** Its device, such as `/dev/pts/3`; undefined when there is none to give. */
  readonly device: () => string | undefined;
  /** Gives all of it away until `run` has ended. Then the chat stands there again as it was. */
  readonly give: <T>(run: () => Promise<T>) => Promise<T>;
}

export interface QuickShellInput {
  readonly command: string;
  readonly sandbox: LocalSandbox;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly isTty?: boolean;
  /**
   * The approval gate's safety net for a line the risk classifier rated auto-approvable: the factor
   * that sends it to `confirm`, or `undefined`. `evaluatedByShell` is true when the line has shell
   * syntax and runs through bash — callers pass `quickShellEscalation` (approval-gate.ts), which
   * grades such a line exactly as the terminal gate grades a model's shell line (F32).
   */
  readonly escalation: (command: string, evaluatedByShell: boolean) => string | undefined;
  readonly confirm: (request: ChatConfirmRequest) => Promise<boolean>;
  /** Asks about the line even when its risk is low: the factor the card names. */
  readonly askFactor?: string;
  /**
   * T5 — cancellation for a `!cmd` the user started. Handed to `sandbox.run`, which SIGTERMs the
   * spawned child's process group on abort (SIGKILL after its grace). Without it the TUI's Esc had
   * nothing to reach: the HUD said "working… Esc or Ctrl-C to interrupt" while the command ran to
   * completion regardless. Optional — line mode has no interrupt surface and passes none.
   */
  readonly signal?: AbortSignal;
  /** Called when the line ends without an exit code: refused, declined, cancelled before it ran, or broken off. */
  readonly onNoResult?: (how: QuickShellNoResult) => void;
  /** Called when the line ran and did not end well, with how it ended: `exit 7`, `timed out`, `killed by SIGKILL`, `stopped`. */
  readonly onEnd?: (how: string) => void;
  /** Where the line runs: `cd src` alone moves it for the next ones. Without it every line runs in the open folder. */
  readonly folder?: TypedFolder;
  /** Called with what the line printed once it has run to its end. The sentence it returns is said under it. */
  readonly onPrinted?: (line: string, printed: string, ends?: OutputEnds, cwd?: string) => string | undefined;
  /** The ends of an output that is too long to be written whole; undefined for a short one. */
  readonly endsOf?: (printed: { readonly stdout: string; readonly stderr: string }, line: string, cwd: string) => Promise<OutputEnds | undefined>;
  /** Where a line that needs the keyboard ({@link needsKeyboard}) runs. Without it such a line has no input, as every other one. */
  readonly terminal?: PersonsTerminal;
  /** Called when the process is about to run: what had to be asked is answered. */
  readonly onStart?: () => void;
  /** Called with what it prints, as it comes. */
  readonly onText?: (text: string) => void;
  /** The limit for this line, where the person can stop it. Without it the sandbox ends the line after its 30 seconds. A shorter one of a policy holds. */
  readonly timeoutMs?: number;
}

export async function resolveFileMentions(
  prompt: string,
  sandbox: LocalSandbox,
  options: {
    readonly editorSelection?: EditorSelectionMention;
    /** The caller sends {@link ResolveFileMentionsResult.files} along. Without it they are read like any other file. */
    readonly files?: true;
    /** In the chat a long file goes with its start and its end, and a picture with a wrong ending goes too. A script gets what it always got. */
    readonly forPerson?: true;
  } = {}
): Promise<ResolveFileMentionsResult> {
  const mentions = [...prompt.matchAll(MENTION)]
    .map((m) => m.groups?.["quoted"]?.replace(/\\(["\\])/g, "$1") ?? m.groups?.["path"]?.replace(/[?!,;:.)\]]+$/, ""))
    .filter((p): p is string => p !== undefined && p.length > 0);
  if (mentions.length === 0) {
    return { input: prompt, notices: [] };
  }
  const notices: string[] = [];
  const blocks: string[] = [];
  const files: MentionedFile[] = [];
  const seen = new Set<string>();
  const includeDir = (rel: string, entries: readonly string[]): void => {
    const shown = entries.slice(0, DIR_MENTION_MAX_ENTRIES);
    const more = entries.length > DIR_MENTION_MAX_ENTRIES ? `\n... (${entries.length - DIR_MENTION_MAX_ENTRIES} more)` : "";
    blocks.push(`<dir path="${rel}">\n${shown.join("\n")}${more}\n</dir>`);
    notices.push(`  \u21b3 included directory ${rel} (${entries.length} ${entries.length === 1 ? "entry" : "entries"})`);
  };
  for (const rel of mentions) {
    if (seen.has(rel)) {
      continue;
    }
    seen.add(rel);
    if (rel.toLowerCase() === "selection") {
      const editorSelection = options.editorSelection;
      if (editorSelection?.selection) {
        const selectionLines = editorSelection.selection.text.split("\n");
        const shownLines = selectionLines.slice(0, FILE_MENTION_MAX_LINES);
        const endLine = Math.min(
          editorSelection.selection.endLine,
          editorSelection.selection.startLine + shownLines.length - 1
        );
        const relativePath = editorSelection.activeFile
          ? editorSelection.workspaceRoot
            ? path.relative(editorSelection.workspaceRoot, editorSelection.activeFile) || path.basename(editorSelection.activeFile)
            : editorSelection.activeFile
          : "active editor";
        const truncated = selectionLines.length > shownLines.length;
        blocks.push(
          `<selection path="${relativePath}" lines="${editorSelection.selection.startLine}-${endLine}">\n${shownLines.join("\n")}\n</selection>`
        );
        notices.push(
          truncated
            ? `  \u21b3 included editor selection ${relativePath} (truncated to first ${FILE_MENTION_MAX_LINES} lines)`
            : `  \u21b3 included editor selection ${relativePath} (lines ${editorSelection.selection.startLine}-${endLine})`
        );
      } else {
        notices.push(`  \u21b3 could not include @selection: ${editorSelection?.error ?? "no active editor selection"}`);
      }
      continue;
    }
    if (rel.endsWith("/")) {
      try {
        includeDir(rel, await sandbox.listFiles(rel));
      } catch (error) {
        notices.push(`  \u21b3 could not include ${rel}: ${errorDetail(error)}`);
      }
      continue;
    }
    const { path: relPath, range } = parseLineRange(rel);
    const gone = options.forPerson === true ? pastedPictureIsGone(relPath) : undefined;
    if (gone !== undefined) {
      notices.push(`  \u21b3 ${gone}`);
      continue;
    }
    if (options.files === true && attachmentKind(relPath) !== undefined) {
      try {
        const diskPath = attachmentOnDisk(relPath);
        if (typeof sandbox.root === "string") {
          const resolvedDisk = path.isAbsolute(diskPath) ? path.resolve(diskPath) : path.resolve(sandbox.root, diskPath);
          await assertPlainAttachmentFile(
            resolvedDisk,
            relPath,
            attachmentKind(relPath) === "image" ? "image" : "attachment",
            sandbox.root,
          );
        }
        files.push(mentionedFile(relPath, await sandbox.readFileBytes(diskPath, MENTIONED_FILE_READ_BYTES), files, options.forPerson));
      } catch (error) {
        notices.push(`  \u21b3 could not include ${relPath}: ${errorDetail(error)}`);
      }
      continue;
    }
    const kept = filesKeptFrom(sandbox.root), named = path.resolve(sandbox.root, relPath);
    const closedBy = kept?.closedTo === undefined ? (kept?.keeps(named) === true ? "company" : undefined) : kept.closedTo(named);
    if (closedBy !== undefined) {
      notices.push(`  \u21b3 could not include ${relPath}: ${closedBy === "company" ? "your company's settings do" : "your permission profile does"} not let Omega read it`);
      continue;
    }
    try {
      if (options.forPerson === true && range === undefined) {
        const { text, cut } = await givenText(sandbox, relPath);
        blocks.push(`<file path="${relPath}"${cut === undefined ? "" : ` shown="${cut.shown}"`}>\n${text}\n</file>`);
        notices.push(`  \u21b3 ${cut === undefined ? `included ${relPath} (${text.length} B)` : `${relPath} ${cut.said}`}`);
        continue;
      }
      const raw = await sandbox.readFile(relPath);
      // A final newline ends the last line; it does not start another one.
      const lines = (raw.endsWith("\n") ? raw.slice(0, -1) : raw).split("\n");
      if (range !== undefined) {
        const end = Math.min(range.end, lines.length, range.start + FILE_MENTION_MAX_LINES - 1);
        const region = lines.slice(range.start - 1, end);
        blocks.push(`<file path="${relPath}" lines="${range.start}-${end}">\n${region.join("\n")}\n</file>`);
        notices.push(`  \u21b3 included ${relPath} (lines ${range.start}-${end})`);
      } else {
        const truncated = lines.length > FILE_MENTION_MAX_LINES;
        const shown = truncated ? lines.slice(0, FILE_MENTION_MAX_LINES).join("\n") : raw;
        blocks.push(`<file path="${relPath}">\n${shown}\n</file>`);
        notices.push(
          truncated
            ? `  \u21b3 included ${relPath} (truncated to first ${FILE_MENTION_MAX_LINES} lines)`
            : `  \u21b3 included ${relPath} (${raw.length} B)`
        );
      }
    } catch (error) {
      if (isDirectoryError(error)) {
        try {
          includeDir(relPath, await sandbox.listFiles(relPath));
          continue;
        } catch {
          // Fall through to the generic no-leak report.
        }
      }
      if (!isExplicitPathMention(rel) || (isMissingFileError(error) && isPackageOfInstallCommand(rel, prompt))) {
        continue;
      }
      notices.push(`  \u21b3 could not include ${rel}: ${errorDetail(error)}`);
    }
  }
  const attached = files.length === 0 ? {} : { files };
  if (blocks.length === 0) {
    return { input: prompt, notices, ...attached };
  }
  return { input: `${prompt}\n\nReferenced files:\n${blocks.join("\n\n")}`, notices, ...attached };
}

/**
 * The credential words of the frozen free-text policy (local-diagnostics.ts: the assignment, argument and
 * bearer rules). Matched anywhere in a trailing key word, so this is BROADER than those rules: a canonical
 * argv leaf is never masked less than the command view masks the same value.
 */
const CREDENTIAL_CONTEXT_WORD = /api[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?keys?|private[_-]?keys?|client[_-]?secret|credential|bearer/i;
/** Whitespace, quotes, escapes and the `:`/`=` separators the policy allows between a key and its value. */
const KEY_SEPARATOR_UNITS: ReadonlySet<number> = new Set([" ", "\t", "\"", "'", "\\", ":", "="].map((unit) => unit.charCodeAt(0)));
/** Match the frozen masker's non-CR/LF whitespace, including units the POSIX argv planner keeps in a word. */
const POLICY_WHITESPACE_UNIT = /[^\S\r\n]/u;
function keySeparatorUnit(code: number): boolean {
  return KEY_SEPARATOR_UNITS.has(code) || POLICY_WHITESPACE_UNIT.test(String.fromCharCode(code));
}
function keyUnit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45;
}
/** True when `argument` ends in a credential key (after any separators), so the next leaf holds its value. */
function opensCredentialValue(argument: string): boolean {
  let end = argument.length;
  while (end > 0 && keySeparatorUnit(argument.charCodeAt(end - 1))) end--;
  let start = end;
  while (start > 0 && keyUnit(argument.charCodeAt(start - 1))) start--;
  return start < end && CREDENTIAL_CONTEXT_WORD.test(argument.slice(start, end));
}
function onlyKeySeparators(argument: string): boolean {
  for (let index = 0; index < argument.length; index++) {
    if (!keySeparatorUnit(argument.charCodeAt(index))) return false;
  }
  return true;
}
/**
 * Canonical argv leaves in a credential VALUE position of the original argv: after `--api-key`, `token:`,
 * `Bearer`, or a key and a separator-only leaf (`password = V`). The command view masks such a value through
 * its whole-line context; a leaf projected alone has none, so it is force-masked whole. Display-only: the
 * spawned argv, classification and byte domains are unchanged. Linear in the argv length.
 */
function credentialValueLeaves(argv: readonly string[]): readonly boolean[] {
  const opens = argv.map(opensCredentialValue);
  const filler = argv.map(onlyKeySeparators);
  return argv.map((_, index) => index > 0
    && (opens[index - 1] === true || (filler[index - 1] === true && index > 1 && opens[index - 2] === true)));
}

/**
 * The words for the card of a command that the person typed: the same as for one that Omega wants to run. What always asks
 * offers one yes only. A yes for the chat is on none of them: nothing would keep it.
 */
function cardOfTyped(
  root: string | undefined,
  line: string,
  factor: string | undefined,
  git: GitWorkOnCard | undefined
): Pick<ChatConfirmRequest, "yes" | "grants"> {
  const folder = root === undefined ? undefined : openFolder(root);
  if (folder === undefined) return { yes: { typed: true }, grants: [] };
  const kinds = kindsOfLine(folder, line);
  const says = git === undefined ? "" : allSaid(git);
  const always = says !== "" ? says : whyAlwaysAsked(folder, line, factor, kinds);
  const because = always === undefined ? whyAsked(line, factor, kinds) : undefined;
  return {
    yes: {
      typed: true,
      place: nameOfFolder(folder, kinds?.place ?? folder.root),
      ...(always === undefined ? {} : { always }),
      ...(because === undefined ? {} : { because })
    },
    grants: always === undefined ? ["always"] : []
  };
}

/** In-process confirmation only: neither this snapshot nor its display is an execution input. */
function quickShellConfirmation(
  request: ChatConfirmRequest,
  inputCommand: string,
  argv: readonly string[]
): ChatConfirmRequest {
  const raw = { ...request, inputCommand, argv };
  const decisionIdentity = createK1Identity(raw, "shell", "local");
  const fields: K1FieldInput[] = [];
  const sections: K1Section[] = [];
  const sectionLines = new Map<K1Section["slot"], K1Section["lines"][number][]>();
  let nextLine = 0;
  const required: K1Requirement[] = [];
  const byteDomains: K1ByteDomain[] = [];
  const capture = (original: string, path: readonly (string | number)[], forceMask = false): Extract<K1Part, { kind: "field" }> => {
    const fieldId = `f${fields.length}`;
    fields.push({ fieldId, original, source: { kind: "original", path }, role: "text", ...(forceMask ? { forceMask: true } : {}) });
    return { kind: "field", encoding: "text", fieldId, sourceStart: 0, sourceEnd: original.length };
  };
  const line = (slot: K1Section["slot"], part: Extract<K1Part, { kind: "field" }>): void => {
    const lineId = `l${nextLine++}`;
    let lines = sectionLines.get(slot);
    if (lines === undefined) {
      lines = [];
      sectionLines.set(slot, lines);
      sections.push({ slot, lines });
    }
    lines.push({ lineId, tone: "plain", parts: [part] });
    if (part.sourceEnd > 0) required.push({ requirementId: `r${required.length}`, lineIds: [lineId],
      spans: [{ fieldId: part.fieldId, sourceStart: 0, sourceEnd: part.sourceEnd }] });
  };
  const domain = (part: Extract<K1Part, { kind: "field" }>, original: string,
    semanticPath: readonly (string | number)[], kind: K1ByteDomain["kind"]): void => {
    const domainId = `d${byteDomains.length}`, totalBytes = Buffer.byteLength(original);
    // Whole-field atoms are conservative: no partial paint earns a command/argv byte claim.
    byteDomains.push({ domainId, kind, semanticPath, totalBytes, atoms: original.length === 0 ? [] : [{
      domainId, fieldId: part.fieldId, sourceStart: 0, sourceEnd: original.length, byteStart: 0, byteEnd: totalBytes
    }] });
  };
  const command = capture(request.command, ["command"]);
  line("command", command); domain(command, request.command, ["command"], "shell-request-utf8");
  line("risk", capture(request.risk, ["risk"]));
  if (request.factor !== undefined) line("factor", capture(request.factor, ["factor"]));
  // Preserve the pre-parse original independently. It is not the executed command's byte domain.
  capture(inputCommand, ["inputCommand"]);
  const credentialValues = credentialValueLeaves(argv);
  // The frozen masker reports one whole-command redaction atom, not source spans for
  // individual secrets. If argv is not the original space/tab-delimited words, quote
  // removal, escapes or shell planning may have erased the masker's context. Without
  // a source map, no canonical leaf can be proven disjoint from that atom: mask all
  // argv display aliases conservatively. Do not diff or parse the redacted text, and
  // never replace the raw command, inspected/spawned argv or original byte domains.
  const originalWords = request.command.split(/[ \t]+/u);
  const preservesWords = originalWords.length === argv.length
    && argv.every((argument, index) => argument === originalWords[index]);
  const maskTransformedArgv = !preservesWords && k1OriginalRedactions(fields[0]!).length > 0;
  argv.forEach((argument, index) => {
    const part = capture(argument, ["argv", index], maskTransformedArgv || credentialValues[index] === true);
    line("detail", { ...part, encoding: "json-string" });
    domain(part, argument, ["argv", index], "argv-element-utf8");
  });
  const decisionDisplay = buildK1Display(decisionIdentity, {
    fields, sections, required, byteDomains, inheritedHidden: request.hasHiddenControlCharacters === true, problems: []
  }, k1OriginalRedactions);
  return { ...request, decisionIdentity, decisionDisplay,
    ...(decisionDisplay.hasHidden ? { hasHiddenControlCharacters: true } : {}) };
}

export async function handleQuickShell(input: QuickShellInput): Promise<void> {
  const parsed = parseLeadingJson(input.command, input.json);
  const cmd = parsed.command;
  const json = parsed.json;
  if (cmd.length === 0) {
    if (json) {
      writeOut(input.io, formatQuickShellMissingCommandError(input.command));
      return;
    }
    writeQuickShellHelp(input.io);
    return;
  }
  if (cmd === "help") {
    writeQuickShellHelp(input.io, json);
    return;
  }
  // F32 — the line runs the way the model's `terminal_exec` runs it: a plain word list is split with
  // POSIX quoting and spawned directly; a line with shell syntax (`a && b`, `a | b`, `>`, `$VAR`, globs)
  // runs as `bash -lc <line>` — the SAME planner and spawn shape, in the same governed sandbox. It
  // used to split on whitespace and spawn the first word, so `! ls && git status` ran `ls` with `&&`
  // as a file name.
  let spawn: { readonly argv: readonly string[]; readonly shell: boolean };
  try {
    spawn = quickShellSpawn(cmd, input.sandbox);
  } catch (error) {
    input.onNoResult?.("refused");
    writeQuickShellBlocked(input.io, cmd, error instanceof Error ? error.message : String(error), json);
    return;
  }
  const forbidden = await refusedByCompany("shell", { command: cmd, cwd: input.folder?.now ?? "." }, input.sandbox.root); // whoever types it
  if (forbidden !== undefined) {
    input.onNoResult?.("refused");
    writeQuickShellBlocked(input.io, cmd, forbidden, json);
    return;
  }
  const program = spawn.argv[0];
  if (program === undefined) {
    return;
  }
  const args = spawn.argv.slice(1);
  const folder = json ? undefined : input.folder;
  const target = /^cd\s+(~\S*)$/u.exec(cmd)?.[1];
  if (folder !== undefined && ((program === "cd" && !spawn.shell) || target !== undefined)) {
    const { moved, said } = folder.go(target === undefined ? args : [target]);
    if (!moved) input.onNoResult?.("command failed");
    writeOut(input.io, `\n  ${moved ? "" : "\u26a0 "}${said}\n`);
    return;
  }
  const gone = folder?.gone();
  if (gone !== undefined) {
    input.onNoResult?.("command failed");
    writeOut(input.io, `\n  \u26a0 ${gone}\n`);
    return;
  }
  const cwd = folder?.now ?? ".";
  const line = folder?.withPlace(cmd) ?? cmd; // the same for whoever stands in the open folder
  // It is looked at and asked about as it was typed. Only its run has the terminal in the place of the pipes, in the same sandbox.
  const own = json || input.terminal === undefined || !needsKeyboard(cmd) ? undefined : input.terminal.device();
  const device = own !== undefined && /^\/dev\/[\w./-]+$/u.test(own) ? own : undefined; // it goes into the line
  const [ranProgram, ...ranArgs] = device === undefined ? [program, ...args] : quickShellSpawn(`{ ${cmd}\n} <${device} >${device} 2>&1`, input.sandbox).argv as [string, ...string[]];
  // The sandbox's own verdict BEFORE any prompt: its shell-line guard checks every program the line
  // starts (after `&&` `;` `|`, in `$(…)`, through `env`/`xargs`/`find -exec`…) against the denylist
  // and every word and redirect target, after expansion, against the protected paths. A refusal is
  // final — no answer to a prompt could make the sandbox run it — so it is reported, never asked.
  const inspection = typeof (input.sandbox as Partial<LocalSandbox>).inspectCommand === "function"
    ? await input.sandbox.inspectCommand({ command: program, args, cwd, ...(input.signal !== undefined ? { signal: input.signal } : {}) })
    : undefined;
  const refusal = inspection?.refusal ?? unfinishedLineRefusal(inspection, input.io);
  if (refusal !== undefined) {
    input.onNoResult?.("refused");
    writeQuickShellBlocked(input.io, cmd, refusal, json);
    return;
  }
  // The classifier and the safety net are whole-string scans, so a destructive shape in ANY segment
  // of the line (after `&&`, `;`, `|`) is graded — never just the first command.
  const isConfined = chatShellConfined(input.sandbox), assessment = rateLineWhereItRuns(isConfined, () => classifyOmegaCommandRisk(line));
  // `!cmd` is the operator's own action: moderate commands (a fetch, a package install) auto-run as
  // they always have; high/critical ones, every safety-net escalation, and anything the sandbox could
  // not check in advance (`$(…)`, `eval`, an unknown `$VAR` — `unresolvable_*`) go to `confirm`,
  // exactly as a risky `!` line always has.
  const autoApprovable = assessment.level === "low" || assessment.level === "moderate";
  // `rm` under kernel confinement (`confined_file_delete`) is asked EVERY time — your own `!` line too —
  // named as itself on the card and once-or-deny: no session grant or saved rule answers it.
  const confinedDelete = inspection?.unresolved.find((entry) => entry.factor === "confined_file_delete");
  const unfinished = unfinishedLine(inspection); // a line the sandbox could not check to its end: asked every time, too
  const escalation = unfinished !== undefined ? UNFINISHED_LINE_FACTOR : autoApprovable
    ? confinedDelete?.factor ?? rateLineWhereItRuns(isConfined, () => input.escalation(line, spawn.shell)) ?? readGitWork(inspection).others[0]?.factor // git commands that change the repository: the person typed them
      // A zsh line outside the subset both shells read the same way is asked about even when the
      // sandbox has no line guard to report it.
      ?? (zshCommandLineDivergence(spawn.argv) !== undefined ? "unresolvable_shell_construct" : undefined)
    : undefined;
  const isAskedAnyway = autoApprovable && escalation === undefined && input.askFactor !== undefined;
  if (!autoApprovable || escalation !== undefined || isAskedAnyway) {
    // Esc while the line was being inspected: never put a cancelled line to the operator as a question.
    if (input.signal?.aborted === true) {
      input.onNoResult?.("cancelled");
      writeOut(input.io, json ? `${JSON.stringify({ bash: cmd, cancelled: true })}\n` : "\n  \u26a0 cancelled: not run.\n");
      return;
    }
    const level: OmegaCommandRiskLevel = escalation !== undefined ? "high" : assessment.level;
    const factor = escalation ?? (isAskedAnyway ? input.askFactor : assessment.factors[0]);
    let approved = false;
    const sayYes = unfinished === undefined ? undefined : yesToUnfinishedLine(input.sandbox, { command: ranProgram, args: ranArgs, cwd }, input.io);
    try {
      const request = quickShellConfirmation({
        command: line,
        risk: level,
        ...(factor !== undefined ? { factor } : {}),
        ...cardOfTyped(sandboxScopeFromSandbox(input.sandbox), line, factor, readGitWork(inspection).git),
        ...(confinedDelete !== undefined || unfinished !== undefined || isAskedAnyway ? { grants: [] } : {})
      }, input.command, spawn.argv);
      // Physical review/legend receipts belong to the confirmation consumer. A failed producer
      // can never turn an injected positive answer into execution; no raw-display fallback.
      approved = (await input.confirm(request)) === true && request.decisionDisplay?.status === "complete";
    } catch {
      // Projection/snapshot/confirmation failures use the existing decline path, without raw diagnostics.
    }
    if (!approved) {
      input.onNoResult?.("declined");
      if (!json) {
        writeOut(input.io, `\n  \u26a0 declined: ${level}-risk command not run.\n`);
      }
      return;
    }
    sayYes?.();
  }
  // A person typed the line at the terminal of this chat, in a folder they trust, so the files outside that it names are open for this run,
  // as after a yes on a card. Not for a line of a pipe, a script or another place that hands lines in.
  const { io } = input, isTyped = io.nobodyAnswers !== true && io.oneShot !== true && !json && (io.personTyped === true || input.isTty === true);
  const opens = isTyped && directoryTrustAllowsRelaxations({ workspaceRoot: sandboxScopeFromSandbox(input.sandbox) ?? ".", env: io.env ?? process.env }) ? filesToOpen(cmd, undefined, input.sandbox) : undefined;
  if (opens !== undefined) openForNextRun(input.sandbox, { command: ranProgram, args: ranArgs, cwd: "." }, opens);
  const activity = createChatActivityIndicator({
    io: input.io,
    enabled: !json && input.isTty === true,
    label: `running ${withoutPasted(cmd, "••••••")}`,
    hint: "sandboxed"
  });
  activity.start();
  const keptBefore = keptWithTyped(line, input.io.env), aboutMemory: string[] = [];
  try {
    input.onStart?.();
    const { onText } = input, startedAt = Date.now();
    const run = (more?: Readonly<Record<string, string>>) => input.sandbox.run({
      command: ranProgram,
      args: ranArgs,
      cwd, ...(more === undefined ? {} : { env: more }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(onText === undefined ? {} : { onStdoutChunk: (chunk: string) => onText(chunk), onStderrChunk: (chunk: string) => onText(chunk) }),
      ...(input.signal !== undefined ? { signal: input.signal } : {})
    });
    const env = io.env ?? process.env, folderOfLine = path.resolve(sandboxScopeFromSandbox(input.sandbox) ?? process.cwd(), cwd);
    const result = isTyped && isMemoryCommand(spawn) && !isChatInsideOmega(env)
      ? await (await import("./typed-memory-line.js")).runTypedMemoryLine({ folder: folderOfLine, words: args, env, say: (said) => aboutMemory.push(said) }, run) : device === undefined ? await run() : await input.terminal!.give(() => run());
    activity.stop(); const notWell = howItEnded(result); if (notWell !== undefined) input.onEnd?.(notWell);
    const keptFiles = keptWithTyped(line, input.io.env) ?? keptBefore;
    if (json) {
      writeBesideReceipt(input.io, outputBesideReceipt(cmd, result));
      writeOut(input.io, `${JSON.stringify({ bash: cmd, exitCode: result.exitCode, timedOut: result.timedOut, ...(result.signal !== undefined ? { signal: result.signal } : {}), ...(result.cancelled === true ? { cancelled: true } : {}) })}\n`);
      return;
    }
    const ends = await input.endsOf?.({ stdout: result.stdout ?? "", stderr: result.stderr ?? "" }, line, cwd);
    writeOut(input.io, `\n  \u250c\u2500 !${cwd === "." ? "" : ` ${cwd}`} $ ${withoutPasted(cmd, "••••••")}\n`);
    // Bounded, with progress frames resolved, before the terminal text is made safe.
    const shown = (text: string | undefined): string => withoutPasted(sanitizeExternalTerminalText(quickShellDisplayText((text ?? "").replace(/\n$/, ""))), "••••••");
    const byOthers = (text: string): string => input.isTty === true ? notThePerson(input.io, text) : text;
    const out = ends === undefined ? shown(result.stdout) : withoutPasted([...ends.top, ends.gap, ...ends.end].join("\n"), "••••••");
    const err = ends === undefined ? shown(result.stderr) : "";
    if (out.length > 0) {
      writeOut(input.io, `  \u2502 ${byOthers(out).split("\n").join("\n  \u2502 ")}\n`);
    }
    if (err.length > 0) {
      writeOut(input.io, `  \u2502 ${byOthers(err).split("\n").join("\n  \u2502 ")}\n`);
    }
    const ended = result.timedOut === true ? `Omega ended it after ${Math.round((Date.now() - startedAt) / 1_000)} s` : shellTerminationLabel(result);
    const termination = ended === undefined ? "" : ` (${ended})`;
    writeOut(input.io, `  \u2502 \u21b3 exit ${result.exitCode}${termination}\n  \u2514\u2500\n`);
    const goesAlong = input.onPrinted?.(line, [out, err, `exit ${result.exitCode}${termination}`].filter((part) => part !== "").join("\n"), ends, cwd);
    if (ends !== undefined) await new Promise((resolve) => setImmediate(resolve)); // the keys come first, then the chat draws it
    if (goesAlong !== undefined) writeOut(input.io, `  ${goesAlong}\n`);
    const nextRuns = spawn.shell ? folder?.afterCd(cmd) : undefined;
    if (nextRuns !== undefined) writeOut(input.io, `  ${nextRuns}\n`);
    for (const said of [...aboutMemory, ...(keptFiles === undefined ? [] : [keptFiles])]) writeOut(input.io, `  ${said}\n`);
  } catch (error) {
    activity.stop();
    if (!json) for (const said of [...aboutMemory, ...(keptBefore === undefined ? [] : [keptBefore])]) writeOut(input.io, `\n  ${said}\n`);
    const detail = error instanceof Error ? error.message : String(error);
    // Stopped while the sandbox got ready or looked at the files afterwards. Whether the command had begun is not known here.
    // "Stop it" on the row of a command ends the run by a signal of its own.
    const isStopped = input.signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
    if (isStopped && !detail.startsWith("Sandbox ")) {
      input.onEnd?.("stopped");
      writeOut(input.io, json ? `${JSON.stringify({ bash: cmd, cancelled: true })}\n` : `\n  \u250c\u2500 !${cwd === "." ? "" : ` ${cwd}`} $ ${cmd}\n  \u2502 \u21b3 stopped\n  \u2514\u2500\n`);
      return;
    }
    // The sandbox's own refusals begin with its name; anything else is a run that broke off.
    input.onNoResult?.(detail.startsWith("Sandbox ") ? "refused" : "command failed");
    writeQuickShellBlocked(input.io, cmd, detail, json);
  }
}

/**
 * Commands that need the keyboard, as their words begin, and the arguments with which they do not. What such a program prints does not stay in
 * the chat, so one that only prints is in no row. `(?= |$)` stands for the end of a word.
 */
const NEEDS_KEYBOARD: readonly (readonly [needs: RegExp, not?: RegExp])[] = [
  [/^(?:n?vim?|view|nano|pico|emacs|micro|helix|hx|joe|mcedit|mc|ranger|nnn|ncdu|lazygit|gitui|tig|htop|btop|watch|dialog|whiptail|passwd|read|select)(?= |$)/u, / (?:--?batch|-[eE]s)(?= |$)/u],
  [/^(?:less|more|most|man|fzf)(?= |$)/u, / (?:-f|--filter)(?==| |$)/u],
  [/^(?:top|glances)(?= |$)/u, / (?:-b\S*|-l\S*|--stdout)(?= |$)/u],
  [/^(?:tmux|screen)(?: (?:a|at|attach|attach-session|new|new-session|-r|-S)(?= |$).*)?$/u, / -d(?= |$)/u],
  // Without a command for the other computer.
  [/^(?:ssh|sftp|ftp|telnet|mosh)(?: -(?:[bcDEeFIiJLlmOopQRSWw] \S+|\S+))* [^-\s]\S*$/u],
  [/^ssh (?:.* )?-t+(?= |$)/u],
  [/^ssh-keygen(?= |$)/u, / -(?:N|l|y|F|R|H)(?= |$)/u],
  [/^ssh-add(?= |$)/u, / -[lLdDxX](?= |$)/u],
  // Given nothing to run they talk with the person.
  [/^(?:python[\d.]*|ipython|node|deno|bun|irb|ghci|julia|scala|iex|lua|R|bash|zsh|sh|fish|bc)$/u],
  [/^(?:psql|mysql|mariadb|mongosh|redis-cli|sqlite3)(?: (?:-[hpUudnP] ?\S+|-p|-W|--(?:host|port|user|username|dbname|database|password)\S*|[^-\s]\S*))*$/u, /^(?:sqlite3|redis-cli) .*\S \S/u],
  [/^git (?:-[Cc] \S+ |--?\S+ )*commit(?!.* (?:-[a-z]*[mFC]\S*|--(?:message|file|no-edit|reuse-message|fixup|dry-run)(?:=\S*)?)(?: |$))(?= |$)/u],
  [/^git (?:-[Cc] \S+ |--?\S+ )*rebase .*(?:-i|--interactive)(?= |$)/u],
  [/^git (?:-[Cc] \S+ |--?\S+ )*(?:add|checkout|reset|restore|stash) (?:.* )?(?:-p|-i|--patch|--interactive)(?= |$)/u],
  [/^git (?:-[Cc] \S+ |--?\S+ )*(?:mergetool|difftool)(?= |$)/u, / (?:-y|--no-prompt)(?= |$)/u],
  [/^(?:npm|pnpm|yarn|bun) (?:init|create|login|adduser)(?= |$)/u, / (?:-y|--yes)(?= |$)/u],
  [/^(?:npx|bunx|pnpm dlx|yarn dlx) (?:-\S+ )*create-/u, / --(?:yes|defaults?)(?= |$)/u],
  [/^gh auth login(?= |$)/u, / --with-token(?= |$)/u],
  [/^(?:docker|podman|kubectl) (?:.* )?(?:run|exec) (?:.* )?(?:-it|-ti|-i -t|-t -i)(?= |$)/u],
  [/^crontab -e(?= |$)/u],
];

/**
 * Whether a line starts a program that needs the keyboard, or one that is known to ask something: it gets the terminal until it ends. One
 * that is not known here runs without input, as before: that a program waits for an answer can not be seen from outside.
 */
export function needsKeyboard(line: string): boolean {
  return commandsIn(line).some(({ words, readsPipe }) => {
    const whole = words.slice(words.findIndex((word) => !/^(?:[A-Za-z_]\w*=.*|env|command|exec|time)$/u.test(word))).join(" ").replace(/^\S*\//u, "");
    if (/ (?:--version|--help|\d?<|1?>)/u.test(whole)) return false;
    // Behind a pipe only a pager, or a list to choose from, still reads the keys.
    if (readsPipe && !/^(?:less|more|most|fzf)(?= |$)/u.test(whole)) return false;
    return NEEDS_KEYBOARD.some(([needs, not]) => needs.test(whole) && not?.test(whole) !== true);
  });
}

/** The commands of a line that do not write into a pipe, word by word. What stands in quotes is one word. */
function commandsIn(line: string): { readonly words: string[]; readonly readsPipe: boolean }[] {
  const commands: { readonly words: string[]; readonly readsPipe: boolean }[] = [{ words: [], readsPipe: false }];
  let word: string | undefined;
  let quote = "";
  const endWord = (): void => {
    if (word !== undefined) commands.at(-1)!.words.push(word);
    word = undefined;
  };
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at]!;
    if (quote !== "") {
      if (char === quote) quote = "";
      else word = `${word ?? ""}${char === "\\" && quote === '"' ? (line[(at += 1)] ?? "") : char}`;
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (char === "\\") word = `${word ?? ""}${line[(at += 1)] ?? ""}`;
    else if (char === "#" && word === undefined) break;
    else if (/[;&|\n]/u.test(char)) {
      endWord();
      const isPipe = char === "|" && line[at + 1] !== "|" && line[at - 1] !== "|";
      if (isPipe) commands.pop();
      commands.push({ words: [], readsPipe: isPipe });
    } else if (/\s/u.test(char)) endWord();
    else word = `${word ?? ""}${char}`;
  }
  endWord();
  return commands.filter(({ words }) => words.length > 0);
}

/** Undefined when the line ended well. */
function howItEnded(result: Pick<SandboxCommandResult, "exitCode" | "cancelled" | "timedOut" | "signal">): string | undefined {
  if (result.cancelled === true) return "stopped";
  return shellTerminationLabel(result) ?? (result.exitCode === 0 ? undefined : `exit ${result.exitCode}`);
}

/** The most characters of each stream shown beside a JSON receipt: the end, where a failure gives its reason. */
const RECEIPT_OUTPUT_CHARS = 4_000;

/** What the command printed, as the person's own lines beside its JSON receipt; "" when it printed nothing. */
function outputBesideReceipt(cmd: string, result: { readonly stdout?: string; readonly stderr?: string }): string {
  const lines = [result.stdout, result.stderr].flatMap((stream) => {
    const text = maskEchoedValue((stream ?? "").replace(/\n$/, ""));
    if (text.length === 0) return [];
    const shown = text.length > RECEIPT_OUTPUT_CHARS
      ? `... (the last ${RECEIPT_OUTPUT_CHARS} of ${text.length} characters)\n${text.slice(-RECEIPT_OUTPUT_CHARS)}`
      : text;
    return shown.split("\n").map((line) => `  \u2502 ${line}\n`);
  });
  return lines.length === 0 ? "" : `  ! $ ${maskEchoedValue(cmd)}\n${lines.join("")}`;
}

/**
 * Text for a person in a JSON session. It goes to stderr, so stdout keeps one record a line for the script that reads
 * it. In the full-screen chat, where both would be the terminal, it is part of the command's output on screen.
 */
function writeBesideReceipt(io: ChatCommandIo, text: string): void {
  if (io.personTyped === true) writeOut(io, text);
  else if (text.length > 0) (io.stderr ?? process.stderr).write(text);
}

function writeQuickShellBlocked(io: ChatCommandIo, cmd: string, detail: string, json: boolean): void {
  if (json) {
    writeOut(io, `${JSON.stringify({ bash: cmd, blocked: detail.slice(0, 200) })}\n`);
  } else {
    writeOut(io, `\n  \u26a0 ${noCommandRunsHere(detail, io.env)?.join("\n    ") ?? refusedOwnGitLine(detail) ?? detail}\n`);
  }
}

function writeQuickShellHelp(io: ChatCommandIo, json = false): void {
  (json ? writeBesideReceipt : writeOut)(
    io,
    "\n  !<command> runs a shell command line in the sandbox. Pipes, &&, ||, ;, redirects, globs and $VARS work.\n" +
      "  e.g.  !ls -la  .  !git status  .  !npm test 2>&1 | tail\n  What it printed goes to the model with your next message; a line that names a file with keys stays with you.\n  To look at something without that, use another terminal, or /new before the next message.\n" +
      "  Before anything runs, every program in the line (after && ; |, inside $(...), through env/xargs/find -exec)\n" +
      "  is checked against the sandbox denylist (sudo, dd, ...; rm: see below) and every path against the protected paths\n" +
      "  (.env, .git, .ssh, secrets, .omega), after quotes, $VARS, ~ and globs are expanded - a glob that could\n" +
      "  match one counts (`ls *` where secrets/ exists). A hit refuses the whole line - no prompt can approve it.\n" +
      "  $VARS the sandbox passes (PATH, HOME, TMPDIR) and literal `x=5` assignments are followed. These ask first:\n" +
      "  high-risk lines, $(...), `...`, <(...), eval, source/., bash -c, trap, read, a $VAR the sandbox does not pass\n" +
      "  ($USER, $CI, $SHELL), and a quoted pattern under a protected path ('.git/*', except find -not -path/--exclude).\n" +
      "  git options that start a program ask too: git -c, --upload-pack, push --receive-pack, rebase --exec, grep -O,\n" +
      "  submodule foreach, bisect run, a `git config` write of alias.*/core.pager/filter.*/credential.helper..., and\n" +
      "  EDITOR=, VISUAL=, PAGER=, GIT_*= on any command. Plain git status/diff/log/show/branch/-C/--no-pager run as usual.\n" +
      "  That is a check of the LINE. Where the shell is kernel-confined (macOS seatbelt, the default there) the kernel\n" +
      "  also refuses, whatever program asks: reading or writing .ssh, writing .env/secrets/.git/.omega, renaming the\n" +
      "  workspace root, running sudo/shutdown/reboot/mkfs. .env and secrets/ stay readable to the programs your\n" +
      "  toolchain starts (vite, vitest, dotenv). The line check refuses only a command that NAMES them: one that\n" +
      "  reads the tree without naming them (grep -r ., rg -uu, find -exec, tar, cp -R, a script or test the agent\n" +
      "  wrote) reads them and can print them, and runs without asking when it rates low. A python3 -c or node -e\n" +
      "  you approve can read them too.\n" +
      "  A tree walk (grep -r, rg, find, du) over an unreadable secret (.ssh) prints 'Operation not permitted' and exits\n" +
      "  non-zero for that path. rm and dd are left to the line check (builds run rm -rf dist). Where there is no\n" +
      "  mechanism (Linux today, or OMEGA_SHELL_CONFINEMENT=off) only the line check applies. /sandbox shows which.\n" +
      "  rm: where the shell IS kernel-confined, a line that runs rm (or find -delete, xargs rm) is ASKED every time -\n" +
      "  high risk, once or deny, the card opens on deny, no session or saved rule covers it. Writes stay in the\n" +
      "  workspace and .git is write-protected, so committed work can be restored; untracked or uncommitted files\n" +
      "  rm deletes cannot. Where the shell is not kernel-confined, rm is refused.\n" +
      "  Moderate ones (curl, installs, git reset --hard) run without asking - the agent's own commands ask.\n"
  );
}

function formatQuickShellMissingCommandError(command: string): string {
  const input = `!${command}`.trim();
  const args = command.trim();
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input,
    token: "!",
    reason: "missing-arguments",
    ...(args.length > 0 ? { args } : {}),
    detail: "missing shell command",
    valid: QUICK_SHELL_VALID,
    examples: QUICK_SHELL_EXAMPLES,
    next: {
      help: "!help",
      related: "/run --json"
    }
  };
  return `${JSON.stringify({ commandError: error })}\n`;
}

function parseLeadingJson(command: string, sessionJson: boolean): { readonly command: string; readonly json: boolean } {
  const trimmed = command.trim();
  if (trimmed === "--json") {
    return { command: "", json: true };
  }
  if (trimmed.startsWith("--json ")) {
    return { command: trimmed.slice("--json".length).trim(), json: true };
  }
  return { command: trimmed, json: sessionJson };
}

function parseLineRange(rel: string): { readonly path: string; readonly range?: { readonly start: number; readonly end: number } } {
  const match = /^(.*?)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)$/i.exec(rel);
  if (match === null) {
    return { path: rel };
  }
  const start = Number(match[2] ?? match[4]);
  const end = Number(match[3] ?? match[5] ?? start);
  if (start < 1 || end < start) {
    return { path: rel };
  }
  return { path: match[1]!, range: { start, end } };
}

function isDirectoryError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  if (code === "EISDIR") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\bEISDIR\b|illegal operation on a directory|is a directory/i.test(message);
}

function isExplicitPathMention(value: string): boolean {
  return value.startsWith(".") || value.includes("/") || value.includes("\\") || value.includes(".") || /:\d/u.test(value);
}

/**
 * What a `!` line spawns. Every host uses `terminal_exec`'s own planner and spawn shape
 * (`planTerminalExecCommand` + `terminalExecSpawnArgv`), so a quick-shell line and the same line sent
 * by the model reach the sandbox as the same process. On Windows a line with `&&` or a pipe runs in
 * the bash of Git, and every other line is split by the native rules, without a shell.
 */
/** `omega memory …` itself: no script or longer line that also starts it, and no program of that name in the project. */
const isMemoryCommand = ({ argv: [program = "", family], shell }: ReturnType<typeof quickShellSpawn>): boolean =>
  !shell && family === "memory" && program.replace(/\.(?:exe|cmd)$/iu, "") === "omega";

function quickShellSpawn(line: string, sandbox: LocalSandbox): { readonly argv: readonly string[]; readonly shell: boolean } {
  const plan = planTerminalExecCommand(line);
  const shell = plan.kind === "shell"
    ? shellExecutableForSandbox(
      resolveShellForTarget({}, shellResolutionTarget(sandbox)),
      shellResolutionTarget(sandbox)
    )
    : undefined;
  return {
    argv: terminalExecSpawnArgv(plan, shell),
    shell: plan.kind === "shell"
  };
}

function errorDetail(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 100);
}

/** Whether the read failed because nothing is there. */
function isMissingFileError(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "ENOENT" || /\bENOENT\b|No such file or directory/i.test(errorDetail(error));
}

/** The package a run command starts comes right after it, with only flags in between: `npx -y @scope/name`. */
const PACKAGE_RUN_BEFORE = /(?:^|[\s"'`])(?:npx|bunx|(?:pnpm|yarn)\s+dlx|npm\s+exec|(?:npm|pnpm|yarn|bun)\s+x)\s+(?:-\S*\s+)*$/iu;
/** An install command takes several packages: `npm i -D typescript @scope/name`. A small word between them ends the list. */
const PACKAGE_INSTALL_BEFORE =
  /(?:^|[\s"'`])(?:npm|pnpm|yarn|bun)\s+(?:global\s+)?(?:-\S+\s+)*(?:i|install|add)\s+(?:(?:-\S+|(?!(?:and|at|for|from|in|of|on|see|the|to|with)\s)@?\w(?:[\w./~^@-]*\w)?)\s+)*$/iu;

/**
 * Whether `@scope/name` is what an install or run command on the same line names, so not a file to include. In doubt it
 * is not: `npm test fails, look at @src/none.ts` must still say that the file was not sent.
 */
function isPackageOfInstallCommand(rel: string, prompt: string): boolean {
  if (!/^[a-z0-9~-][\w.~-]*\/[a-z0-9~-][\w.~-]*["'`]?$/iu.test(rel) || /\.[a-z]\w{0,4}["'`]?$/iu.test(rel)) return false;
  return prompt.split("\n").some((line) => {
    const at = line.indexOf(`@${rel}`);
    const before = line.slice(Math.max(0, at - 400), Math.max(0, at));
    return PACKAGE_RUN_BEFORE.test(before) || PACKAGE_INSTALL_BEFORE.test(before);
  });
}

/** What to type in the chat instead of one of Omega's shell commands. */
const CHAT_FORM_OF_SHELL_COMMAND: Readonly<Record<string, string>> = {
  chat: "/resume to open an earlier chat", login: "/login", setup: "/login", mcp: "/mcp",
  model: "/model", models: "/models", doctor: "/doctor", config: "/config", sessions: "/sessions"
};

/**
 * One line for a chat message that is really a shell command (`omega mcp add …`), or undefined. The message is still
 * sent as typed. A question about Omega ("omega login fails, why?") is no command, so only `mcp` may carry plain words.
 */
export function shellCommandTypedInChatNotice(text: string): string | undefined {
  const [, command = "", rest = ""] = /^(?:npx\s+(?:-y\s+)?)?omega\s+([a-z]+)([^\n]*)$/u.exec(text.trim()) ?? [];
  if (!Object.hasOwn(CHAT_FORM_OF_SHELL_COMMAND, command)) return undefined;
  if (!(command === "mcp" ? /^(?:\s+(?:add|list|remove|get|enable|disable|test)\b.*)?$/u : /^(?:\s+-.*|\s+[a-z0-9-]+)?$/u).test(rest)) return undefined;
  const shellOnly = command === "mcp" ? /^\s+(remove|test)\b/u.exec(rest)?.[1] : undefined;
  if (shellOnly !== undefined) return `that is a command for your shell — leave the chat first, or run it in another terminal`;
  const mcpVerb = command === "mcp" ? /^\s+(add|list|get|enable|disable)\b/u.exec(rest)?.[1] : undefined;
  const chatForm = `${CHAT_FORM_OF_SHELL_COMMAND[command]}${mcpVerb === undefined ? "" : ` ${mcpVerb}${mcpVerb === "list" ? "" : " …"}`}`;
  return `that is a command for your shell — here, type ${chatForm}`;
}
import { refusedOwnGitLine } from "./own-folder-refusal.js"; import { noCommandRunsHere } from "./sandbox-policy.js"; import { filesKeptFrom } from "./managed-settings.js"; import { refusedByCompany } from "./tool-rules-in-force.js";
