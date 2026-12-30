import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { laidOutLine, printableName } from "../consent-text.js";
import { shownName, sidesOf } from "./edit-history-recorder.js";
import { describeEditStep, type EditStep, stepEditHistory } from "./edit-history-step.js";
import type { PassedMessages } from "./passed-messages.js";
import { UNDO_LEFT, UNDO_PLAN_CHANGED, isSameUndoPlan, notesOnCommands, notesOnPassed, onOneLine, planUndo, type UndoPlan } from "./undo-plan.js";
import { forceHint, keptCopyNote } from "./edit-undo-copy.js";
import { CHAT_EMPTY_STATE_RECEIPTS, CHAT_UNDO_AFTER_RESUME_RECEIPT } from "./empty-state-next-steps.js";
import type { ChatCommandIo, ChatEditDelta, ChatEditReply } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export interface EditHistorySlashCommandsInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly undoStack: ChatEditDelta[];
  readonly redoStack: ChatEditDelta[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** True while the live session was restored from disk: its earlier edits are not on these stacks. */
  readonly resumedSession?: () => boolean;
  /** The newest message of the person. */
  readonly getLastMessage?: () => ChatEditReply | undefined;
  /** All of them, and what the person was told of. */
  readonly passedMessages?: PassedMessages;
  /**
   * Shows a question to the person at the terminal and gives back the line they send, or undefined when none comes. With
   * it, /undo and /redo go by whole messages. Absent for a script, which gets one change at a time and the same receipts as before.
   */
  readonly ask?: (question: string) => Promise<string | undefined>; /** What /undo took back, or /redo brought back. */ readonly onStep?: (command: "undo" | "redo", step: EditStep) => void;
  /**
   * Re-applies the workspace state a `/rewind --files|--both` restore overwrote or deleted.
   * Used by `/redo` when the edit redo stack is empty.
   */
  readonly redoRewindRestore?: () => Promise<{ readonly restored: boolean; readonly paths?: readonly string[]; readonly error?: string }>;
}

export function createEditHistorySlashCommands<Ctx>(input: EditHistorySlashCommandsInput): readonly ChatSlashCommand<Ctx>[] {
  return [
    createUndoSlashCommand(input),
    createRedoSlashCommand(input)
  ];
}

function createUndoSlashCommand<Ctx>(input: EditHistorySlashCommandsInput): ChatSlashCommand<Ctx> {
  return {
    name: "/undo",
    summary: "undo the file changes from the last reply",
    source: "builtin",
    match: (line) => slashToken(line) === "/undo",
    run: async (line) => {
      const parsed = parseJsonOnlyEditHistoryArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatEditHistoryArgumentError(line, "/undo", parsed.args, parsed.json));
        return;
      }
      if (input.ask !== undefined && !parsed.json) {
        writeOut(input.io, await undoMessage(input, input.ask, parsed.force));
        return;
      }
      const workflow = editHistoryWorkflow(input);
      const receipt = stepReceipt("undo", input, parsed, workflow);
      writeOut(input.io, receipt ?? formatEditHistoryNothingReceipt("undo", parsed.json, workflow, input.resumedSession?.() === true));
    }
  };
}

function createRedoSlashCommand<Ctx>(input: EditHistorySlashCommandsInput): ChatSlashCommand<Ctx> {
  return {
    name: "/redo",
    summary: "re-apply the most recently undone edit",
    source: "builtin",
    match: (line) => slashToken(line) === "/redo",
    run: async (line) => {
      const parsed = parseJsonOnlyEditHistoryArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatEditHistoryArgumentError(line, "/redo", parsed.args, parsed.json));
        return;
      }
      const workflow = editHistoryWorkflow(input);
      const receipt = input.ask !== undefined && !parsed.json
        ? messageReceipt("redo", input, parsed.force)
        : stepReceipt("redo", input, parsed, workflow);
      if (receipt !== undefined) {
        writeOut(input.io, receipt);
        return;
      }
      if (input.redoRewindRestore !== undefined) {
        let redone: Awaited<ReturnType<NonNullable<EditHistorySlashCommandsInput["redoRewindRestore"]>>>;
        try {
          redone = await input.redoRewindRestore();
        } catch (error) {
          redone = { restored: false, error: error instanceof Error ? error.message : String(error) };
        }
        if (redone.restored) {
          const label = redone.paths !== undefined && redone.paths.length > 0
            ? redone.paths.join(", ")
            : "files restored by /rewind";
          writeOut(input.io, formatEditHistorySuccessReceipt("redo", [{ path: label, action: "reapplied" }], parsed.json, workflow));
          return;
        }
        if (redone.error !== undefined) {
          writeOut(input.io, formatEditHistoryFailedReceipt("redo", "files restored by /rewind", redone.error.slice(0, 100), parsed.json, workflow));
          return;
        }
      }
      writeOut(input.io, formatEditHistoryNothingReceipt("redo", parsed.json, workflow));
    }
  };
}

/** /undo for a person: all file changes of a message, after a question when more than one file is about to change. */
async function undoMessage(
  input: EditHistorySlashCommandsInput,
  ask: NonNullable<EditHistorySlashCommandsInput["ask"]>,
  force: boolean
): Promise<string> {
  const planNow = (): UndoPlan | undefined => planUndo(input, { workspaceRoot: input.workspaceRoot, ...messagesOf(input) });
  const plan = force ? undefined : planNow();
  let anyway = force;
  if (plan?.asks === true) {
    const answer = (await ask(undoQuestionOnLine(plan)))?.trim();
    anyway = answer === "2" && plan.anyway !== undefined;
    if (!anyway && !(plan.takes && answer !== undefined && /^(?:1|y|yes)?$/iu.test(answer))) {
      const isMessage = answer !== undefined && !/^(?:[012]|y|yes|n|no)?$/iu.test(answer);
      return `\n  ${UNDO_LEFT}${isMessage ? " What you typed was read as a no. If it was a message, send it again." : ""}\n`;
    }
    if (!isSameUndoPlan(plan, planNow())) return `\n  ${UNDO_PLAN_CHANGED}\n`;
  }
  return messageReceipt("undo", input, anyway, plan?.asks === true) ?? formatEditHistoryNothingReceipt("undo", false, undefined, input.resumedSession?.() === true);
}

/** The newest message, and those that the person was not told of yet. */
function messagesOf({ getLastMessage, passedMessages }: EditHistorySlashCommandsInput): Pick<Parameters<typeof planUndo>[1], "lastMessage" | "replies"> {
  const lastMessage = getLastMessage?.();
  return { lastMessage, replies: passedMessages?.untold ?? (lastMessage === undefined ? [] : [lastMessage]) };
}

function undoQuestionOnLine({ question, notes, takes, anyway }: UndoPlan): string {
  const answers = [
    ...(takes ? ["Enter yes"] : []),
    ...(anyway !== undefined ? [`2 ${anyway}`] : []),
    "n no"
  ];
  // The chat draws its input line over the row the cursor stands on, so the answers end their row.
  return ["", `  ${question}`, ...notes.map((note) => `  ${note}`), `  ${answers.join(" · ")}`, ""].join("\n");
}

/** Takes the changes of one message back, or brings them back, and says so. Undefined when there is none. */
function messageReceipt(command: EditHistoryCommandName, input: EditHistorySlashCommandsInput, force: boolean, asked = false): string | undefined {
  const step = stepEditHistory(command, input, { workspaceRoot: input.workspaceRoot, wholeReply: true, force });
  if (step === undefined) return undefined;
  const notes = command === "undo" && !asked ? [...notesOnPassed(step.reply, messagesOf(input)), ...notesOnCommands(step)] : [];
  if (step.written.length + step.removed.length > 0) input.passedMessages?.[command === "undo" ? "tellFrom" : "tellAgainBehind"](step.reply?.nth ?? 0);
  input.onStep?.(command, step);
  return `\n  ${onOneLine([describeEditStep(command, step, asked), ...notes].join(" · "))}\n`;
}

/** Takes one change back, or brings it back, and says so. Undefined when there is none. */
function stepReceipt(
  command: EditHistoryCommandName,
  input: EditHistorySlashCommandsInput,
  parsed: { readonly json: boolean; readonly force: boolean },
  workflow: ChatWorkflowCockpitSummary | undefined
): string | undefined {
  const edit = (command === "undo" ? input.undoStack : input.redoStack).at(-1);
  const step = stepEditHistory(command, input, { workspaceRoot: input.workspaceRoot, wholeReply: false, force: parsed.force });
  if (edit === undefined || step === undefined) return undefined;
  input.onStep?.(command, step);
  const left = step.left[0];
  if (left !== undefined) {
    const rollback = left.rollbackFailed;
    const why =
      rollback !== undefined && rollback.length > 0
        ? `${left.why}; could not roll back: ${rollback.join(", ")}${left.force ? `. ${forceHint(command, !left.gone)}` : ""}`
        : `${left.why}, so nothing was changed${left.force ? `. ${forceHint(command, !left.gone)}` : ""}`;
    return formatEditHistoryFailedReceipt(command, left.paths.join(", "), why, parsed.json, workflow);
  }
  const files = sidesOf(edit).map((side) => ({
    path: shownName(input.workspaceRoot, side),
    action: (command === "undo" ? side.before : side.after) === null ? "deleted" : command === "undo" ? "restored" : "reapplied"
  } as const));
  return formatEditHistorySuccessReceipt(command, files, parsed.json, workflow, step.copies);
}

type EditHistoryCommandName = "undo" | "redo";
type EditHistoryAction = "deleted" | "restored" | "reapplied";

function editHistoryWorkflow(input: EditHistorySlashCommandsInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function formatEditHistoryNothingReceipt(
  command: EditHistoryCommandName,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary,
  resumedSession = false
): string {
  const afterResume = command === "undo" && resumedSession;
  const receipt = afterResume ? CHAT_UNDO_AFTER_RESUME_RECEIPT : CHAT_EMPTY_STATE_RECEIPTS[command];
  const next = `  next: ${receipt.next.join(" -> ")}`;
  const nothing = `  ${receipt.why.charAt(0).toUpperCase()}${receipt.why.slice(1)}.`;
  if (workflow === undefined) {
    return json
      ? `${JSON.stringify({
          protocol: "omega-chat-edit-history/v0",
          command,
          status: "nothing",
          [command]: "nothing", // retained for back-compat with the pre-protocol receipt shape
          next: { help: `/help ${command}` }
        })}\n`
      : `\n${nothing}\n${next}\n`;
  }
  if (json) {
    return `${JSON.stringify({ [command]: { status: "nothing", workflow } })}\n`;
  }
  return [
    "",
    nothing,
    `  Workflow: ${formatWorkflowCockpitSummary(workflow)}`,
    next,
    ""
  ].join("\n");
}

function formatEditHistorySuccessReceipt(
  command: EditHistoryCommandName,
  files: readonly { readonly path: string; readonly action: EditHistoryAction }[],
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary,
  copies: readonly string[] = []
): string {
  const [{ path, action }] = files as [typeof files[number]];
  if (json) {
    return `${JSON.stringify({
      [command]: {
        path,
        action,
        ...(files.length > 1 ? { files } : {}),
        ...(copies.length > 0 ? { copy: copies.join(", ") } : {}),
        ...(workflow !== undefined ? { workflow } : {})
      }
    })}\n`;
  }
  const done = files.length > 1
    ? files.map((file) => `${file.action === "deleted" ? "removed" : file.action === "restored" ? "restored" : "wrote"} ${printableName(file.path)}`).join(", ")
    : undefined;
  const message = command === "undo"
    ? done !== undefined
      ? `\n  \u21a9 undid edit \u2014 ${done}. /redo to re-apply.\n`
      : action === "deleted"
      ? `\n  \u21a9 undid edit \u2014 removed ${printableName(path)} (the edit had created it). /redo to re-apply.\n`
      : `\n  \u21a9 undid edit \u2014 restored ${printableName(path)} to its previous content. /redo to re-apply.\n`
    : done !== undefined
      ? `\n  \u21aa redid edit \u2014 ${done}\n`
      : action === "deleted"
      ? `\n  \u21aa redid edit \u2014 removed ${printableName(path)} again\n`
      : `\n  \u21aa redid edit \u2014 re-applied the change to ${printableName(path)}\n`;
  const kept = copies.length === 0 ? "" : `  ${laidOutLine(keptCopyNote(copies))}\n`;
  if (workflow === undefined) {
    return message + kept;
  }
  return [
    (message + kept).trimEnd(),
    `  Workflow: ${formatWorkflowCockpitSummary(workflow)}`,
    ""
  ].join("\n");
}

function formatEditHistoryFailedReceipt(
  command: EditHistoryCommandName,
  path: string,
  error: string,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  if (workflow === undefined) {
    return json
      ? `${JSON.stringify({ [command]: "failed", path, error })}\n`
      : `\n  \u26a0 could not ${command} ${printableName(path)}: ${laidOutLine(error)}\n`;
  }
  if (json) {
    return `${JSON.stringify({ [command]: { status: "failed", path, error, workflow } })}\n`;
  }
  return [
    "",
    `  \u26a0 could not ${command} ${printableName(path)}: ${laidOutLine(error)}`,
    `  Workflow: ${formatWorkflowCockpitSummary(workflow)}`,
    ""
  ].join("\n");
}

function parseJsonOnlyEditHistoryArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean; readonly force: boolean } | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json" && arg !== "--force");
  if (extras.length === 0) {
    return { ok: true, json, force: args.includes("--force") };
  }
  return {
    ok: false,
    json,
    args: args.join(" ")
  };
}

function formatEditHistoryArgumentError(line: string, token: "/undo" | "/redo", args: string, json: boolean): string {
  const helpToken = token.slice(1);
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "unexpected-arguments",
    args,
    valid: ["--json", "--force"],
    examples: [`${token} --json`, `${token} --force`]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --json and --force.`,
    `  Extra arguments: ${args}`,
    `  Try: ${token} --json`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}
