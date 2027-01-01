import {
  applyFileEdits,
  builtInToolCallName, builtInToolIdentity, classifyHardenedCommandRisk, classifyOmegaCommandRisk, hasPipedCodeReadingInterpreter, isCodeReadingStdinProgram, rateAskedLine, RUN_INJECTION_ESCALATION_PREFIX,
  SANDBOX_DEFAULT_HOME_SECRET_PATHS, screenToolResultSecrets,
  planTerminalExecCommand,
  commandTooLongToStart, lookupSpelling, namesShare, resolveShellForTarget,
  shellExecutableForSandbox,
  shellResolutionTarget,
  zshCommandLineDivergence,
  shellCommandWritesFiles,
  stripQuotedDataHeredocBodies,
  terminalExecArgumentsNeedShell,
  terminalExecSpawnArgv,
  type LocalSandbox,
  type OmegaCommandRiskLevel,
  type RuntimeMiddleware,
  type SandboxCommandInspection,
  type SandboxCommandUnresolved,
  type SandboxRunCommand,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolCall,
  type ToolDefinition
} from "@omega/core";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyCognition } from "../chat-cognition-header.js";
import { OBSERVATIONAL_CACHE_WRITE_TOOLS } from "./interactive-verification.js";
import {
  deriveGateAgreement,
  renderHeldActionExplanation
} from "../chat-gate-agreement.js";
import { APPROVAL_HIDDEN_TEXT_WARNING, formatApprovalMaskedNotice, hasHiddenApprovalText, sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js"; import { redactForCard } from "./card-part-hidden.js";
import { confirmAddressed, hasControlPromptTransport, withControlPrompt } from "./terminal-io.js";
import { pauseChatActivity } from "./activity-indicator.js"; import { askOnceMore, lineChoice, noLineAnswer, QUICK_PICK_QUESTION, type QuestionLine, readableAnswer, saysNo, type YesInLine, YES_OR_NO_QUESTION, EDIT_QUICK_PICK_QUESTION, YES_NO_OR_SESSION_QUESTION } from "./answer-words.js";
import { computeLineDiff, editDiffFullyShown, renderEditDiffCard } from "./edit-diff.js";
// The network half of a REDUCED directory is the rule `omega web` and `omega code-worker` share: a tool that
// declares `openWorld` or a network permission is sent to this gate, which asks ({@link reducedDirectoryNetworkCall}).
import { printableName } from "./directory-trust-preview.js";
import { maskForDisplay } from "../environment-variable-name.js";
import { firstApprovalRequirement, reducedNetworkApprovalRequirement, toolReachesNetwork } from "./unattended-trust-gate.js";
import { assessWebFetchEgress, extractWebFetchTargets, isWebFetchToolName, webFetchEgressApprovalRequirement, webFetchTargetRefusal } from "./web-fetch-egress-gate.js";
import { matchApprovalRule, type ApprovalRule } from "./approval-rules.js";
import { APPROVAL_PREVIEW_MAX_LINES, editApprovalPreview, editRequestsFromArguments, isUnreviewableApprovalPreview, textTooLongToShow, writeApprovalPreviewWithCount } from "./approval-edit-preview.js"; import { askAboutTheFileAsItIs } from "./change-on-card.js";
import { isTaskTreeOrchestrationRequest, helpersCard, taskTreeOrchestrationSummary } from "./approval-orchestration.js";
import { writersOf, askBeforeMany, countCall, FEW_AGENTS, firstOnly, manyStart, noneAfterANo, saidNo, startsAgents, swarmQuestion, type SwarmQuestion } from "./swarm-question.js"; import { whyNobodyStarts } from "./why-nobody-starts.js";
import type { SwarmOfChat } from "./swarm-of-chat.js";
import { buildOrchestrationScriptCard, escapeOrchestrationAgentId, orchestrationScriptApprovalFactor, renderOrchestrationScriptCard } from "./orchestration-script-card.js";
import { loadOrchestrationScriptParser, orchestrationNetworkScanError, scanOrchestrationScript } from "./orchestration-script-scan.js";
import {
  orchestrationApprovalOwner, orchestrationRunStartedInProcess, orchestrationWorkspaceRoot,
  recordOrchestrationScriptApproval, type OrchestrationApprovalContext
} from "./orchestration-script-approval.js";
import { ORCHESTRATION_RUN_NOT_FOUND, ORCHESTRATION_RUN_NOT_FOUND_NEXT_STEP, orchestrationJournalPath } from "./orchestration-script-journal.js";
import { CHAT_SUBAGENTS, type ChatSubAgentDescriptor } from "./subagents.js"; import { currentApprovalOwner, withApprovalOwnerSignal } from "./approval-owner-scope.js";
import { askingForToolCall } from "./approval-call-scope.js";
import { fileMoveOverwriteDetail, fileMoveOverwriteTarget, planFileMoveOverwrite, type FileMoveOverwritePlan } from "./approval-file-move.js";
import { DELETE_CAN_BE_UNDONE, DELETE_IS_FINAL, describeApprovalFactor } from "./approval-risk-gloss.js"; import { deleteOfFolder, folderOrNot } from "./folder-to-delete.js";
import { writeTargetInsideWorkspace } from "./approval-write-scope.js"; import { placeElsewhere, programElsewhere } from "./other-computer.js"; import { approvalToolSource, approvalToolSourceLabel, isVerifiedReadOnlyMcpTool, toolHintsCount, vouchedReadOnly } from "./approval-tool-source.js"; import { ownField, ownJsonCopy, regExpExec, regExpTest, regExpTester } from "../own-fields.js";
import { approvalDeclineMetadata, approvalDeclineReason, ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP, sandboxPolicyRefusalReason, SCRIPT_STARTED_NAME } from "./approval-decline-copy.js"; import { goesOnFrom } from "./goes-on.js"; import { goesThroughClosed, refusalWords } from "./refusal-words.js"; import { commandsAreApart, endingOthersRefusal, filesToOpen, outsideWriteRefusal, protectedFileRefusal, placesNotRead, temporaryFilesRefusal, wordsForStartOutside } from "./refused-anyway.js"; import { errorOfTheCall } from "./call-error.js";
import { declineElicitation, cancelElicitation, type ElicitationRequest, type ElicitationResult } from "./elicitation.js";
import { browserAutonomyAutoApproveReason } from "./browser-approval-posture.js";
import { askedOnlyForStartedNames, chatShellConfined, chatShellUnconfined, describedOnce, rateLineWhereItRuns } from "./shell-confinement-posture.js";
import { commandApprovalPrefix, commandMatchesApprovedPrefix, prefixCountsIn, DEFAULT_CHAT_BROWSER_AUTONOMY, PLAN_MODE_REFUSAL_PREFIX, type ChatBrowserAutonomy, type ChatPermissionMode } from "./operator-state.js";
import type { ChatCommandIo, ChatConfirmDeclineCause, ChatConfirmRequest } from "./types.js";
import { asksAsLane, currentLaneApprovalScope, laneAwareConfirm, laneLocalApprovalGrant } from "./lane-approval-origin.js";
import { insideBackgroundLane } from "./reduced-run-stop.js"; import { commandAnswerKey, SessionToolApprovals } from "./session-tool-approvals.js"; import { approvalAlwaysLine, approvalRunsLines, approvalSessionLine, lastAnswer } from "./approval-runs-lines.js";
import { safeReportText, safeTuiText } from "./tui/error-safety.js";
import { callFile, evaluateManagedToolPolicy, loadManagedSettings } from "./managed-settings.js"; import { modeInForce } from "./managed-mode.js"; import { commandsOfCall, commandsStartedByCall, isHeldUnattended, isOfCompany, profileRule, readRules, ruleForCall, ruleOnCall, type RulesOfChat } from "./tool-rule-commands.js"; import { closedOnCard, ownProfileInWords, refusedByProfile } from "./profile-rules.js"; import { askedByRule, besideRule, isAskedByRule, lookOffer, ranWithoutAnswer, RULE_NAMES_CALL, toolRuleRequirement, withAskingRuleOnCard } from "./tool-rules-in-force.js"; import { terminalExecPlanOf } from "./terminal-exec-plan.js"; import { FAR_ACT_FACTOR, farAct, mayActFar, whomItEnds } from "./far-acts.js"; import { CHAT_AGENT_ID } from "./chat-agent-id.js";
import { farActOfScripts } from "./far-scripts.js";
import { withoutHarmlessLooks } from "./harmless-looks.js";
import { expandHomeToken, HOME_TOKEN_PREFIX, homePathPrefixes } from "./home-signs.js";
import { waysThatStay } from "./ways-back.js"; import { UNFINISHED_LINE_FACTOR, unfinishedLine, unfinishedLineRefusal, yesToUnfinishedLine } from "./unfinished-line.js";
import { getTelemetryClient } from "../telemetry/index.js";
import {
  commandLineFromArgs,
  deriveCognitionSignal,
  fileWriteResult,
  stringField,
  writeOut
} from "./utils.js";
import { quotedCommandLineFromArgs } from "./quoted-command-line.js";

/**
 * X5 file_write diff-review (02-ux-spec §5.1). Interactive: render a diff card (current vs proposed)
 * and ask apply/reject — a decline returns a blocked result (no write), fail-closed. Non-interactive:
 * require an explicit confirmation handler and fail closed when no handler is available.
 */
function editApprovalPayload(
  pathArg: string,
  current: string | undefined,
  args: import("@omega/core").JsonObject,
): ChatConfirmRequest["edit"] | undefined {
  if (current === undefined) return undefined;
  const edits = editRequestsFromArguments(args);
  if (edits === undefined) return undefined;
  const outcome = applyFileEdits(current, edits);
  return outcome.ok
    ? { filePath: pathArg, originalContent: current, proposedContent: outcome.updated }
    : undefined;
}

async function approveFileWrite(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  json: boolean,
  offer?: EditAnswer,
  outside?: OutsideChange,
  several?: SeveralNewFiles
): Promise<ToolApprovalDecision> {
  const pathArg = outside?.file ?? stringField(request.arguments, "path") ?? "";
  // Diff-review is the interactive (TTY) affordance. Headless writes are not allowed to silently land:
  // an injected confirmation handler is the explicit non-interactive approval seam; otherwise deny.
  if (!isTty || (json && io.confirm === undefined)) {
    if (io.confirm === undefined) {
      return {
        approved: false,
        reason: `File write to ${pathArg || "(unknown path)"} requires review; ${isTty ? "JSON" : "non-interactive"} sessions need an explicit confirmation handler.`,
        reviewerId: CHAT_CONFIRM_REVIEWER
      };
    }
    let current: string | undefined;
    try {
      current = await sandbox.readFile(pathArg);
    } catch {
      current = "";
    }
    // Once or deny only (`grants: []`), for the same reason as an edit: `write <path>` is a label, and
    // a saved "always" rule keyed on it could only ever match a terminal command line.
    const outcome = await confirmOutcome(io, {
      command: `write ${pathArg}`,
      ...(hasHiddenApprovalText([request.toolName, request.arguments]) ? { hasHiddenControlCharacters: true } : {}),
      risk: "high",
      factor: "file_edit",
      tool: String(request.toolName),
      grants: [],
      ...editWorkspaceScope(sandbox, pathArg)
    });
    return outcome.approved
      ? { approved: true, reason: `Edit applied to ${pathArg} (operator-approved).`, reviewerId: CHAT_CONFIRM_REVIEWER }
      : fileWriteDeclined(pathArg, outcome.cause);
  }
  if (io.confirm === undefined && !hasInteractiveApprovalInput(io, isTty)) {
    return fileWriteDeclined(pathArg, "no_interactive_channel");
  }
  let current = outside?.before ?? "";
  let isNew = outside !== undefined && outside.before === undefined;
  if (outside === undefined) {
    try {
      current = await sandbox.readFile(pathArg);
    } catch {
      isNew = true; // a new file (or unreadable) → treat as all-added
    }
  }
  // The card shows the file as it will be: an append keeps what is there and adds the chunk at the end.
  const proposed = outside?.after ?? fileWriteResult(request.arguments, isNew ? null : current);
  // A limit of the card refused this, not a person: the marker keeps it out of the list of declined writes.
  const tooLong = io.confirm === undefined ? undefined : textTooLongToShow(pathArg, isNew ? undefined : current, proposed);
  if (tooLong !== undefined) return { approved: false, reason: tooLong, reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "card-limit" } };
  const diffs = several === undefined ? [{ name: pathArg, diff: computeLineDiff(current, proposed) }]
    : several.files.map(({ name, text }) => ({ name, diff: computeLineDiff("", text) }));
  let whole = diffs.every(({ diff }) => editDiffFullyShown(diff)); // whether the card prints every changed row
  const renderDiff = (origin?: string) => {
    if (!json) {
      const color = io.color ?? process.env.NO_COLOR === undefined;
      for (const [at, { name, diff }] of diffs.entries()) {
        writeOut(io, renderEditDiffCard(name, diff, isNew, color, hidesInEdit(request, current), origin, whole, outside?.card.outsideFolder?.rows,
          several?.card ?? offer?.card, several === undefined ? undefined : { at: at + 1, count: diffs.length, lines: (several.card.files ?? []).reduce((sum, file) => sum + file.lines, 0) }));
      }
    }
  };
  const resumeActivity = pauseChatActivity(io);
  try {
    // The diff card already prompts "apply this edit? [y/N]"; read the decision DIRECTLY (an injected
    // io.confirm, else one stdin line) WITHOUT the generic terminal_exec gate card (which would
    // double-render and mislabel an edit as a "shell command"). Fail-closed on anything but yes.
    let approved: boolean;
    let cause: ChatConfirmDeclineCause | undefined;
    if (io.confirm !== undefined) {
      // The addressed surface presents the diff carried by the request. Printing a separate card here
      // could put an unrelated line prompt on screen before this request has the surface's slot.
      // Once, all edits in the folder the card names for the rest of the chat, or deny, like `approveFileEdit`:
      // the two edit-style cards look the same and must offer the same choices.
      const preview = writeApprovalPreviewWithCount(pathArg, isNew ? undefined : current, proposed, Number.POSITIVE_INFINITY);
      // A change too large to show cannot be reviewed: nobody is asked, and as a limit of the card it is no declined write.
      if (several === undefined && isUnreviewableApprovalPreview(preview.text)) {
        return { approved: false, reason: FILE_WRITE_UNREVIEWABLE_REASON(pathArg), reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "card-limit" } };
      }
      ({ approved, cause } = await confirmOutcome(io, several !== undefined ? {
        command: several.command, risk: "high", factor: "file_edit", kind: "file_edit", tool: String(request.toolName), detail: several.detail,
        grants: ["session"], yes: several.card, onApprovalScope: laneLocalApprovalGrant(several.keep), onAnswerForAll: several.answered, workspaceContained: true
      } : {
        command: `${outside?.verb ?? "write"} ${pathArg}`,
        ...(hidesInEdit(request, current) ? { hasHiddenControlCharacters: true } : {}),
        ...(preview.maskedSpanCount > 0 ? { maskedSpanCount: preview.maskedSpanCount } : {}),
        risk: "high",
        factor: "file_edit",
        kind: "file_edit",
        tool: String(request.toolName),
        detail: preview.text,
        ...editGrants(offer),
        edit: { filePath: pathArg, originalContent: isNew ? "" : current, proposedContent: proposed },
        // The TUI opens an edit card on "once" only when this is true (approval-default-tier.ts).
        ...(outside?.card ?? editWorkspaceScope(sandbox, pathArg))
      }));
    } else {
      const grants = several === undefined ? editGrants(offer) : { grants: ["session"] as const, yes: several.card, onApprovalScope: laneLocalApprovalGrant(several.keep) }, forChat = grants.onApprovalScope !== undefined;
      approved = await confirmOnLine(io, { command: several?.command ?? `write ${pathArg}`, risk: "high", factor: "file_edit", ...grants },
        (_request, origin) => renderDiff(origin),
        (answer, asked) => {
          const token = answer?.trim().toLowerCase();
          // Until all of a long change was on the screen, its question has the plain yes alone, and that prints the rest.
          const isForChat = forChat && (token === "s" || token === "session"), isYes = isForChat || token === "y" || token === "yes";
          if (token === "n" || token === "no") return false;
          if (whole && isForChat) void asked.onApprovalScope?.("session");
          if (whole) return isYes ? true : undefined;
          if (!isYes && token !== "v" && token !== "view") return undefined;
          // A yes counts only for rows that were on the screen, and nobody hears that they declined.
          if (isYes) writeOut(io, "  Not written yet: only a part of the change was on the screen. Here is all of it.\n");
          whole = true;
          return "show-all";
        }, forChat ? YES_NO_OR_SESSION_QUESTION : YES_OR_NO_QUESTION, () => { several?.answered(false); });
      if (approved) several?.answered(true);
    }
    return approved
      ? { approved: true, reason: `Edit applied to ${pathArg} (operator-approved).`, reviewerId: CHAT_CONFIRM_REVIEWER }
      : fileWriteDeclined(pathArg, cause);
  } finally {
    resumeActivity();
  }
}

/** A declined write, with WHY when the surface said (the operator's deny, or no answer at all). */
function fileWriteDeclined(pathArg: string, cause: ChatConfirmDeclineCause | undefined): ToolApprovalDecision {
  return {
    approved: false,
    reason: approvalDeclineReason(`the write to ${pathArg || "(unknown path)"}`, cause, FILE_WRITE_DECLINED_REASON(pathArg)),
    reviewerId: CHAT_CONFIRM_REVIEWER,
    ...approvalDeclineMetadata(cause)
  };
}

/**
 * Where an edit card's path lands, for the surface's tiered default: `workspaceContained` true/false
 * when the sandbox root is known, nothing at all when it is not (unknown is never reported as inside).
 */
function editWorkspaceScope(sandbox: LocalSandbox, pathArg: string): { readonly workspaceContained?: boolean } {
  const root = sandboxScopeFromSandbox(sandbox);
  return root === undefined ? {} : { workspaceContained: writeTargetInsideWorkspace(root, pathArg) };
}

/**
 * A declined write, in the words every other decline in this gate already uses.
 *
 * The old text was `Edit to <path> declined.` — accurate, and invisible to both readers that matter.
 * `turn-error-copy.ts` recognises a decline by its `Declined: ` opening (GATE-CT-009), so the TUI
 * rendered a declined write as a broken tool ("couldn't complete … check the connection"); and the
 * MODEL read a sentence about a tool rather than about a file, which is the frame it was in when it
 * reached for the shell instead (GATE-CT-018). One shape, both readers.
 */
const FILE_WRITE_DECLINED_REASON = (pathArg: string): string =>
  `Declined: the operator did not confirm the write to ${pathArg || "(unknown path)"}.`;
const FILE_WRITE_UNREVIEWABLE_REASON = (pathArg: string): string =>
  `Not written: the change to ${pathArg || "the file"} is too large to show on a card for a yes. Nobody was asked. Make it in smaller changes, each with edit_file, or write a new file in parts with file_write and mode "append".`;

/**
 * F4 — `edit_file` is reviewed as the CHANGE it makes. It used to fall through to the generic tool gate,
 * whose card was `Edit file (edit_file) path="…" oldString="…" newString="…"` with each string clipped
 * at 80 characters. Now the edit is applied in memory against the file as it stands and the card shows
 * the unified diff (`approval-edit-preview.ts`). Fail-closed exactly as before: no answer is a deny.
 *
 * No "always" (`grants` never holds it): the card's `command` is `edit <path>`, a label, and a saved rule
 * keyed on it would approve every future edit of that file — far more than the one diff read. A person in
 * front of either chat also gets "session": all edits, new files and renames in the folder the card names, for
 * the rest of the chat ({@link answerToEdit}). The mode stays what the person picked. The line chat prints a long
 * change only in part, and then it offers this one change and no more.
 */
async function approveFileEdit(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  offer?: EditAnswer,
  several?: SeveralNewFiles
): Promise<ToolApprovalDecision> {
  const pathArg = stringField(request.arguments, "path") ?? "";
  let current: string | undefined;
  try {
    current = pathArg.length > 0 ? await sandbox.readFile(pathArg) : undefined;
  } catch {
    current = undefined;
  }
  const edit = editApprovalPayload(pathArg, current, request.arguments);
  const change = editApprovalPreview(pathArg, current, request.arguments, Number.POSITIVE_INFINITY);
  const shown = io.confirm !== undefined ? change : editApprovalPreview(pathArg, current, request.arguments, APPROVAL_PREVIEW_MAX_LINES);
  const { approved, cause } = await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, several !== undefined ? {
    command: several.command, risk: "high", factor: "file_edit", kind: "file_edit", tool: String(request.toolName), detail: several.detail,
    grants: ["session"], yes: several.card, onApprovalScope: laneLocalApprovalGrant(several.keep), onAnswerForAll: several.answered, workspaceContained: true
  } : {
    command: `edit ${pathArg || "(unknown path)"}`,
    ...(hidesInEdit(request, current) ? { hasHiddenControlCharacters: true } : {}),
    risk: "high",
    factor: "file_edit",
    kind: "file_edit",
    tool: String(request.toolName),
    detail: shown,
    ...(!isTty ? { grants: [] } : shown === change ? editGrants(offer) : { ...editGrants(offer), grants: [] }),
    ...(edit !== undefined ? { edit } : {}),
    ...editWorkspaceScope(sandbox, pathArg)
  });
  return approved
    ? { approved: true, reason: `Edit to ${pathArg || "(unknown path)"} approved by the operator.`, reviewerId: CHAT_CONFIRM_REVIEWER }
    : {
      approved: false,
      reason: approvalDeclineReason(
        `the edit to ${pathArg || "(unknown path)"}`,
        cause,
        `Declined: the operator did not confirm the edit to ${pathArg || "(unknown path)"}.`
      ),
      reviewerId: CHAT_CONFIRM_REVIEWER,
      ...approvalDeclineMetadata(cause)
    };
}

/** The tool name and provenance source of `run_orchestration_script` (orchestration-script-tool.ts). */
const ORCHESTRATION_SCRIPT_TOOL = "run_orchestration_script";
const ORCHESTRATION_SCRIPT_SOURCE = "@omega/cli/chat/orchestration-script-tool";

function isOrchestrationScriptRequest(request: ToolApprovalRequest): boolean {
  if (request.toolName !== ORCHESTRATION_SCRIPT_TOOL) return false;
  const annotations = ownField(request, "annotations");
  const provenance = annotations !== undefined ? ownField(annotations, "provenance") : undefined;
  return provenance !== undefined && ownField(provenance, "source") === ORCHESTRATION_SCRIPT_SOURCE;
}

/** Refusal code of a script whose static reading names a roster agent that is not read-only. */
const AGENT_NOT_READ_ONLY = "agent_not_read_only";

/**
 * Why a call with `runId` is not a relaunch, or undefined when it has a journal under the exact workspace root
 * (`.omega/orchestration-scripts/<runId>/journal.json`) or an in-memory journal started in this workspace and chat.
 */
function orchestrationRunNotFound(runId: string, workspaceRoot: string | undefined, sessionId: string | undefined): string | undefined {
  if (workspaceRoot !== undefined && (
    (sessionId !== undefined && orchestrationRunStartedInProcess(runId, workspaceRoot, sessionId))
    || existsSync(orchestrationJournalPath(workspaceRoot, runId))
  )) return undefined;
  return `No orchestration script run ${runId} has a journal in this workspace, so there is nothing to relaunch. ${ORCHESTRATION_RUN_NOT_FOUND_NEXT_STEP}`;
}

/**
 * the orchestration-script card. The card text (orchestration-script-card.ts) holds the whole script, each
 * line numbered and every hidden or reordering character escaped, so the operator reads the bytes that run. A script
 * the card cannot show whole (over the 32 KiB display cap, a lone surrogate, args over the cap, bad lane options or
 * operator limits) is denied without a card, with the reason code. A `runId` that matches no run of this workspace
 * is denied without a card with `run_not_found`, so no card labels a new run a relaunch. Parsed literal and default
 * agent IDs must be read-only if they match the roster, or the gate refuses with `agent_not_read_only`. Computed
 * choices are checked by the interpreter at dispatch. `grants: []`: one approval per script, no session or saved
 * rule. An approval binds the script, args, run target, effective caps, lane options and roster shown on the card.
 */
async function approveOrchestrationScript(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  getRoster: () => readonly ChatSubAgentDescriptor[],
  context: OrchestrationApprovalContext | undefined
): Promise<ToolApprovalDecision> {
  await loadOrchestrationScriptParser();
  let card: ReturnType<typeof buildOrchestrationScriptCard>;
  let roster: readonly ChatSubAgentDescriptor[] = [];
  try {
    roster = getRoster();
    if (!Array.isArray(roster)) throw new TypeError("Invalid orchestration roster");
    card = buildOrchestrationScriptCard(request.arguments, { env: io.env ?? process.env, roster });
  } catch {
    card = { ok: false, reason: "agent_roster_unavailable", error: "The dispatchable agent roster could not be read for approval." };
  }
  if (!card.ok) {
    return {
      approved: false,
      reason: `${card.reason}: ${card.error}`,
      reviewerId: CHAT_CONFIRM_REVIEWER,
      metadata: { refusal: card.reason }
    };
  }
  const script = ownField(request.arguments, "script");
  const networkError = typeof script === "string" ? orchestrationNetworkScanError(scanOrchestrationScript(script)) : undefined;
  if (networkError !== undefined) {
    return {
      approved: false, reason: `network_disabled: ${networkError}`,
      reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { refusal: "network_disabled" }
    };
  }
  const notRun = typeof script === "string" ? orchestrationNetworkNotRunText(script) : undefined;
  if (typeof script === "string" && notRun !== undefined) return refuseNetworkScriptBeforeLaunch(request, io, isTty, sandbox, script, notRun);
  const writeAgents = card.staticAgentIds.filter((id) => roster.some((agent) => agent.id === id && agent.scope !== "read-only"));
  if (writeAgents.length > 0) {
    const named = writeAgents.map(escapeOrchestrationAgentId).join(", ");
    return {
      approved: false,
      reason: `${AGENT_NOT_READ_ONLY}: The script names ${writeAgents.length === 1 ? `agent ${named}, which is` : `agents ${named}, which are`} not read-only. ` +
        "The run starts lanes only for read-only roster agents, so it cannot be approved; name a read-only agent instead.",
      reviewerId: CHAT_CONFIRM_REVIEWER,
      metadata: { refusal: AGENT_NOT_READ_ONLY }
    };
  }
  const owner = orchestrationApprovalOwner(context);
  const workspaceRoot = orchestrationWorkspaceRoot(sandbox, ownField(io, "workspace"));
  const unknownRun = card.runId !== undefined ? orchestrationRunNotFound(card.runId, workspaceRoot, owner?.sessionId) : undefined;
  if (unknownRun !== undefined) {
    return {
      approved: false, reason: `${ORCHESTRATION_RUN_NOT_FOUND}: ${unknownRun}`,
      reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { refusal: ORCHESTRATION_RUN_NOT_FOUND }
    };
  }
  if (owner === undefined) {
    return {
      approved: false,
      reason: "The orchestration script approval requires a chat session and principal.",
      reviewerId: CHAT_CONFIRM_REVIEWER
    };
  }
  const confirmationIo = ioWithSandboxScope(io, sandbox);
  const confirmation = {
    command: ORCHESTRATION_SCRIPT_TOOL,
    risk: "high",
    factor: orchestrationScriptApprovalFactor(script),
    kind: "orchestration-script",
    grants: []
  } as const;
  const detail = await renderOrchestrationScriptCard(card, workspaceRoot);
  // Apply the TUI's sanitizer and redactor to the exact rendered body before either surface receives it.
  if (safeReportText(detail) !== detail) {
    const refusal = "script_display_redaction";
    const refusalReason = "This script contains text that looks like a secret or a private path; it cannot be approved here.";
    await requestChatConfirmationOutcome(confirmationIo, isTty, { ...confirmation, refusalReason });
    return {
      approved: false,
      reason: `${refusal}: ${refusalReason}`,
      reviewerId: CHAT_CONFIRM_REVIEWER,
      metadata: { refusal }
    };
  }
  const label = `the orchestration script (sha256 ${card.scriptSha256.slice(0, 12)})`;
  // With a served Core recording this session and an interactive card, the script also waits on the server's approvals
  // surface; the first decision (terminal or Console) settles it. Piped or non-TTY input registers nothing.
  const remoteApprovals = orchestrationScriptGateRemote.getStore()?.remoteApprovals;
  const runsEnv = io.env ?? process.env;
  const remote = remoteApprovals !== undefined && typeof script === "string" && currentLaneApprovalScope() === undefined
    && (runsEnv.OMEGA_RUNS_SERVER ?? "").trim() !== "" && (runsEnv.OMEGA_RUNS_TOKEN_FILE ?? "").trim() !== ""
    && (io.confirm !== undefined || hasInteractiveApprovalInput(io, isTty))
    ? await remoteApprovals.register({ sessionId: owner.sessionId, script: detail }) // the whole card: args, limits and run target too
    : undefined;
  let approved: boolean;
  let cause: ChatConfirmDeclineCause | undefined;
  let consoleApprover: string | undefined;
  let consoleDenial: string | undefined;
  if (remote === undefined || typeof script !== "string") {
    ({ approved, cause } = await requestChatConfirmationOutcome(confirmationIo, isTty, {
      ...confirmation,
      detail
    }));
  } else {
    const raced = await raceOrchestrationScriptApproval({
      approval: remote,
      currentScript: () => detail,
      terminal: (signal) => {
        const control = confirmationIo.getControlPromptSignal?.();
        return requestChatConfirmationOutcome(confirmationIo, isTty, {
          ...confirmation, detail, signal: control === undefined ? signal : AbortSignal.any([signal, control])
        });
      },
      write: (line) => writeOut(io, `${line}\n`)
    });
    approved = raced.approved;
    cause = raced.cause; if (raced.display !== undefined) noteAnswer(questionAbout.getStore(), raced.approved);
    if (raced.surface === "console" && raced.display !== undefined) {
      if (raced.approved) consoleApprover = raced.display;
      else consoleDenial = `Declined: ${raced.display} (Console) denied ${label}${raced.reason !== undefined ? `: ${safeRemoteReason(raced.reason)}` : ""}.${ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP}`;
    } else if (!raced.approved && raced.reason === "script changed after the approval") {
      consoleDenial = `Declined: the script changed after the approval, so it did not run.`;
    }
  }
  if (!approved) {
    return {
      approved: false,
      reason: consoleDenial ?? approvalDeclineReason(label, cause, `Declined: the operator did not approve ${label}.`),
      reviewerId: CHAT_CONFIRM_REVIEWER,
      ...approvalDeclineMetadata(cause)
    };
  }
  recordOrchestrationScriptApproval(request.callId, consoleApprover === undefined ? card : { ...card, approvedBy: consoleApprover, approvedSurface: "console" }, owner, workspaceRoot);
  return {
    approved: true,
    reason: consoleApprover === undefined
      ? `Orchestration script approved by the operator: sha256 ${card.scriptSha256}.`
      : `Orchestration script approved by ${consoleApprover} (Console): sha256 ${card.scriptSha256}.`,
    reviewerId: CHAT_CONFIRM_REVIEWER
  };
}

/**
 * F3 — Omega's own task-tree orchestration (`approval-orchestration.ts`). These calls plan and
 * dispatch; every lane they start is a governed agent whose file writes and shell commands still reach
 * this gate (a lane's own handler), and this consent approves none of them. So:
 *  - when the OPERATOR asked for orchestration this turn (their words, a pinned route, the team on),
 *    or already allowed it for the session, the call runs without a prompt — only in a trusted directory;
 *    outside one (reduced, undecided, an unverified trust log, no trust getter) no remembered or inferred
 *    skip applies;
 *  - otherwise the card asks in one plain sentence ("Plan and run this as a task tree: <task>"), never
 *    the argument dump, and "session" really means "stop asking about orchestration this session".
 */
async function approveTaskTreeOrchestration(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  consent: {
    readonly requested: boolean;
    readonly trusted: boolean;
    readonly session: { approved: boolean }; readonly teamsMayGrow: boolean; readonly writers?: string | undefined; readonly readOnlyMcp?: string | undefined; readonly wasRead?: () => void;
  }
): Promise<ToolApprovalDecision> {
  const summary = taskTreeOrchestrationSummary(request);
  if (consent.trusted && (consent.requested || consent.session.approved)) {
    const why = consent.requested ? "requested by the operator this turn" : "allowed by the operator for this session";
    return {
      approved: true,
      reason: `Task-tree orchestration ${why}: ${summary}. Lane file edits and shell commands stay behind the approval gate and sandbox.`,
      reviewerId: CHAT_CONFIRM_REVIEWER
    };
  }
  const risk = toolRiskToCommandRisk(request.risk ?? request.annotations?.risk) ?? "high";
  // In a directory run REDUCED the session grant is never honoured (the skip above requires trust), so
  // it is not offered: the card must not promise "stop asking this session" and then ask again.
  const { approved, cause } = await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, {
    command: summary,
    yes: helpersCard(request, consent.trusted, consent.teamsMayGrow, consent.writers, consent.readOnlyMcp),
    ...(hasHiddenApprovalText([request.toolName, request.arguments]) ? { hasHiddenControlCharacters: true } : {}),
    risk,
    factor: "orchestration",
    kind: "orchestration",
    tool: String(request.toolName),
    ...(consent.trusted
      ? {
        grants: ["session"] as const,
        onApprovalScope: laneLocalApprovalGrant((scope) => {
          if (scope === "session") {
            consent.session.approved = true;
          }
        })
      }
      : { grants: [] })
  });
  if (approved) consent.wasRead?.(); return approved
    ? { approved: true, reason: `Confirmed by operator (orchestration): ${summary}.`, reviewerId: CHAT_CONFIRM_REVIEWER }
    : {
      approved: false,
      reason: approvalDeclineReason(`this task-tree step (${summary})`, cause, `Declined: the operator did not approve this task-tree step (${summary}).`),
      reviewerId: CHAT_CONFIRM_REVIEWER,
      ...approvalDeclineMetadata(cause)
    };
}

/** Before many agents start, at every level: one question, answered with Enter or Esc. */
async function approveManyAgents(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  question: SwarmQuestion,
  swarm: SwarmOfChat
): Promise<ToolApprovalDecision> {
  const summary = taskTreeOrchestrationSummary(request), { inAll, agents, isPlan = false, writes, yes } = question;
  let onlySome = false;
  const { approved, cause } = await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, {
    command: summary,
    yes,
    ...(hasHiddenApprovalText([request.toolName, request.arguments]) ? { hasHiddenControlCharacters: true } : {}),
    risk: "high",
    factor: "orchestration",
    kind: "orchestration",
    tool: String(request.toolName),
    ...(yes.onlySome === undefined ? { grants: [] } : { grants: ["session"] as const, onApprovalScope: (scope) => { onlySome = scope === "session"; } })
  });
  if (approved && onlySome) {
    if (isPlan) swarm.startsSmallPlan(request.callId, FEW_AGENTS, agents);
    else { swarm.startsSome(request.callId, FEW_AGENTS, agents); swarm.starts(request.callId, FEW_AGENTS, true); }
    if (writes === true) { swarm.places.isAllowed(request.arguments); swarm.places.isShown(request.arguments); }
    return { approved: true, arguments: firstOnly(request.arguments), reason: `Confirmed by operator (${yes.onlySome}).`, reviewerId: CHAT_CONFIRM_REVIEWER };
  }
  if (approved) {
    if (isPlan) swarm.allowOnPlan(agents);
    else swarm.allow(inAll, writes === true);
    if (writes === true) { swarm.places.isAllowed(request.arguments); swarm.places.isShown(request.arguments); }
    countCall(request, swarm, true);
    return { approved: true, reason: `Confirmed by operator (${yes.title}).`, reviewerId: CHAT_CONFIRM_REVIEWER };
  }
  if (secondLook.getStore()?.saidNo === true) swarm.refuse(); // at once: other calls of this answer wait for it
  return {
    approved: false,
    reason: approvalDeclineReason(`to ${yes.title}`, cause, saidNo(question)),
    reviewerId: CHAT_CONFIRM_REVIEWER,
    ...approvalDeclineMetadata(cause)
  };
}

/**
 * Omega's own tools whose `command` argument IS a real command line, rendered as `$ …` on the approval
 * card (`renderToolApprovalPreview`) AND, since B4, routed through the SAME content-based risk
 * classification `terminal_exec` gets (`makeChatApproveTool`'s dispatcher) rather than the
 * static-annotation default every other tool falls to. Only `terminal_exec` and `shell` are actually
 * registered tool names today (`personal-tools.ts`, `baseline-bash-tools.ts`); `run_command`/`bash`/
 * `exec` are kept for parity with `tool-format.ts`'s display aliasing. A name here counts only for a call
 * whose tool carries Omega's built-in identity of that name: a tool from an MCP server, a
 * forge or a team member that takes one of these names is gated like any other tool that is not Omega's.
 *
 * EXPORTED for GATE-CMP-019 round 4: `omega web` builds its own gate and used to risk-classify the
 * single literal name `terminal_exec`, so the identical command line spelled `shell` walked past it.
 * One list, two gates — a tool added here is classified on both surfaces, not on whichever one the
 * author happened to be editing.
 */
export const SHELL_LIKE_TOOL_NAMES: ReadonlySet<string> = new Set(["run_command", "terminal_exec", "shell", "bash", "exec"]);

/**
 * The three of Omega's own tools plan mode always blocks (by built-in identity, never a name alone). Kept
 * as a floor rather than replaced: a request that arrives claiming `readOnly: true` on a tool we KNOW
 * writes is refused anyway, so a mis-annotation cannot talk its way past the posture.
 */
const PLAN_MODE_BLOCKED_TOOL_NAMES: ReadonlySet<string> = new Set(["file_write", "file_delete", "terminal_exec"]);

/**
 * Whether `plan` mode refuses this request.
 *
 * GATE-CMP-019 recorded the overstatement: `describePermissionMode("plan")` promises "propose only;
 * no edits or commands run" while the gate blocked a three-NAME list. Measured on the shipped pin
 * with a confirm handler that answers yes: `shell {command:"chmod 777 rule.txt"}` was APPROVED in plan
 * mode, and so were `edit_file`, `file_move` and `browser_click` — every writer the same toolkit
 * mounts except the three named above. A name list is one spelling of the thing it stops.
 *
 * The test is the tool's own declaration: plan mode permits ONLY what declares `readOnly: true`, from a source whose
 * hints count (lead ruling 152, `approval-tool-source.ts`: an MCP or no-provenance tool's own claim never counts).
 * That is the fail-closed shape `browser-approval-posture.ts` uses for the autonomy waiver, and it needs nobody to
 * remember a list when a tool is added — an unannotated tool, or one that says it changes things, is refused. Omega's
 * own readers (`fetch_url`, `grep`, `web_search`, `browser_snapshot`…) declare `readOnly: true` and keep working.
 *
 * Reaching this function: the runtime asks the gate only about calls a tool's own policy gates, so
 * a writer with `approval: never`, a sub-threshold risk or no annotations at all used to skip it.
 * {@link planModeApprovalRequirement} closes that: assemblies pass it as the runtime's
 * `approvalRequired` posture, and in plan mode every call this function refuses is sent here.
 */
export function planModeRefuses(request: Pick<ToolApprovalRequest, "toolName" | "annotations">): boolean {
  const builtIn = builtInToolCallName(request) ?? ""; // Omega's own tool, by identity; any other tool is judged by readOnly
  if (PLAN_MODE_BLOCKED_TOOL_NAMES.has(builtIn) || SHELL_LIKE_TOOL_NAMES.has(builtIn)) {
    return true;
  }
  // `web_fetch`/`web_fetch_many` declare `readOnly: false` only for the runtime-owned response cache
  // (interactive-verification.ts). Reading a web page is research, which plan mode keeps working.
  if (OBSERVATIONAL_CACHE_WRITE_TOOLS.has(builtIn)) {
    return false;
  }
  return !vouchedReadOnly(request); // its own readOnly counts only from a source whose hints count
}

/** The reason every plan-mode refusal carries (a tool card matches it by this prefix). */
export const PLAN_MODE_REFUSAL_REASON =
  `${PLAN_MODE_REFUSAL_PREFIX} proposing changes only — not executing. Switch posture (Shift+Tab or /mode) to act.`;

/**
 * Plan mode lives in this gate, and the runtime only asks the gate about calls the TOOL'S policy
 * gates. A writer whose policy lets it run unasked — `remember` (`approval: never`), a low-risk
 * writer under the `high` threshold, a tool with no annotations — therefore ran in plan mode
 * (sweep flow f0021: "✓ Remember" in /mode plan, the fact then listed by /memory). This is the
 * runtime's `approvalRequired` posture: in plan mode every call {@link planModeRefuses} would refuse
 * is sent to the gate, which refuses it with the one plan-mode reason. Outside plan mode it says
 * nothing, so every other posture keeps the tools' own policies exactly.
 */
export function planModeApprovalRequirement(
  permissionMode: () => ChatPermissionMode
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  return (tool, call) =>
    permissionMode() === "plan" && planModeRefuses({ toolName: call.name, ...(tool !== undefined && ownField(tool, "annotations") !== undefined ? { annotations: ownField(tool, "annotations")! } : {}) })
      ? `${PLAN_MODE_REFUSAL_PREFIX} every tool that changes something goes through the posture gate.`
      : undefined;
}

/**
 * Require explicit approval when `remember` attempts to supersede existing facts via `replaces`,
 * or when a turn has consumed untrusted tool output before persisting a durable fact.
 */
export function rememberSupersessionApprovalRequirement(
  hasUntrustedTurnRead: () => boolean = () => false,
  /** Whether text from outside, of a page or a server, has come into this chat at any time. */
  hasOutsideText: () => boolean = () => false
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  return (tool, call) => {
    if (call.name !== "remember") return undefined;
    const args = call.arguments;
    if (isRule(args)) return ruleNeedsYes(tool, args, () => hasUntrustedTurnRead() || hasOutsideText(), hasUntrustedTurnRead);
    const replaces =
      args !== null && typeof args === "object" && !Array.isArray(args) && Object.hasOwn(args, "replaces")
        ? (args as Record<string, unknown>)["replaces"]
        : undefined;
    if (Array.isArray(replaces) && replaces.length > 0) {
      return "Superseding existing remembered facts requires explicit approval.";
    }
    if (hasUntrustedTurnRead()) {
      return "Persisting a durable fact after reading untrusted content requires explicit approval.";
    }
    return ruleNeedsYes(tool, args, hasOutsideText);
  };
}

function makeChatApproveToolBase(
  foregroundIo: ChatCommandIo,
  foregroundIsTty: boolean,
  sandbox: LocalSandbox,
  json: boolean,
  foregroundPrefixes: () => readonly string[],
  /** True when /undo of this chat can bring the file back that a `file_delete` names, or with `isChange` a write or an edit. The card says so only then. */
  undoKeeps?: (path: string, isChange?: boolean) => boolean,
  /** The card of a command offers an answer for the rest of the chat ("session"). It covers exactly that command line. */
  remembersCommands = false,
  permissionMode?: () => ChatPermissionMode,
  /**
   * W1-05 durable approval rules ("always"): read fresh per approval so a `/permissions revoke`
   * applies immediately. Callers must return NOTHING for a store that fails keyed chain
   * verification (fail-closed). A rule matches the EXACT saved command only (whitespace-normalized
   * equality — the overlay's "this exact command" promise) and ONLY skips the terminal_exec prompt
   * below — plan mode blocks before the terminal branch, the destructive/opaque-shape escalation
   * refuses the skip, and the sandbox denylist/anti-leak still governs at execution time.
   */
  durableApprovalRules?: () => readonly ApprovalRule[],
  /**
   * Directory-trust posture gate (makes "run reduced" BITE): `directoryTrustAutoApprovalGate`, `true` only for a
   * verified `trusted` decision. Anything else (reduced, undecided, a trust log that does not verify, or the getter
   * left out) reads as untrusted: the REMEMBERED auto-approvals — a `/approve <prefix>` session entry, a "session" on
   * a tool's card and a saved durable rule — are skipped and the call re-prompts, so a prompt-injected agent can't
   * silently reuse an approval you granted in a different (trusted) context; a low-risk command, a read-only browser
   * action and a network tool ask too. It does not lift the risk floors or the loud `full-access` mode.
   */
  trustAllowsAutoApprovals?: TrustOrRefusal,
  /**
   * Browser-only autonomy posture. It never changes file or shell approval behavior, and (GATE-CMP-003)
   * it never lifts the risk floor or the directory-trust check either: `auto` waives the prompt ONLY for
   * a browser tool that declares `readOnly: true`, and only in a trusted directory.
   * See `browser-approval-posture.ts` for the rule and the wording the surfaces print.
   */
  browserAutonomy?: () => ChatBrowserAutonomy,
  /**
   * F3 — did the OPERATOR ask for task-tree orchestration on the current turn? Read per call (the
   * route is per turn). Absent ⇒ never, so every orchestration call asks (in plain words). See
   * `turnAsksForOrchestration` for what counts as asking.
   */
  orchestrationRequested?: (request: ToolApprovalRequest) => boolean,
  /** The live roster offered on orchestration-script approval cards. */
  getOrchestrationRoster: () => readonly ChatSubAgentDescriptor[] = () => CHAT_SUBAGENTS,
  /** Optional observer invoked whenever `web_fetch` / `web_fetch_many` contacts or grants an egress host (AC3). */
  onEgressHostRecorded?: (host: string, kind: "session_grant" | "one_time_grant" | "contacted" | "granted") => void
) {
  // Per-session allowlist of public hosts the operator approved for clean `web_fetch` / `web_fetch_many` calls.
  const sessionAllowedFetchHosts = new Set<string>(), chatToolApprovals = foregroundIo.sessionToolApprovals ?? new SessionToolApprovals(), cardSources = (): CardSources => currentLaneApprovalScope() !== undefined || asksAsLane() ? withoutTyped(chatToolApprovals.sources) : chatToolApprovals.sources;
  trustAllowsAutoApprovals = heldAfterARefusedWrite(trustAllowsAutoApprovals);
  /** One call through the gate. {@link SecondLook}: the same call again without a card, to see whether it still has to be asked. */
  async function approveTool(request: ToolApprovalRequest, context?: OrchestrationApprovalContext): Promise<ToolApprovalDecision> {
    const lane = currentLaneApprovalScope(), sessionApprovedNonShellCommands = asksAsLane() ? undefined : chatToolApprovals;
    const surfaceIo = lane?.io ?? foregroundIo;
    const signal = withApprovalOwnerSignal(surfaceIo.getControlPromptSignal?.());
    const io = { ...surfaceIo, getControlPromptSignal: () => signal };
    const surfaceIsTty = lane?.isTty ?? foregroundIsTty;
    const isTty = surfaceIsTty && (!json || io.confirm !== undefined);
    const prefixesHere = (): readonly string[] => { const all = foregroundPrefixes(), folder = shellResolutionTarget(sandbox) === "local" ? sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io) : undefined; return all.filter((prefix) => prefixCountsIn(all, prefix, folder)); }; // each counts in the folder it was typed in
    const approvedCommandPrefixes = lane === undefined ? prefixesHere : () => [], allowedByPerson: AllowedByPerson = { prefixes: prefixesHere, rules: () => durableApprovalRules?.() ?? [] }; // what the person typed with `/approve`
    const commandAnswers = lane !== undefined ? lane.answers : remembersCommands ? chatToolApprovals : undefined;
    // Phase Y — named permission MODE applies BEFORE per-action prompts:
    //  - full-access → auto-approve everything (the loud opt-in posture);
    //  - plan        → read-only: block the mutation/exec tools outright (the agent proposes, never acts);
    //  - auto-edit   → handled in the file_write branch (auto-approve in-workspace edits; delete/shell still prompt); default → the per-action gate below.
    const requestedMode: ChatPermissionMode = permissionMode?.() ?? "default";
    const builtIn = builtInToolCallName(request) ?? ""; // lead ruling 128: every branch below keys on Omega's own tool by IDENTITY, never a name alone
    const loadedManaged = loadManagedSettings(io.env ?? process.env);
    if (loadedManaged.failClosed === true) {
      return {
        approved: false,
        reason: `Tool "${request.toolName}" denied: managed settings failed closed (${loadedManaged.errors.join("; ") || "unreadable or malformed admin file"}).`
      };
    }
    const managedSettings = loadedManaged.settings;
    const commandTargetLine = commandLineFromArgs(request.arguments), toolTargetLine = commandTargetLine || stringField(request.arguments, "path");
    const commands = await commandsOfCall(request, [managedSettings.tools, io.getPermissionProfile?.()?.tools], sandbox, sandboxScopeFromSandbox(sandbox));
    const ruledCall = { toolName: request.toolName, arguments: request.arguments, root: sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io) };
    const managedToolDecision = ruleWithStarted((some) => ruleOnCall(managedSettings.tools, ruledCall, some), commands, request.arguments);
    if (managedToolDecision.decision === "deny") {
      return { approved: false, reason: `Blocked by managed settings: ${managedToolDecision.reason}`, ...(managedToolDecision.through === undefined ? {} : { metadata: { posture: "sandbox-policy", ...goesThroughClosed(managedToolDecision.through, "company") } }) };
    }
    const allowedMode = modeInForce(managedSettings, requestedMode);
    const mode: ChatPermissionMode = isUnderRule() && allowedMode !== "plan" ? "default" : allowedMode; // a rule of the person's asks at every level (rule-places.ts)
    const activeProfile = io.getPermissionProfile?.();
    const profileToolDecision = activeProfile?.tools !== undefined
      ? ruleWithStarted((some) => profileRule(activeProfile, ruledCall, some), commands, request.arguments)
      : undefined;
    const canAsk = reachesAPerson(io, isTty);
    // A deny of the person's own that names more since an update stops no script that ran before: it goes on there, and one line says so. A search by a command is refused, because Omega's own search does the same without the closed files.
    const goesPast = profileToolDecision?.decision === "deny" && profileToolDecision.by !== "search" && !canAsk && !isOfCompany(activeProfile) && (request.reason === RULE_NAMES_CALL || profileToolDecision.isNew === true);
    const whose = ownProfileInWords(activeProfile, sandboxScopeFromIo(io) ?? process.cwd(), io.env);
    if (goesPast) ranWithoutAnswer({ decision: "deny", reason: profileToolDecision.reason, rule: profileToolDecision.rule, of: "profile", isNew: true, isUnread: false }, request.toolName, undefined, whose);
    if (goesPast && request.reason === RULE_NAMES_CALL && managedToolDecision.decision !== "ask") return { approved: true, reason: "Nothing asks about it.", reviewerId: CHAT_CONFIRM_REVIEWER };
    const standing = goesPast ? profileToolDecision.held : profileToolDecision; // an ask that held stops there what it stopped before
    const profileToolEffect = standing?.decision === "deny" || standing?.decision === "ask" ? standing.decision : undefined;
    if (profileToolEffect === "deny") {
      return { approved: false, reason: refusedByProfile(activeProfile!.name, profileToolDecision!, request.reason === RULE_NAMES_CALL), ...(profileToolDecision?.through === undefined ? {} : { metadata: { posture: "sandbox-policy", ...goesThroughClosed(profileToolDecision.through, isOfCompany(activeProfile) ? "company" : "profile") } }) };
    }
    if (builtIn === "shell_input" && mode !== "plan") { const nobody = lane !== undefined || asksAsLane() || !canAsk ? `Not typed: nobody can be asked about it here. Run it as a command of its own with shell.` : undefined; const no = nobody ?? whyNothingIsTyped(io, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io) ?? process.cwd()); return no !== undefined ? { approved: false, reason: no, reviewerId: CHAT_CONFIRM_REVIEWER } : approveNonShellTool(request, io, isTty, sandbox); } const tooLong = mode === "plan" ? undefined : refuseTooLongCommand(request, builtIn, sandbox); if (tooLong !== undefined) return tooLong;
    const asking = managedToolDecision.decision === "ask" || profileToolEffect === "ask" ? ruleForCall(ruledCall, { company: managedSettings.tools, profile: activeProfile }, goesPast ? commands : withStartedCommands(commands, request.arguments), goesPast) : undefined;
    // Without the rule this call would not have come here, or nothing would have asked because of it (tool-rules-in-force.ts).
    const onlyTheRule = asking !== undefined && request.reason === RULE_NAMES_CALL;
    const goesOn = asking !== undefined && !canAsk && !isUnderRule() && (onlyTheRule || [managedToolDecision, standing as typeof profileToolDecision].every((rule) => rule?.decision !== "ask" || rule.isNew === true));
    if (goesOn) ranWithoutAnswer(asking, request.toolName, undefined, asking.of === "profile" ? whose : undefined);
    const isPage = isWebFetchToolName(builtIn);
    // What the chat asks about an address without a rule it asks with one too, whatever the person allowed for the site.
    const web = asking === undefined || goesOn || !isPage ? undefined
      : answerToWeb(builtIn, request.arguments, chatToolApprovals, { trustedFolder: trustAllowsAutoApprovals?.() === true, fenced: true }, request.callId);
    const unasked = web?.ended() ?? web?.unasked();
    if (unasked !== undefined) return notAskedAgain(unasked);
    const objection = !isPage ? undefined : web === undefined ? "Omega cannot judge this address" : web.objection;
    // Core asks because a result this run read holds orders: no earlier answer and no rule of the chat takes the place of the person's. Full access, and a run where nobody can answer, go on as before.
    const flagged = mode === "full-access" || !canAsk ? undefined : flaggedContent(request.reason);
    const look = asking === undefined || goesOn || flagged !== undefined || request.reason.includes(TRIFECTA_EGRESS_REASON_PREFIX) || carriesMore(builtIn, request) ? undefined
      : lookOffer(builtIn, request, asking, { answers: chatToolApprovals, root: sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io) ?? process.cwd(), trustedFolder: trustAllowsAutoApprovals?.() === true, objection });
    // The question about a site that no list names is answered by the yes for that site.
    const onlyTheSite = isPage && lane === undefined && request.reason === assessWebFetchEgress(builtIn, ownField(request, "arguments"), { env: io.env ?? process.env }).reason;
    if (!isUnderRule() && ((onlyTheRule && goesOn) || (look?.covered === true && (onlyTheRule || onlyTheSite)))) {
      web?.opens();
      return { approved: true, reason: "Nothing asks about it.", reviewerId: CHAT_CONFIRM_REVIEWER };
    }
    const askedByARule = asking !== undefined && !goesOn && look?.covered !== true, forcedAskByPolicy = askedByARule || flagged !== undefined;
    const theRule = !askedByARule ? undefined
      : asking.of === "profile" && asking.isDeny === true && asking.by !== undefined ? closedOnCard(asking)
      : `${asking.of === "company" ? "your company's rules say so" : `your permission profile "${activeProfile?.name}" says so`} (${asking.isUnread ? asking.reason : asking.rule})`;
    const ruleSays = flagged === undefined ? theRule : theRule === undefined ? flagged : `${theRule}; ${flagged}`;
    if (request.reason === NAMES_PRIVATE_FILE && mode !== "full-access" && !forcedAskByPolicy) return approvePrivateRead(request, builtIn, io, isTty, sandbox, commandAnswers, trustAllowsAutoApprovals?.() === true); if (mode === "plan" && planModeRefuses(request)) {
      return {
        approved: false,
        reason: PLAN_MODE_REFUSAL_REASON,
        reviewerId: CHAT_CONFIRM_REVIEWER,
        metadata: { posture: "plan", ...toldInPlanMode(builtIn) }
      };
    }
    const never = ["path", "from", "to"].map((name) => neverByAgents(stringField(request.arguments, name))).find((one) => one !== undefined); if (never !== undefined && !vouchedReadOnly(request)) return { approved: false, reason: never, reviewerId: CHAT_CONFIRM_REVIEWER }; const none = lane === undefined ? noneAfterANo(request, foregroundIo.swarm) : undefined; if (none !== undefined) return { approved: false, reason: none, reviewerId: CHAT_CONFIRM_REVIEWER };
    if (lane === undefined && foregroundIo.swarm !== undefined) { foregroundIo.swarm.places.open = sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io) ?? process.cwd(); foregroundIo.swarm.filesAsk = mode === "default"; } const wantsAgents = forcedAskByPolicy ? undefined : orchestrationRequested?.(request) === true, many = lane === undefined ? swarmQuestion(request, foregroundIo.swarm, wantsAgents, !forcedAskByPolicy && trustAllowsAutoApprovals?.() === true) : undefined; const startsNobody = !forcedAskByPolicy && builtInToolCallName(request) === "delegate_to_society" && whyNobodyStarts(request.arguments, foregroundIo.swarm?.places) !== undefined; if (startsNobody) return { approved: true, reason: "Nothing starts: the tool answers why.", reviewerId: CHAT_CONFIRM_REVIEWER };
    if (many !== undefined && !canAsk && mode === "full-access") { // nobody is there: it goes on as it always did, and says so once
      (io.stderr ?? process.stderr).write(manyStart(many, foregroundIo.swarm?.price));
      foregroundIo.swarm?.allow(Number.POSITIVE_INFINITY, many.writes === true); foregroundIo.swarm?.allowOnPlan(Number.POSITIVE_INFINITY);
    }
    if (many !== undefined && canAsk && (isTaskTreeOrchestrationRequest(request) || mode === "full-access")) {
      if (builtInToolCallName(request) === "run_task_tree" && (forcedAskByPolicy || teamIsClosed(managedSettings.tools, activeProfile?.tools) ? planRuns(request.callId) : willBeHandedBack(request.callId))) return { approved: true, reason: "Nothing starts: a plan cannot give that many agents.", reviewerId: CHAT_CONFIRM_REVIEWER }; const said = await askBeforeMany(request, foregroundIo.swarm!, { requested: wantsAgents, isLook: secondLook.getStore()?.asked !== undefined, trusted: !forcedAskByPolicy && trustAllowsAutoApprovals?.() === true }, (question) => askedByRule(ruleSays, () => approveManyAgents(request, io, isTty, sandbox, question, foregroundIo.swarm!)));
      if (said !== undefined) return said;
    }
    if (lane === undefined && foregroundIo.swarm !== undefined) countCall(request, foregroundIo.swarm);
    if (mode === "full-access" && !keepsRule(request)) { // a rule that nobody typed is asked about there too: it holds in every later chat
      // `rm` under kernel confinement asks every time a person is there (refused where the gate cannot ask them); headless, full access approves it (confinement keeps it in the workspace). A line not checked to its end is asked about too, and refused where nobody can be asked.
      if (builtIn === "" && await isAskedEveryTime(sandbox, request)) return approveToolNotOmegas(request, io, isTty, sandbox); // lead ruling 152: not Omega's own, the same line asks
      if (SHELL_LIKE_TOOL_NAMES.has(builtIn) && (unfinishedLine(await inspectBeforeApproval(sandbox, request)) !== undefined || ((foregroundIo.operatorOutOfReach === true || foregroundIo.confirm !== undefined || hasInteractiveApprovalInput(foregroundIo, foregroundIsTty)) && await isAskedEveryTime(sandbox, request)))) {
        return askedByRule(ruleSays, () => approveTerminalCommand(request, io, isTty, approvedCommandPrefixes, sandbox, undefined, undefined, trustAllowsAutoApprovals, {
          honorRememberedApprovals: false,
          ...SHELL_LINE_ESCALATIONS
        }));
      }
      if (isOrchestrationScriptRequest(request)) { const refused = await fullAccessScriptRefusal(request, io, isTty, sandbox); if (refused !== undefined) return refused; }
      if (isWebFetchToolName(builtIn) && toolHintsCount(request)) {
        const fullAccessEgress = assessWebFetchEgress(builtIn, ownField(request, "arguments"), { env: io.env ?? process.env });
        for (const host of fullAccessEgress.hosts) {
          onEgressHostRecorded?.(host, "contacted");
        }
      }
      if (!forcedAskByPolicy) {
        return { approved: true, reason: "full-access mode: action auto-approved.", reviewerId: CHAT_CONFIRM_REVIEWER };
      }
    }

    // GATE-CMP-003 — browser autonomy is a SCOPED waiver of the per-call prompt, NOT a posture that
    // outranks the floors. It used to return `{approved:true}` for every `browser*` tool here, ahead of
    // the non-shell risk floor, ahead of the directory-trust check, and ahead of the confirm — so all
    // six provider tools annotated `readOnly:false` (click/type/fill_form/press_key/select/navigate)
    // auto-ran at the shipped default, in a directory the operator had explicitly run REDUCED, while the
    // `/browser` screen said "approval-gated on risk and permissioned per call" one line below
    // "run unattended". `browser-approval-posture.ts` holds the rule (only an explicitly `readOnly:true`
    // tool is waivable; nothing is waived in a reduced directory) and the wording every surface prints,
    // so the screen and the runtime state one rule. A non-waived request falls through to
    // `approveNonShellTool`, which rates a browser tool `high` (openWorld + destructive) and prompts —
    // and fail-closes when there is no one to ask.
    const factsForBrowser = foregroundIo.sessionToolApprovals !== undefined && lane === undefined && personAnswers(io, isTty) ? chatToolApprovals.facts : undefined; const leftOut = lane === undefined ? browserLeftOut(builtIn, request.arguments, chatToolApprovals.facts) : undefined; if (leftOut !== undefined) return notAskedAgain(leftOut); if (!forcedAskByPolicy && mode !== "plan" && toolNameLooksBrowser(builtIn) && !asksLikeWebFetch(request, factsForBrowser)) {
      const autoApproveReason = browserAutonomyAutoApproveReason({
        autonomy: browserAutonomy?.() ?? DEFAULT_CHAT_BROWSER_AUTONOMY,
        annotations: request.annotations,
        trustAllowsAutoApprovals: trustAllowsAutoApprovals?.() === true
      });
      if (autoApproveReason !== undefined) {
        return { approved: true, reason: autoApproveReason, reviewerId: CHAT_CONFIRM_REVIEWER };
      }
    }
    if (mode === "plan" && planModeRefuses(request)) {
      return {
        approved: false,
        reason: PLAN_MODE_REFUSAL_REASON,
        reviewerId: CHAT_CONFIRM_REVIEWER,
        // GATE-CT-018: a MODE refused this, not a person refusing this file. `withDeclinedWriteEnforcement`
        // reads the marker and does not record a decline, so leaving plan mode does not leave the path dead.
        metadata: { posture: "plan", ...toldInPlanMode(builtIn) }
      };
    }
    // A yes does not open a protected file to the file tools, so nobody is asked about it.
    const kept = await protectedFileRefusal(request, builtIn, sandbox);
    if (kept !== undefined) {
      const reason = sandboxPolicyRefusalReason(kept);
      return { approved: false, reason, reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "sandbox-policy", ...refusalWords(kept, reason) } };
    }
    // Omega's file tools refuse a file outside the open folder. A person at this chat can allow a change to exactly one.
    const outside = outsideFolderRefusal(request, builtIn, sandbox, asksAsLane());
    if (outside !== undefined) {
      const change = foregroundIo.sessionToolApprovals !== undefined && !json && !asksAsLane() && personAnswers(io, isTty)
        ? outsideChange(request, builtIn, sandbox, chatToolApprovals.outside, trustAllowsAutoApprovals?.() === true) : undefined;
      // A rule of the company or the profile for this file counts also when the model named it by a link.
      const ruled = change === undefined || typeof change === "string" ? []
        : [managedSettings.tools, isOfCompany(activeProfile) || activeProfile?.tools === undefined ? activeProfile?.tools : readRules(activeProfile.tools)].map((rules) => evaluateManagedToolPolicy(rules, request.toolName, change.file, undefined, undefined, [], () => [callFile(change.file)]).decision);
      if (change === undefined || typeof change === "string" || ruled.includes("deny")) {
        const reason = typeof change === "string" ? change : outside; return { approved: false, reason, reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "sandbox-policy", ...refusalWords(reason) } };
      }
      const decision = change.offer.covered && !isUnderRule() && !forcedAskByPolicy && !ruled.includes("ask") && !hasHiddenApprovalText([request.toolName, request.arguments])
        ? { approved: true, reason: `Session approval matched changes to ${change.file}.`, reviewerId: CHAT_CONFIRM_REVIEWER }
        : await askedByRule(ruleSays, () => approveFileWrite(request, io, surfaceIsTty, sandbox, json, forcedAskByPolicy || ruled.includes("ask") ? undefined : change.offer, change));
      // An answer to an earlier card that settled this one has allowed the call already, with the file as it is now.
      if (decision.approved && secondLook.getStore()?.settled === undefined) change.allow();
      return decision;
    }
    // A yes does not make a call work that names a missing file or a text that is not there: the model gets the tool's own error.
    const cannotWork = await errorOfTheCall(request, builtIn, sandboxOfTheCall(sandbox));
    if (cannotWork !== undefined) return { approved: false, reason: cannotWork.error, reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "call-error", ...(cannotWork.returned !== undefined ? { returned: cannotWork.returned } : {}) } }; if (!forcedAskByPolicy && !isUnderRule() && isAboutOwnFiles(builtIn, request.arguments)) return { approved: true, reason: "The agents made this file themselves, in their copy.", reviewerId: CHAT_CONFIRM_REVIEWER };
    // file_delete can lose a file for good: ALWAYS confirm before deleting, and FAIL CLOSED when there is no
    // way to ask (non-interactive, no confirm handler) — unlike a write, a silent delete is unsafe.
    if (builtIn === "file_delete") {
      const pathArg = stringField(request.arguments, "path") ?? "";
      let approved: boolean;
      let cause: ChatConfirmDeclineCause | undefined;
      const isFolder = await folderOrNot(sandbox, pathArg), folderWords = isFolder === true ? deleteOfFolder(request.arguments) : undefined;
      const resumeActivity = pauseChatActivity(io);
      // A recursive delete names everything that goes with the path, and the card opens on deny (approval-default-tier.ts); not of what was seen to be a file or a link.
      const recursive = ownField(request.arguments, "recursive") === true && isFolder !== false;
      const confirmRequest: ChatConfirmRequest = {
        command: recursive ? `delete ${pathArg} and everything under it` : `delete ${pathArg}`, risk: "high", factor: recursive ? "file_delete_recursive" : "file_delete", grants: [],
        detail: lane === undefined && pathArg.length > 0 && undoKeeps?.(pathArg) === true ? DELETE_CAN_BE_UNDONE : folderWords?.detail ?? DELETE_IS_FINAL,
        yes: { title: folderWords?.title ?? "delete a file", about: "file", always: `this ${folderWords?.does ?? "deletes a file"}` }
      };
      try {
        if (io.confirm !== undefined) {
          ({ approved, cause } = await askedByRule(flagged, () => confirmOutcome(io, confirmRequest)));
        } else if (hasInteractiveApprovalInput(io, isTty)) {
          approved = await askedByRule(flagged, () => confirmOnLine(io, confirmRequest,
            (lineRequest, origin) => writeOut(io, renderConfirmGate({ ...lineRequest, origin }, confirmGateOptions(io, sandbox))),
            decideConfirmChoice));
        } else {
          approved = false; // headless + no handler → fail closed (do not silently delete)
          if (isTty) cause = "no_interactive_channel";
        }
      } finally {
        resumeActivity();
      }
      return approved
        ? { approved: true, reason: `Delete approved: ${pathArg}.`, reviewerId: CHAT_CONFIRM_REVIEWER }
        : {
          approved: false,
          reason: approvalDeclineReason(`the delete of ${pathArg || "(unknown path)"}`, cause, `Delete declined: ${pathArg}.`),
          reviewerId: CHAT_CONFIRM_REVIEWER,
          ...approvalDeclineMetadata(cause)
        };
    }
    // A move or copy that replaces an existing file destroys it like a delete: the card names and shows
    // the file and offers once or deny only (no remembered grant skips it). /undo keeps it as it keeps a deleted file, and a move's source too.
    const moveOverwrite = builtIn === "file_move" ? fileMoveOverwriteTarget(request.arguments) : undefined;
    const moveOverwritePlan = moveOverwrite !== undefined ? await planFileMoveOverwrite(sandbox, moveOverwrite) : undefined;
    if (moveOverwritePlan !== undefined) {
      const { from, to, copy } = moveOverwritePlan.target; return askedByRule(flagged, () => approveFileMoveOverwrite(request, io, isTty, sandbox, moveOverwritePlan, undoKeeps?.(to) === true && (copy || undoKeeps?.(from) === true)));
    }
    // X5: a file_write is diff-reviewed (apply/reject) in an interactive session; non-interactively it
    // requires an explicit confirmation handler and otherwise fails closed.
    // Only OMEGA's own file tools take the two edit branches below. An imported, forged or team-written tool
    // can carry the same name (an MCP server called `edit` with a `file` tool becomes `edit_file`), and it must
    // not borrow the diff card (whose preview would misdescribe it) or the `/mode auto-edit` skip (it writes
    // outside Omega's sandbox). Built-in edit tools carry Omega's built-in identity; anything else falls through
    // to the generic tool gate, which rates a *_write / edit_* name destructive and always asks.
    const ownFileTool = builtIn === "file_write" || builtIn === "edit_file"; /** A file that starts something later is asked about at every level but full access. */ const startsLater = ownFileTool && mode === "auto-edit" && personAnswers(io, isTty) && goesOnFrom(sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), stringField(request.arguments, "path")) !== undefined;
    // "2" on an earlier card of an edit, a new file or a rename: it covers this one in the folders that card named.
    const editOffer = HELD.edits && !forcedAskByPolicy && (ownFileTool || isOwnFileMove(request)) && lane === undefined && personAnswers(io, isTty) && trustAllowsAutoApprovals?.refused?.() !== true
      ? answerToEditRequest(request, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), chatToolApprovals, trustAllowsAutoApprovals?.() === true, ((held) => !chatShellConfined(held) && !chatShellUnconfined(held))(describedOnce(sandbox)), undoKeeps) : undefined;
    const editCovered = editOffer?.covered === true && !forcedAskByPolicy && !hidesInEdit(request);
    const fileQuestion = (tool: "file_write" | "edit_file") => ({ tool, callId: String(request.callId), args: request.arguments, sandbox, isPerson: personAnswers(io, isTty), warn: (line: string) => { (io.stderr ?? process.stderr).write(`${line}\n`); }, isSettled: () => secondLook.getStore()?.settled !== undefined }), editApproved = { approved: true, reason: `Session approval matched edits in ${editOffer?.card.place ?? "this folder"}.`, reviewerId: CHAT_CONFIRM_REVIEWER };
    /** Where several files of one answer can be one question, and what still asks about each of them. */
    const whereSeveral = () => ({
          ...editsWhere(sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io) ?? "", chatToolApprovals, trustAllowsAutoApprovals?.() === true, !chatShellConfined(sandbox) && !chatShellUnconfined(sandbox), undoKeeps), level: mode,
          // A rule can name a path, so it is asked for each file.
          asksAlone: (args: ToolApprovalRequest["arguments"]) => hidesInEdit({ ...request, arguments: args }) || readingRules(() => ruleOver({ ...request, arguments: args }, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io))) !== undefined
            || ruleForCall({ ...ruledCall, arguments: args }, { company: managedSettings.tools, profile: activeProfile }) !== undefined
            || [managedSettings.tools, activeProfile?.tools].some((tools) => tools !== undefined && ["ask", "deny"].includes(evaluateManagedToolPolicy(tools, request.toolName, stringField(args, "path") ?? undefined).decision))
    });
    if (ownFileTool && builtIn === "file_write") {
      // auto-edit mode auto-approves the write (the sandbox anti-leak still governs WHERE it can write).
      // Otherwise the normal diff-review/confirm path runs.
      return mode === "auto-edit" && !forcedAskByPolicy && !startsLater
        ? { approved: true, reason: "auto-edit mode: in-workspace file edit auto-approved.", reviewerId: CHAT_CONFIRM_REVIEWER }
        : editCovered ? editApproved : askAboutNewFiles(request, !HELD.newFiles || editOffer === undefined || forcedAskByPolicy || isUnderRule() ? undefined : whereSeveral(), io, (several) => askAboutTheFileAsItIs(fileQuestion(builtIn), editOffer, (offer) => askedByRule(ruleSays, () => approveFileWrite(request, io, surfaceIsTty, sandbox, json, offer, undefined, offer === editOffer ? several : undefined))));
    }
    // F4 — `edit_file` is a file edit like `file_write`: auto-edit mode runs it (the posture promises
    // "file edits auto-approved; delete & shell still ask"), otherwise the card shows the diff.
    if (ownFileTool && builtIn === "edit_file") {
      return mode === "auto-edit" && !forcedAskByPolicy && !startsLater
        ? { approved: true, reason: "auto-edit mode: in-workspace file edit auto-approved.", reviewerId: CHAT_CONFIRM_REVIEWER }
        : editCovered ? editApproved : askAboutChangedFiles(request, !HELD.changedFiles || editOffer === undefined || forcedAskByPolicy || io.confirm === undefined || isUnderRule() ? undefined : whereSeveral(), (several) => askAboutTheFileAsItIs(fileQuestion(builtIn), editOffer, (offer) => askedByRule(ruleSays, () => approveFileEdit(request, io, isTty, sandbox, offer, offer === editOffer ? several : undefined))));
    }
    if (editCovered) return editApproved;
    // `run_orchestration_script` asks with a card that shows every byte of the script (escaped), pins its
    // sha256 and offers once or deny only. The tool carries no built-in identity, so this keys on its name and its
    // provenance source; a tool that copies both gets this stricter card, which grants it nothing more.
    if (isOrchestrationScriptRequest(request)) {
      return askedByRule(flagged, () => approveOrchestrationScript(request, io, isTty, sandbox, getOrchestrationRoster, context));
    }
    if (isTaskTreeOrchestrationRequest(request)) { if (!forcedAskByPolicy && keptRunIn(request.arguments) !== undefined) return { approved: true, reason: "No agent starts: the person sees kept files again.", reviewerId: CHAT_CONFIRM_REVIEWER };
      if (builtInToolCallName(request) === "run_task_tree" && (forcedAskByPolicy || teamIsClosed(managedSettings.tools, activeProfile?.tools) ? planRuns(request.callId) : willBeHandedBack(request.callId))) return { approved: true, reason: "Nothing starts: a plan cannot give that many agents.", reviewerId: CHAT_CONFIRM_REVIEWER }; /* handed back by the tool: nobody has to decide */ return askedByRule(flagged, () => approveTaskTreeOrchestration(request, io, isTty, sandbox, {
        requested: !forcedAskByPolicy && lane === undefined && orchestrationRequested?.(request) === true,
        trusted: !forcedAskByPolicy && trustAllowsAutoApprovals?.() === true, // under a rule it asks each time, so its card offers no more
        // The yes "for this chat": it ends with the chat, also when the tools are made anew. Lanes' own edits and commands ask.
        session: lane?.orchestration ?? chatToolApprovals.helpersThat(writersOf(request, foregroundIo.swarm) !== undefined), teamsMayGrow: chatToolApprovals.sources.teamsMayGrow?.() === true, writers: writersOf(request, foregroundIo.swarm)?.do, readOnlyMcp: !forcedAskByPolicy && trustAllowsAutoApprovals?.() === true ? foregroundIo.swarm?.readOnlyMcpSummary(true) : undefined, wasRead: () => foregroundIo.swarm?.places.isShown(request.arguments)
      }));
    }
    // B4 — `terminal_exec` and the shell-like tools (`shell` and its aliases, SHELL_LIKE_TOOL_NAMES)
    // BOTH carry a real command line and both get the SAME content-based risk classification below, so
    // `pwd` auto-runs and `chmod 777 …` gates no matter which of the two overlapping tools the model
    // reached for. Before this fix, only the literal name `terminal_exec` got classified by content;
    // `shell` fell through to `approveNonShellTool`, which trusts the tool's STATIC `risk: "high"`
    // annotation and therefore gated EVERY shell command regardless of what it actually did — verified
    // live: `ls -la` via `terminal_exec` auto-ran while the textually-identical-risk `pwd` via `shell`
    // sat prompting for 3m45s on the same screen (RELEASE-READINESS-200.md BLOCKER 4). Only
    // `terminal_exec` gets to consult the REMEMBERED approvals (session prefixes, durable "always"
    // rules) though: it is a structured binary+argv call the sandbox execs directly (no shell
    // evaluation), so a prefix/rule earned there is narrow by construction. `shell` runs the resolved POSIX shell with `-lc
    // <command>` — it can pipe, redirect, and chain — so an approval earned by one must never silently
    // authorize the other (see the isolation test "does not let session command prefixes approve
    // non-terminal tools" in approval-gate.test.ts, which this change keeps green by construction: the
    // shell-like branch below never touches approvedCommandPrefixes/durableApprovalRules at all).
    // F7 — a terminal_exec whose `command` is a whole shell line (`npm test && curl … | sh`) runs through
    // bash (`chatTools` in agent-runtime.ts sets `terminalExecShellLines: "shell"`), so it is NOT the
    // structured call this branch trusts: it falls through to the shell-like branch below, where a
    // session prefix earned by `npm test` can never approve the chained line. Same predicate the tool
    // uses to decide, so the gate grades exactly what will run.
    // A tool that only looks: its own card, and a yes for this site or this folder. Everything else asks each time.
    // The card of a command keeps all that it says without this: its folder, its input, the files outside. Only the answers for later are gone.
    if (flagged !== undefined && SHELL_LIKE_TOOL_NAMES.has(builtIn)) {
      const isLine = builtIn !== "terminal_exec" || terminalExecArgumentsNeedShell(request.arguments);
      return askedByRule(ruleSays, () => approveTerminalCommand(request, io, isTty, () => [], sandbox, undefined, undefined, trustAllowsAutoApprovals, {
        honorRememberedApprovals: false, asksFarActs: true, isFlagged: true, ownChat: isChatItself(context, io),
        ...(isLine ? SHELL_LINE_ESCALATIONS : { escalateFileWrites: true })
      }));
    }
    if (look !== undefined && forcedAskByPolicy) {
      const hosts = isWebFetchToolName(builtIn) ? assessWebFetchEgress(builtIn, ownField(request, "arguments"), { env: io.env ?? process.env }).hosts : [];
      const answered = web?.asks();
      const { approved, cause, saidNo } = await requestChatConfirmationOutcome(io, isTty, {
        ...look.request, risk: "moderate", factor: "tool_rule", tool: request.toolName,
        ...(look.request.onApprovalScope === undefined ? {} : { onApprovalScope: (scope) => {
          look.request.onApprovalScope?.(scope);
          if (scope === "session") for (const host of hosts) onEgressHostRecorded?.(host, "session_grant");
        } })
      });
      if (approved) web?.opens();
      else if ((saidNo === true || cause === "denied") && secondLook.getStore()?.words === undefined) answered?.("no");
      if (approved) for (const host of hosts) onEgressHostRecorded?.(host, "contacted");
      return approved
        ? { approved: true, reason: `Approved after policy confirmation (${asking!.reason}).`, reviewerId: CHAT_CONFIRM_REVIEWER }
        : { approved: false, reason: `Declined policy confirmation (${asking!.reason}).`, reviewerId: CHAT_CONFIRM_REVIEWER, ...approvalDeclineMetadata(cause) };
    }
    if (forcedAskByPolicy) {
      if (builtIn === "terminal_exec" || SHELL_LIKE_TOOL_NAMES.has(builtIn)) {
        const cmdArgs = typeof request.arguments === "object" && request.arguments !== null ? request.arguments as Record<string, unknown> : {};
        const rawCmd = typeof cmdArgs["command"] === "string" ? cmdArgs["command"] : "";
        const plan = builtIn === "terminal_exec" ? terminalExecPlanOf(cmdArgs) : undefined, [program = rawCmd, ...words] = plan?.kind === "argv" ? plan.argv : [];
        const shellLine = builtIn !== "terminal_exec" || terminalExecArgumentsNeedShell(request.arguments);
        const inspection = await sandbox.inspectCommand?.(
          shellLine ? { command: shellExecutableForSandbox(
            resolveShellForTarget({}, shellResolutionTarget(sandbox)),
            shellResolutionTarget(sandbox)
          ), args: ["-lc", rawCmd] } : { command: program, args: words }
        );
        if (inspection?.refusal !== undefined) {
          return { approved: false, reason: inspection.refusal, reviewerId: CHAT_CONFIRM_REVIEWER };
        }
        if (await isAskedEveryTime(sandbox, request)) {
          return askedByRule(ruleSays, () => approveTerminalCommand(request, io, isTty, approvedCommandPrefixes, sandbox, undefined, undefined, trustAllowsAutoApprovals, {
            honorRememberedApprovals: false,
            ...SHELL_LINE_ESCALATIONS
          }));
        }
      }
      if (builtIn === "" && (unfinishedLine(await inspectBeforeApproval(sandbox, request)) !== undefined || (!askedByARule && await isRefusedByInspection(sandbox, request, io)))) return approveToolNotOmegas(request, io, isTty, sandbox); const policyLabel = managedToolDecision.decision === "ask"
        ? `Managed settings require approval: ${managedToolDecision.reason}`
        : !askedByARule ? FLAGGED_CONTENT_FACTOR : `Permission profile "${activeProfile!.name}" requires approval for ${request.toolName}`;
      const allFields = toolTargetLine ? undefined : nonShellFullArgsDetail(request, ""); // a call without a command or a path is told by its other fields
      const confirmOutcome = await requestChatConfirmationOutcome(io, isTty, {
        command: toolTargetLine ? `${request.toolName}: ${toolTargetLine}` : request.toolName,
        ...(allFields === undefined ? {} : { detail: allFields, ...(hasHiddenApprovalText([request.toolName, request.arguments]) ? { hasHiddenControlCharacters: true } : {}) }),
        risk: "high",
        factor: policyLabel,
        tool: request.toolName,
        grants: [],
        yes: {
          ...(commandTargetLine === "" ? { title: `use ${request.toolName}` } : {}),
          ...(ruleSays === undefined ? {} : { always: besideRule(await reasonOfCommand(request, sandbox), ruleSays) })
        }
      });
      return confirmOutcome.approved
        ? { approved: true, reason: `Approved after policy confirmation (${policyLabel}).` }
        : { approved: false, reason: `Declined policy confirmation (${policyLabel}).`, reviewerId: CHAT_CONFIRM_REVIEWER, ...approvalDeclineMetadata(confirmOutcome.cause) };
    }
    // What an administrator allowed: only where no rule asks, and never in the place of an own stop of this gate (managed-tool-allowance.ts).
    const managedAllow = asking !== undefined ? undefined : managedAllowRulesInForce(mode, request, managedSettings.tools, activeProfile?.tools);
    if (builtIn === "terminal_exec" && !terminalExecArgumentsNeedShell(request.arguments)) {
      // `escalateFileWrites` without `escalateCommandSubstitution` = the WRITER COMMANDS only
      // (`tee`, `cp`, `sed -i`, `dd of=`, …), which write through argv. A bare `>` here is a literal
      // argument to a binary the sandbox execs directly — it redirects nothing, and prompting for it
      // would be a false alarm.
      return approveTerminalCommand(request, io, isTty, approvedCommandPrefixes, sandbox, commandAnswers,
        lane === undefined ? durableApprovalRules : undefined, trustAllowsAutoApprovals, { escalateFileWrites: true, asksFarActs: true, editsRun: mode === "auto-edit", allowedByPerson, managedAllow, search: heldSearch(context, request), ownChat: isChatItself(context, io) });
    }
    if (SHELL_LIKE_TOOL_NAMES.has(builtIn)) {
      // A line without shell syntax starts the same program with the same words as `terminal_exec` does, so a yes for exactly this
      // line counts for both. Never a prefix: what may follow it here is a line that a shell reads.
      return approveTerminalCommand(request, io, isTty, approvedCommandPrefixes, sandbox, commandAnswers, lane === undefined ? durableApprovalRules : undefined, trustAllowsAutoApprovals, {
        honorRememberedApprovals: trustAllowsAutoApprovals?.() === true && remembersExactLine(builtIn, request.arguments), onlyExactLine: true, asksFarActs: true, editsRun: mode === "auto-edit", allowedByPerson, managedAllow, search: heldSearch(context, request), ownChat: isChatItself(context, io),
        ...(builtIn === "terminal_exec" && lane === undefined ? { partsFrom: allowedByPerson } : {}),
        ...SHELL_LINE_ESCALATIONS
      });
    }
    // Only a chat that hands in its answers also notes what was read and when the person sends a message (card-facts.ts).
    // The card before this one was answered just now, and its answer can be the one for all: its call notes it first.
    if (secondLook.getStore()?.asked !== undefined && WEB_CALLS.has(builtIn)) await othersEnd();
    const webOffer = HELD.pages && foregroundIo.sessionToolApprovals !== undefined && lane === undefined && personAnswers(io, isTty) && trustAllowsAutoApprovals?.refused?.() !== true
      ? answerToWeb(toolNameLooksBrowser(builtIn) && asksLikeWebFetch(request, factsForBrowser) && opensWebAddress(request.arguments) ? "web_fetch" : builtIn, request.arguments, chatToolApprovals, { trustedFolder: trustAllowsAutoApprovals?.() === true, fenced: true }, request.callId, toolNameLooksBrowser(builtIn)) : undefined;
    return builtIn === ""
      ? approveToolNotOmegas(request, io, isTty, sandbox, trustAllowsAutoApprovals, lane === undefined ? sessionApprovedNonShellCommands : undefined, lane === undefined ? durableApprovalRules : undefined, cardSources(), managedAllow, !forcedAskByPolicy && lane === undefined)
      : approveNonShellTool(request, io, isTty, sandbox, trustAllowsAutoApprovals, lane === undefined ? sessionAllowedFetchHosts : undefined, onEgressHostRecorded, lane === undefined ? sessionApprovedNonShellCommands : undefined, lane === undefined ? durableApprovalRules : undefined, editOffer, webOffer, cardSources(), managedAllow);
  }
  return async (request: ToolApprovalRequest, context?: OrchestrationApprovalContext): Promise<ToolApprovalDecision> => {
    // Any other line can be the refused change in another dress: it is not even asked about.
    if (isAboutRefusedFiles() && (namesRefusedFile(commandLineFromArgs(request.arguments)) || !onlyRunsTheProject(sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(foregroundIo), commandLineFromArgs(request.arguments), stringField(request.arguments, "cwd")))) return { approved: false };
    const rule = readingRules(() => ruleOver(request, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(foregroundIo)));
    const look: SecondLook = {
      // Bound to whoever asks now: the queue of cards runs it later, and a helper's call must not be judged as the chat's.
      again: AsyncResource.bind(async () => {
        const dry: SecondLook = { again: async () => undefined, asked: false };
        const decision = await underRule(rule, () => secondLook.run(dry, () => approveTool(request, context)));
        return dry.asked === true || (rule !== undefined && decision.approved) ? undefined : decision;
      })
    };
    const decision = await decidedUnderRule(rule, () => secondLook.run(look, () => approveTool(request, context)), async () => {
      const line = commandLineFromArgs(request.arguments) ?? stringField(request.arguments, "path");
      return (await requestChatConfirmationOutcome(foregroundIo, foregroundIsTty, { command: line ?? String(request.toolName), risk: "high", factor: "place_of_a_rule", tool: String(request.toolName), yes: { title: `use ${request.toolName}` } })).approved;
    });
    const said = look.settled ?? withWordsOfPerson(rule === undefined ? decision : withRuleNamed(decision, rule), look.words), { swarm } = foregroundIo;
    if (swarm !== undefined && currentLaneApprovalScope() === undefined) {
      // A no to one way of starting agents is a no to all of them. What the person wrote on the card in its place is a new order.
      if (!said.approved && look.saidNo === true && startsAgents(request)) swarm.refuse();
      else if (look.words !== undefined && startsAgents(request)) swarm.personWrote(look.words);
      swarm.decided(request.callId, said.approved);
    }
    return said;
  };
}

/** The word that a search runs with Omega's exclusions in it ({@link heldSearch}). */
interface HeldSearch { readonly isKeptOut: () => void }

/** What {@link confirmOutcome} knows of the call it asks about. `asked` is there in a look without a card, and says whether one was needed. */
interface SecondLook {
  readonly again: () => Promise<ToolApprovalDecision | undefined>;
  asked?: boolean;
  /** The decision that came while the card waited. */
  settled?: ToolApprovalDecision;
  /** What the person wrote on the card in place of a yes. */
  words?: string | undefined;
  /** The person was asked and said no, without words of their own. */
  saidNo?: boolean;
}

/**
 * How the gate grades a command line that BASH evaluates when a MODEL tool issued it — the `shell`
 * tool and a `terminal_exec` whose `command` is a whole shell line (F7). One definition, so the two
 * cannot drift apart. The operator's `!` quick shell grades with {@link QUICK_SHELL_ESCALATIONS}
 * instead: it deliberately omits `escalateFileWrites`, because GATE-CT-018 is about a MODEL landing a
 * write the operator had declined — the operator typing their own redirect (`! echo hi > out.txt`) is
 * the consent, and re-prompting for it is the Task-4 regression this split repairs. Redirects to a
 * PROTECTED path are still refused by the sandbox guard on every path, before escalation is consulted.
 */
export const SHELL_LINE_ESCALATIONS = {
  // `shell` bash-evaluates its command string; `terminal_exec` never does. `$(...)`/backtick
  // command substitution is therefore a payload the string-level classifier cannot see into on
  // the shell path ONLY (e.g. `echo $(cat ~/.aws/credentials)` reads as plain `echo` — "low" —
  // to every pattern above). This is the one capability `shell` has that `terminal_exec`
  // structurally cannot, so it is the one thing this widened classification must escalate
  // ADDITIONALLY beyond what `terminal_exec` already checks.
  escalateCommandSubstitution: true,
  // `shell` runs the resolved POSIX shell with `-lc <line>`: its redirects redirect. GATE-CT-018.
  escalateFileWrites: true,
  shellEvaluatesCommand: true
} as const satisfies TerminalCommandEscalationOptions;

/**
 * The escalation factors the safety net can raise on a command the classifier rated auto-approvable.
 * The two `unresolvable_*` factors come from the sandbox's shell-line guard (`inspectCommand`): part
 * of the line is decided only when bash runs it, so the sandbox cannot check it in advance and a
 * person must.
 */
export type TerminalCommandEscalation =
  | "unknown_destructive_shape"
  | "opaque_or_egress_shape"
  | "changes_what_is_remembered"
  | "command_substitution_shape"
  | "writes_workspace_file"
  | "untrusted_artifact_execution"
  | "outside_workspace_path" | typeof NAMES_PRIVATE_FILE
  | SandboxCommandUnresolved["factor"];

/**
 * The process a shell-like tool call will ask the sandbox to spawn: `terminal_exec`'s own planner and spawn shape, or
 * the `shell` tool's `<shell> -lc <command>`. A tool that is not Omega's own and carries a command line runs elsewhere, so
 * it is inspected as `<shell> -lc <line>`, the widest reading: Omega's own tools' refusals and asks are its floor.
 */
function sandboxSpawnForRequest(request: ToolApprovalRequest, sandbox?: LocalSandbox): SandboxRunCommand | undefined {
  const builtIn = builtInToolCallName(request), ownTool = builtIn === "shell" || builtIn === "terminal_exec", line = commandLineFromArgs(request.arguments);
  const command = stringField(request.arguments, "command");
  const stdin = stringField(request.arguments, "stdin");
  const shellExecutable = (starts = true): string => { // `starts: false`: the line is only read here, so the shell need not be installed
    const target = sandbox === undefined ? "sandbox" : shellResolutionTarget(sandbox);
    return shellExecutableForSandbox(resolveShellForTarget(starts ? {} : { hasExecutable: () => true }, target), target);
  };
  if (builtIn === undefined && command !== undefined && line.trim().length > 0) {
    return { command: shellExecutable(false), args: ["-lc", line], cwd: stringField(request.arguments, "cwd") ?? ".", ...(stdin !== undefined ? { stdin } : {}) }; // lead ruling 152
  }
  if (!ownTool || command === undefined || command.trim().length === 0) return undefined;
  const cwd = stringField(request.arguments, "cwd") ?? ".";
  if (builtIn === "shell") return { command: shellExecutable(), args: ["-lc", command], cwd, ...(stdin !== undefined ? { stdin } : {}) };
  if (builtIn !== "terminal_exec") return undefined;
  // The words that the tool will start.
  const plan = terminalExecPlanOf(request.arguments);
  if (plan === undefined) return undefined;
  const argv = terminalExecSpawnArgv(plan, plan.kind === "shell" ? shellExecutable() : undefined);
  return argv[0] === undefined ? undefined : { command: argv[0], args: argv.slice(1), cwd, ...(stdin !== undefined ? { stdin } : {}) };
}

/**
 * Ask the sandbox what it would do with this call BEFORE anyone is prompted: a denylisted program or
 * a protected path anywhere in the line is refused outright (no prompt can approve it into running),
 * and what the guard cannot resolve statically must be asked about. Undefined when the sandbox cannot
 * say (a test double, an imported tool).
 */
export async function inspectBeforeApproval(sandbox: LocalSandbox, request: ToolApprovalRequest): Promise<SandboxCommandInspection | undefined> {
  const spawn = sandboxSpawnForRequest(request, sandbox);
  if (spawn === undefined || typeof (sandbox as Partial<LocalSandbox>).inspectCommand !== "function") return undefined;
  return sandbox.inspectCommand(lookFor(request.callId, spawn));
}

/** What the card of a command says without a rule: what it loses, ends, sends away or changes elsewhere. */
async function reasonOfCommand(request: ToolApprovalRequest, sandbox: LocalSandbox): Promise<string | undefined> {
  const line = commandLineFromArgs(request.arguments);
  if (line === "" || !SHELL_LIKE_TOOL_NAMES.has(builtInToolCallName(request) ?? "")) return undefined;
  const { git } = readGitWork(await inspectBeforeApproval(sandbox, request), sandboxScopeFromSandbox(sandbox)), says = git === undefined ? "" : allSaid(git);
  if (says !== "") return says;
  const root = sandboxScopeFromSandbox(sandbox), folder = root === undefined ? undefined : openFolder(root);
  const far = whomItEnds(line) ?? (mayActFar(line) ? farAct(line, await commandsStartedByCall(request, sandbox, root), commandsAreApart(sandbox)) : undefined);
  if (far !== undefined || folder === undefined) return far;
  const { factors, level } = classifyHardenedCommandRisk({ command: line });
  const factor = level === "low" ? terminalCommandEscalation(line, SHELL_LINE_ESCALATIONS) : factors[0];
  const kinds = kindsOfLine(folder, line, stringField(request.arguments, "cwd") ?? ".");
  return whyAlwaysAsked(folder, line, factor, kinds) ?? whyAsked(line, factor, kinds);
}

/**
 * Does this shell-like call run a delete program the sandbox ASKS about (`confined_file_delete`: `rm`
 * while the shell is kernel-confined), a git command that can lose work, or a line it could not check to its end? Such a call is asked every time — no mode, session grant or
 * saved rule skips it.
 */
async function isAskedEveryTime(sandbox: LocalSandbox, request: ToolApprovalRequest): Promise<boolean> {
  const inspection = await inspectBeforeApproval(sandbox, request);
  return canLoseWork(inspection) || inspection?.unresolved.some((entry) => entry.factor === "confined_file_delete" || entry.factor === UNFINISHED_LINE_FACTOR) === true || await startsReplacingPush(request, sandbox, sandboxScopeFromSandbox(sandbox));
}

/**
 * The gate's SAFETY NET, as one pure function: why a command line the risk classifier rated
 * auto-approvable must still reach the operator, or `undefined` when nothing escalates it. The
 * terminal gate below and the `!` quick shell both call this — the quick shell with
 * {@link SHELL_LINE_ESCALATIONS} for a line bash will evaluate — so a line is graded identically
 * whichever surface runs it. Every predicate is a whole-string scan, so a shape anywhere in the line
 * (after `&&`, `;`, `|`) escalates it. Only ever tightens: it never downgrades the classifier.
 */
function readCommandEscalation(
  command: string,
  options: TerminalCommandEscalationOptions = {}
): TerminalCommandEscalation | undefined {
  // SAFETY NET (the heuristic-classifier follow-up, UX §6 "unknown destructive → gate"): the core
  // classifier is pattern-based and provably misses some clearly-destructive shapes — e.g.
  // `find . -delete`, `find … -exec rm`, `dd of=…`, `shred`, `truncate -s 0`, `git clean -fd` all
  // classify as low/moderate and would otherwise auto-run. When a command the classifier rated
  // low/moderate matches a conservative destructive-shape pattern, we ESCALATE it to the gate rather
  // than auto-approving. Benign commands (cat/ls/echo/npm test) match no pattern and still auto-run.
  const scannable = stripQuotedDataHeredocBodies(command);
  if (looksUnclassifiedDestructive(scannable)) return "unknown_destructive_shape";
  if (looksUntrustedArtifactExecution(scannable, options.cwd)) return "untrusted_artifact_execution";
  if (looksOpaqueOrEgressCapable(scannable) || looksInterpreterWithStdin(scannable, options.stdin)) return "opaque_or_egress_shape";
  if (options.escalateCommandSubstitution === true && looksLikeCommandSubstitution(scannable)) {
    return "command_substitution_shape";
  }
  // GATE-CT-018 — THE SHAPE THE RISK CLASSIFIER HAS NO WORD FOR: writing a file. `echo "hi" > f.txt`
  // matches no risk pattern, so it was `low` with no factors and auto-ran, while the same bytes
  // through `file_write` were diff-reviewed and gated. That gap is what let a declined write land
  // through the shell one tool call later. A command line whose effect includes writing a workspace
  // file now reaches the SAME consent gate the file tools reach.
  if (
    options.escalateFileWrites === true
    && shellCommandWritesFiles(scannable, { shellEvaluated: options.shellEvaluatesCommand === true })
  ) {
    return "writes_workspace_file";
  }
  return options.isTyped !== true && options.isHeld !== true && ((options.asksNobody !== true && FILLS_MEMORY(scannable)) || savesAsAPerson(scannable)) ? CHANGES_MEMORY : undefined;
}

/**
 * The escalations the operator's `!` quick shell applies to a bash-evaluated line: command
 * substitution (an opaque payload the string classifier cannot see into) and the shell-evaluation
 * flag, but NOT `escalateFileWrites`. A model tool's shell line escalates writes ({@link
 * SHELL_LINE_ESCALATIONS}) because a declined write could land through it; the operator's own `!`
 * redirect to a normal file is their consent and must run without a fresh prompt (Task-4). A redirect
 * to a protected path is a separate matter — the sandbox guard refuses it before escalation runs.
 */
export const QUICK_SHELL_ESCALATIONS = {
  escalateCommandSubstitution: true,
  shellEvaluatesCommand: true,
  isTyped: true
} as const satisfies TerminalCommandEscalationOptions;

/**
 * F32 — the escalation seam the `!` quick shell hands `handleQuickShell`. A line the selected shell evaluates is
 * graded with {@link QUICK_SHELL_ESCALATIONS} (command substitution escalates; an operator redirect to
 * a normal file does not); a plain word list, spawned directly with no shell, keeps the quick shell's
 * historical safety net.
 */
export function quickShellEscalation(command: string, evaluatedByShell: boolean): TerminalCommandEscalation | undefined {
  if (evaluatedByShell) return terminalCommandEscalation(command, QUICK_SHELL_ESCALATIONS);
  return looksUnclassifiedDestructive(command) ? "unknown_destructive_shape" : undefined;
}

/** Extra gating behavior for {@link approveTerminalCommand}'s shared classifier — see the dispatcher's
 *  B4 comment for why `shell` gets a narrower set of these than `terminal_exec`. */
interface TerminalCommandApprovalOptions extends TerminalCommandEscalationOptions {
  /** Consult session-approved prefixes and saved durable "always" rules. Default true (terminal_exec's
   *  historical behavior); false withholds BOTH — required for any tool that isn't the structured,
   *  no-shell-evaluation `terminal_exec`. */
  readonly honorRememberedApprovals?: boolean;
  /** Only a yes for exactly this line counts, and no prefix: see {@link remembersExactLine}. The card offers what it would without it: for a line of a shell first once, and for the chat when it comes again. */
  readonly onlyExactLine?: boolean;
  /** Ask about the commands of far-acts.ts each time. Not in full access. */
  readonly asksFarActs?: boolean;
  /** This run read a result that holds orders ({@link flaggedContent}): every command is asked about. */
  readonly isFlagged?: boolean;
  /** The `tools.allow` rules of the managed settings, where they may count for this call. */
  readonly managedAllow?: ManagedAllowRules | undefined;
  /** For a line of `terminal_exec`: what the person allowed for single commands of that tool ({@link partsAllowed}). */
  readonly partsFrom?: AllowedByPerson;
  /** The call is a search that counts as one that may have read a secret, until its run is known to leave those files out. */
  readonly search?: HeldSearch | undefined;
  /** The level is auto-edit: changes to files of the project run without a question. */
  readonly editsRun?: boolean; /** What was allowed in the chat. A helper has no part in it, but it is not asked about a name in such a line either. */ readonly allowedByPerson?: AllowedByPerson; /** True only when the main chat agent (`omega-chat`) itself asks, never a lane or `/delegate` helper. */ readonly ownChat?: boolean;
}

/** Which of the safety net's optional escalations apply — see {@link terminalCommandEscalation}. */
export interface TerminalCommandEscalationOptions {
  /** Escalate `$(...)`/backtick command substitution to the gate — only meaningful for a tool that
   *  actually evaluates its command through a shell. */
  readonly escalateCommandSubstitution?: boolean;
  /**
   * GATE-CT-018 — escalate a command line that would WRITE a workspace file, so `echo "hi" > f.txt`
   * is gated the way `file_write` on `f.txt` is. Set on the shell-like path, where bash actually
   * evaluates the redirect; `terminal_exec` gets it too for the writer COMMANDS (`tee`, `cp`,
   * `sed -i`, …), which write through argv on any path — see `shellCommandWriteTargets`.
   */
  readonly escalateFileWrites?: boolean;
  /**
   * True when a SHELL evaluates this tool's command string, so redirect syntax in it really
   * redirects. Its own option rather than a read of `escalateCommandSubstitution`: the two happen to
   * be set together today, and a future caller flipping one must not silently change what the other
   * detects.
   */
  readonly shellEvaluatesCommand?: boolean;
  /** Optional stdin payload supplied to `terminal_exec`; interpreters fed code over stdin escalate as opaque. */
  readonly stdin?: string;
  /** Optional working directory supplied to `terminal_exec` / `shell`; interpreters running inside `.omega-artifacts/` escalate. */
  readonly cwd?: string;
  /** A person typed the line, with `!` in front. */
  readonly isTyped?: boolean;
  /** A kernel keeps the command out of `.omega`. */
  readonly isHeld?: boolean;
  /** Nobody can answer a card here. */
  readonly asksNobody?: boolean;
}

/** The line of `bash -lc LINE` when `terminal_exec` starts a shell with one. */
function lineInsideCall(request: ToolApprovalRequest): string | undefined {
  const plan = builtInToolCallName(request) === "terminal_exec" ? terminalExecPlanOf(request.arguments) : undefined;
  return plan?.kind === "argv" ? lineOfShell(plan.argv) : undefined;
}

/** What `find` says of the first of `texts` that it has an answer for. */
function firstDefined<Found>(texts: readonly string[], find: (text: string) => Found | undefined): Found | undefined {
  for (const text of texts) {
    const found = find(text);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function approveTerminalCommand(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  approvedCommandPrefixes: () => readonly string[],
  sandbox: LocalSandbox,
  commandAnswers?: SessionToolApprovals,
  durableApprovalRules?: () => readonly ApprovalRule[],
  directoryTrustAllowsAutoApprovals?: TrustOrRefusal,
  options: TerminalCommandApprovalOptions = {}
): Promise<ToolApprovalDecision> {
  // where this host cannot confine chat's shell (no Linux mount namespace), the session is REDUCED
  // for commands: nothing runs unasked, and remembered grants re-prompt, whatever the directory's trust.
  const held = describedOnce(sandbox), isConfined = chatShellConfined(held), shellUnconfined = directoryTrustAllowsAutoApprovals?.() === true && chatShellUnconfined(held);
  const trustAllowsAutoApprovals = shellUnconfined ? () => false : directoryTrustAllowsAutoApprovals;
  const trifectaEgress = request.reason.includes(TRIFECTA_EGRESS_REASON_PREFIX);
  // A remembered command approval predates this turn's data-flow evidence. Never replay it when
  // untrusted content and sensitive data have met, even if the command itself is unchanged.
  const honorRememberedApprovals = (options.honorRememberedApprovals ?? true) && !trifectaEgress;
  const command = commandLineFromArgs(request.arguments);
  // Display/classification retain the historical projection. Grants use the executor's canonical
  // argv, with every original argument byte and boundary preserved, never the display string.
  const rawCommand = commandLineFromArgs(request.arguments, true);
  const cwd = stringField(request.arguments, "cwd");
  const stdin = stringField(request.arguments, "stdin");
  const hiddenInput = hasHiddenApprovalText([rawCommand, cwd, stdin]);
  // `bash -lc LINE` as a program with arguments: the line is rated as a line of the shell tool too, and the stricter of both answers counts.
  // A very long one is asked about unread: a second rating of it would take too long.
  const given = options.shellEvaluatesCommand === true ? undefined : lineInsideCall(request), isTooLong = given !== undefined && given.length > LONGEST_RATED_LINE; const tooMany = refuseTooManyWords(request, extractShellPathCandidates); if (tooMany !== undefined) return { ...tooMany, reviewerId: CHAT_CONFIRM_REVIEWER };
  const inside = isTooLong ? undefined : given, texts = inside === undefined ? [command] : [command, inside];
  const behindCd = (): string | undefined => firstDefined(texts, (text) => placeBehindCd(text, cwd, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io)));
  // Files outside that the line writes: where a person can say yes to them, the yes opens exactly these for exactly this run.
  const opens = personAnswers(io, isTty) ? filesToOpen(rawCommand, cwd, held) : undefined;
  const stays = options.shellEvaluatesCommand === true && command === rawCommand && personAnswers(io, isTty) && isConfined && !trifectaEgress && directoryTrustAllowsAutoApprovals?.() === true && options.ownChat === true ? waysThatStay(sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), command, cwd) : undefined;
  const outsidePath = outsideWorkspacePathForCommand(request, sandbox, io, stays) ?? (personAnswers(io, isTty) ? behindCd() : undefined) ?? (stays !== undefined && stays.size > 0 ? undefined : await outsideAsTheShellReads(sandboxSpawnForRequest(request, sandbox), sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io))) ?? opens?.[0]?.file;
  // The card names the first place that is one. What is only text of a program is passed over there, and asked about all the same.
  const namedPlace = outsidePath === undefined || !isTextOfProgram(command, outsidePath) ? outsidePath
    : outsideWorkspacePathForWorkspace(request, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), (place) => isTextOfProgram(command, place) || (place === "/" && !namesTheTop(command)));
  const isOneOf = (files: typeof opens, named: string): boolean => {
    if (files === undefined || files.length === 0) return false;
    const word = named.split(" -> ")[0] ?? named, root = sandboxScopeFromSandbox(sandbox) ?? ".", at = path.resolve(root, cwd ?? ".", expandKnownHomeToken(word) ?? word);
    if (placeElsewhere(at, [path.resolve(root)]) !== undefined) return false; // a yes opens no file there, and before it nobody looks there
    const place = realFolder(at);
    return files.some(({ file }) => file === place || path.dirname(file) === place) === true; // `cp a.txt ../other` names the folder
  };
  const stdinEscalated = texts.some((text) => looksInterpreterWithStdin(text, stdin));
  const untrustedArtifactEscalated = texts.some((text) => looksUntrustedArtifactExecution(stripQuotedDataHeredocBodies(text), cwd));
  // Keep original input in detail: the card's existing sanitizer and whole-request
  // pager handle it, and its review ledger withholds grants until every row is shown.
  // Do not fold, trim or clip stdin before that completeness check.
  const detailLines = [
    // The question of the full-screen chat names the open folder itself.
    ...(cwd !== undefined && !(io.confirm !== undefined && isOpenFolder(sandboxScopeFromIo(io), cwd)) ? [`cwd: ${cwd}`] : []),
    ...(opens ?? []).map(({ file }) => `writes outside workspace: ${file}`), ...(opens === undefined ? [] : placesNotRead(rawCommand)).map((word) => `stays closed, only the shell can read it: ${word}`),
    ...(namedPlace !== undefined && !isOneOf(opens, namedPlace) ? [`outside workspace: ${namedPlace}`] : []), ...(summarizeShellHeredocs(command) !== undefined ? [summarizeShellHeredocs(command)!] : []),
    ...(stdin !== undefined ? [`stdin:\n${stdin}`] : []),
    ...(trifectaEgress ? [whatWasRead(request.reason)] : []),
    ...(shellUnconfined ? [NOT_HELD_HERE] : [])
  ];
  const asWords = options.onlyExactLine === true && honorRememberedApprovals ? wordsOfPlainLine(builtInToolCallName(request), request.arguments) : undefined;
  const grantArgv = asWords !== undefined ? { command: asWords[0]!, args: asWords.slice(1), cwd } : honorRememberedApprovals || commandAnswers !== undefined ? sandboxSpawnForRequest(request, sandbox) : undefined;
  const canonicalArgv = grantArgv === undefined ? undefined : [grantArgv.command, ...(grantArgv.args ?? [])];
  const answerLine = canonicalArgv === undefined ? rawCommand : commandApprovalPrefix(canonicalArgv);
  const answerKey = commandAnswerKey(asWords !== undefined ? "terminal_exec" : String(request.toolName), canonicalArgv ?? [rawCommand], path.normalize(grantArgv?.cwd ?? cwd ?? "."), stdin);
  if (command.length === 0) {
    // Empty previews used to auto-approve every non-shell approval request. For terminal_exec this is
    // malformed rather than useful, so route it through the fail-closed confirmation path too.
    return approveNonShellTool(request, io, isTty, sandbox);
  }
  // The sandbox's own verdict comes first: a refusal is final (the sandbox would refuse it at run time
  // whatever anyone answered), so it is never put to the operator as a question. `posture` marks it
  // as policy, not a person declining, so the declined-write ledger does not record it.
  const inspection = await inspectBeforeApproval(sandbox, request), refusal = inspection?.refusal ?? unfinishedLineRefusal(inspection, io);
  if (refusal !== undefined) {
    // Said as what it is: a POLICY refusal before any prompt — never "the approval gate refused it"
    // (persona sim cautious-delete: the answer blamed a prompt the operator never saw). The model reads it in plain words.
    const reason = sandboxPolicyRefusalReason(refusal);
    return { approved: false, reason, reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "sandbox-policy", ...(wordsForStartOutside(refusal, rawCommand, cwd, sandbox) ?? refusalWords(refusal, reason, rawCommand)) } };
  }
  // Where the system holds the writes of a command inside the open folder, a yes does not let it write outside.
  const refusedOutside = outsideWriteRefusal(rawCommand, cwd, held);
  // For what a command needs only in between it has a folder of its own: no question about `/tmp`, unless the same line comes again.
  const temporary = opens === undefined ? undefined : temporaryFilesRefusal(opens, sandbox), started = temporary === undefined ? undefined : sandboxSpawnForRequest(request, sandbox);
  const notAsked = opens === undefined ? refusedOutside : started !== undefined && comesFirst(sandbox, started) ? temporary : undefined;
  if (notAsked !== undefined) {
    const { reason, ...words } = notAsked;
    return { approved: false, reason, reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "sandbox-policy", ...words } };
  }
  // A zsh line outside the subset zsh and bash read the same way is never vouched for, whether or not
  // this sandbox can inspect lines: Docker and remote sandboxes with no policy skip the line guard.
  // A protected file the line lists or loads is named on the card, so the person knows what they are asked about.
  const named = (inspection?.unresolved ?? []).flatMap((entry) => (entry.path !== undefined ? [`protected path: ${entry.path} (${entry.detail})`] : entry.detail.startsWith("a path through a share of this computer") ? [entry.detail] : []));
  const spawn = sandboxSpawnForRequest(request, sandbox);
  const zshDivergence = spawn === undefined ? undefined : zshCommandLineDivergence([spawn.command, ...(spawn.args ?? [])]);
  // `npm install` that brings what the lock file names is rated like `npm ci`, in a trusted folder where commands are held.
  const asLockFileSays = (line: string): string | undefined => trustAllowsAutoApprovals?.() === true && chatShellConfined(held) ? asLocked(openFolder(sandboxScopeFromSandbox(sandbox) ?? "."), line, cwd, commandAnswers?.facts.knownSince) : undefined;
  const light = options.shellEvaluatesCommand === true && command === rawCommand && personAnswers(io, isTty) && trustAllowsAutoApprovals?.() === true && isConfined && options.ownChat === true ? withoutHarmlessLooks(command, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), cwd) : undefined;
  const { git, others } = readGitWork(inspection, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), personAnswers(io, isTty) ? besideTheFolder(request, sandbox, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), command) : undefined), found = git === undefined && trustAllowsAutoApprovals?.() === true ? await extractionsOfCall(sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), options.shellEvaluatesCommand === true ? command : answerLine, cwd) : undefined, extractions = personAnswers(io, isTty) ? askedAbout(found) : undefined, judged = git?.outline ?? ratedWithout(extractions) ?? dryClean(command) ?? asLockFileSays(command) ?? light ?? command, unresolved = (light === undefined || git !== undefined ? others : readGitWork(await inspectBeforeApproval(sandbox, { ...request, arguments: { ...request.arguments, command: light } }), sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io)).others)[0]
    ?? (zshDivergence !== undefined ? { factor: "unresolvable_shell_construct" as const, detail: zshDivergence } : undefined);
  // A program that an option of git names (`git clone --upload-pack=…`), as the sandbox's guard reads it.
  const gitStarts = (inspection?.unresolved ?? []).flatMap((entry) => entry.detail.startsWith("git starts ") ? [entry.detail] : []);
  const detail = [...named, ...gitStarts, ...detailLines].join("\n");
  // `rm` under kernel confinement: asked EVERY time, named as itself on the card, once/deny only.
  const confinedDelete = inspection?.unresolved.find((entry) => entry.factor === "confined_file_delete"), unfinished = unfinishedLine(inspection), sayYes = unfinished === undefined || spawn === undefined ? undefined : yesToUnfinishedLine(sandbox, spawn, io);
  const baseAssessment = rateLineWhereItRuns(isConfined, () => classifyOmegaCommandRisk(judged));
  const hardenedAssessment = rateLineWhereItRuns(isConfined, () => classifyHardenedCommandRisk({
    command: judged,
    ...(stdin !== undefined ? { stdin } : {})
  }));
  const argvLine = git === undefined ? quotedCommandLineFromArgs(request.arguments) : undefined, ratedArgvLine = argvLine === undefined ? undefined : asLockFileSays(argvLine) ?? argvLine;
  const argvAssessment = ratedArgvLine === undefined ? undefined : rateLineWhereItRuns(isConfined, () => classifyHardenedCommandRisk({ command: ratedArgvLine, ...(stdin !== undefined ? { stdin } : {}) }));
  const judgedInside = inside === undefined ? undefined : git?.outline ?? inside;
  const insideAssessments = judgedInside === undefined ? [] : [
    rateLineWhereItRuns(isConfined, () => classifyOmegaCommandRisk(judgedInside)),
    rateLineWhereItRuns(isConfined, () => classifyHardenedCommandRisk({ command: judgedInside, ...(stdin !== undefined ? { stdin } : {}) }))
  ];
  const assessment = {
    level: [hardenedAssessment, ...(argvAssessment === undefined ? [] : [argvAssessment]), ...insideAssessments].reduce((level, one) => maxOmegaRisk(level, one.level), baseAssessment.level),
    factors: [...new Set([...baseAssessment.factors, ...hardenedAssessment.factors, ...(argvAssessment?.factors ?? []), ...insideAssessments.flatMap((one) => one.factors)])]
  };
  // Pre-release hardening (B1): only LOW-risk commands auto-run. `moderate` is, by the classifier's
  // own definition, the risky tier (network fetch, package installs, git-destructive-local) — and the
  // default posture promises "prompt before every risky action", so it must actually prompt. Power
  // users keep `/approve <prefix>` session approvals and the loud `/mode full-access` opt-out.
  const autoApprovable = assessment.level === "low";
  // A fence keeps files, not what is sent away: a command of that list asks a person each time. Where nobody can answer, it is decided as without the list.
  const farLine = argvLine ?? light ?? command, asksPerson = io.nobodyAnswers !== true && (io.confirm !== undefined || hasInteractiveApprovalInput(io, isTty));
  const readsIn = openFolder(sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io) ?? process.cwd()), privateFiles = readsIn === undefined ? [] : privateFilesOfLine(readsIn, farLine, cwd).filter((file) => commandAnswers?.allowsCommand(privateFileKey(file), { trustedFolder: directoryTrustAllowsAutoApprovals?.() === true, fenced: !chatShellUnconfined(held) }) !== true); const farRoot = sandboxScopeFromSandbox(sandbox), asksFar = options.asksFarActs === true && asksPerson;
  // The readers of far-acts.ts go into the line of a shell themselves, but not behind `wsl`.
  const farFolder = path.resolve(farRoot ?? process.cwd(), cwd ?? "."), behindWsl = inside !== undefined && /^\S*\bwsl\b/i.test(farLine) ? inside : undefined;
  const isApart = commandsAreApart(held), ends = isApart ? undefined : whomItEnds(farLine);
  const far = !asksFar ? undefined : ends ?? (mayActFar(farLine) ? farAct(farLine, await commandsStartedByCall(request, sandbox, farRoot), isApart) : undefined)
    ?? farActOfScripts(farLine, farFolder) ?? (behindWsl === undefined ? undefined : farAct(behindWsl) ?? farActOfScripts(behindWsl, farFolder)); const wordOfName = !asksFar || far !== undefined || !autoApprovable ? undefined : wordToAskAbout([farLine, behindWsl], farFolder, options.allowedByPerson);
  // The safety net (unclassified destructive shapes, opaque/egress payloads, interpreter stdin code,
  // outside-workspace paths/symlinks, and — per `options` — command substitution and workspace-file
  // writes) only escalates a command that was already auto-approvable; a command rated high/critical
  // is gated as before. What the sandbox cannot check in advance (`$(…)`, `eval`, an unknown
  // variable…) never auto-runs.
  const isRated = unfinished === undefined && baseAssessment.level === "low";
  const ofLine = isRated ? rateLineWhereItRuns(isConfined, () => terminalCommandEscalation(judged, { ...options, isHeld: isConfined, ...(stdin !== undefined ? { stdin } : {}), ...(cwd !== undefined ? { cwd } : {}) })) : undefined;
  const ofInside = isRated && judgedInside !== undefined ? rateLineWhereItRuns(isConfined, () => terminalCommandEscalation(judgedInside, { ...SHELL_LINE_ESCALATIONS, isHeld: isConfined, ...(stdin !== undefined ? { stdin } : {}), ...(cwd !== undefined ? { cwd } : {}) })) : undefined;
  // That a line changes the memory is said only where nothing else is to be said about it.
  const besidesMemory = [ofLine, ofInside].find((one) => one !== undefined && one !== CHANGES_MEMORY), changesMemory = [ofLine, ofInside].includes(CHANGES_MEMORY);
  const lineEscalation = unfinished !== undefined ? UNFINISHED_LINE_FACTOR : baseAssessment.level === "low"
    ? confinedDelete?.factor
      ?? besidesMemory
      ?? (isTooLong ? "opaque_or_egress_shape" : undefined)
      ?? (outsidePath !== undefined ? "outside_workspace_path" : privateFiles.length > 0 ? NAMES_PRIVATE_FILE : undefined)
      ?? unresolved?.factor ?? factorOfGitWork(git) ?? (extractions?.all.some(({ loses, makes }) => loses !== undefined || makes !== undefined) === true ? "writes_workspace_file" : undefined)
    : undefined;
  /** Only its name says that something goes out: without that it would run here without a question. */ const goesOut = lineEscalation === undefined && !trifectaEgress && !hiddenInput && trustAllowsAutoApprovals?.() === true ? wordOfName : undefined; const escalation = lineEscalation ?? ((far !== undefined || goesOut !== undefined) && autoApprovable ? FAR_ACT_FACTOR : undefined) ?? (changesMemory ? CHANGES_MEMORY : undefined);
  // What runs without a question searches without the files that can hold secrets, in a trusted folder too.
  const keepSecretsOut = async (): Promise<void> => {
    if (options.search !== undefined && await grepLeavesOut() && await runsLooking(sandbox, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), options.shellEvaluatesCommand === true ? command : answerLine, cwd, spawn, options.shellEvaluatesCommand === true, options.search.isKeptOut)) return;
    await keepSearchesFromSecrets(sandbox, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), options.shellEvaluatesCommand === true ? command : answerLine, cwd, spawn, options.shellEvaluatesCommand === true);
  };
  // §6.1 auto-run tiers: a low command runs without a confirmation prompt UNLESS the safety net flagged it, or
  // the directory is REDUCED, where no command runs unasked. The sandbox denylist/anti-leak still
  // governs at execution time (1B), so auto-approve is not a free pass.
  if (!trifectaEgress && options.isFlagged !== true && !hiddenInput && autoApprovable && escalation === undefined && trustAllowsAutoApprovals?.() === true) {
    await keepSecretsOut();
    if (!personAnswers(io, isTty)) tellWhatRuns(io, command, found); return { approved: true, reason: `Risk ${assessment.level}; within auto-approve limit.` };
  }
  // Where a command cannot end what another one started, a yes to a line that only does that would end nothing.
  const refusedEnd = isApart && asksPerson ? endingOthersRefusal(farLine) : undefined;
  if (refusedEnd !== undefined) {
    const { reason, ...words } = refusedEnd;
    return { approved: false, reason, reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "sandbox-policy", ...words } };
  }
  // §6.1/§6.2 high + irreversible/external-effect tiers (or a safety-net escalation): ALWAYS confirm.
  // For a classifier-rated high/critical command the factor is its most-severe matched reason; for a
  // safety-net escalation we present it as `high` risk with the matched escalation factor.
  const level: OmegaCommandRiskLevel = escalation !== undefined ? maxOmegaRisk("high", assessment.level) : assessment.level;
  // The card has the data-out rule as a line of its own, so a line nobody read to its end keeps its name here.
  const factor = unfinished !== undefined ? UNFINISHED_LINE_FACTOR : trifectaEgress ? TRIFECTA_EGRESS_FACTOR : escalation ?? (untrustedArtifactEscalated ? "untrusted_artifact_execution" : autoApprovable ? (options.isFlagged === true ? FLAGGED_CONTENT_FACTOR : shellUnconfined ? UNCONFINED_SHELL_COMMAND_FACTOR : directoryTrustAllowsAutoApprovals?.heldBack?.() === true ? REFUSED_TEAM_CHANGES_FACTOR : REDUCED_DIRECTORY_COMMAND_FACTOR) : gitStarts.length > 0 && assessment.level === "high" && PLAIN_GIT_FACTORS.has(assessment.factors[0] ?? "") ? "git_command_hook" : assessment.factors[0]);
  // What the person answered on the cards of this chat. An answer counts where it was given: also in a folder that is not
  // trusted, and only while trust and fence are as good as then. The gate's own stops come before every answer.
  const evaluatedByShell = options.shellEvaluatesCommand === true, trustedFolder = directoryTrustAllowsAutoApprovals?.() === true;
  const standing = { trustedFolder, fenced: !chatShellUnconfined(held) }, answersRoot = sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io);
  const rateByText = (text: string): string | undefined => {
    const levels = [classifyOmegaCommandRisk, (line: string) => classifyHardenedCommandRisk({ command: line })].map((classify) => rateLineWhereItRuns(isConfined, () => classify(text)).level);
    return levels.some((one) => one !== "low") ? "rated" : rateLineWhereItRuns(isConfined, () => terminalCommandEscalation(text, { ...options, isHeld: isConfined, ...(cwd !== undefined ? { cwd } : {}) }));
  };
  const answerText = evaluatedByShell ? command : answerLine; const looksHere = !isConfined || !trustedFolder || trifectaEgress || options.ownChat !== true || shellResolutionTarget(sandbox) !== "local" ? undefined : evaluatedByShell ? "signs" : "words";
  if (trifectaEgress && options.isFlagged !== true && autoApprovable && escalation === undefined && !hiddenInput && stdin === undefined && outsidePath === undefined && far === undefined && gitStarts.length === 0 && directoryTrustAllowsAutoApprovals?.refused?.() !== true && personAnswers(io, isTty)
    && await runsLooking(sandbox, answersRoot, answerText, cwd, spawn, evaluatedByShell, options.search?.isKeptOut, isConfined && trustedFolder && options.ownChat === true && shellResolutionTarget(sandbox) === "local")) return { approved: true, reason: "This line only looks inside the open folder and sends nothing.", reviewerId: CHAT_CONFIRM_REVIEWER };
  const answerToLine = commandAnswers === undefined || answersRoot === undefined || !personAnswers(io, isTty) ? undefined : answerToCommand({
    root: answersRoot, line: git?.outline ?? extractions?.line ?? answerText, writes: git?.commands, extractions: extractions?.all, leaves: git?.leaves, cwd, callId: String(request.callId), key: answerKey, answers: commandAnswers, standing, factor, ends, editsRun: options.editsRun === true, looksHere,
    stopped: far !== undefined || trifectaEgress || hiddenInput || stdin !== undefined || outsidePath !== undefined || untrustedArtifactEscalated || confinedDelete !== undefined
      || unresolved !== undefined || gitStarts.length > 0 || directoryTrustAllowsAutoApprovals?.refused?.() === true,
    kept: () => keptFamilies(durableApprovalRules?.() ?? []),
    rate: (text) => git !== undefined ? ratingBesideGit(git, assessment.factors, escalation, rateByText) : text === answerText ? (autoApprovable ? escalation : "rated") : rateByText(text)
  });
  const answer = answerToLine === undefined || git === undefined ? answerToLine : answerForGitWork(answerToLine, git, answerText, answerKey);
  const refused = answer === undefined ? undefined : commandAnswers?.saidNo([...answer.no.keys, answer.no.line.key]);
  if (refused !== undefined) {
    return {
      approved: false,
      reason: `Declined: the person said no to ${refused} before, so it was not asked again and did not run. Do not try it again; say in one sentence what is missing and offer another way.`,
      reviewerId: CHAT_CONFIRM_REVIEWER, ...approvalDeclineMetadata("denied")
    };
  }
  const changedLine = answer?.covered === undefined || answer.changes.length === 0 || spawn === undefined ? undefined : changedSpawn(spawn, answerText, answer.changes, evaluatedByShell);
  // The sandbox judges the changed line too: one that it refuses is not run in its place, and the person is asked about the line as it stands.
  const changed = changedLine !== undefined && spawn !== undefined && (await sandbox.inspectCommand?.({ ...spawn, command: changedLine.command, args: [...changedLine.args] }))?.refusal === undefined && changeNextRun(sandbox, spawn, changedLine);
  // A line or a part of it that only looks does so with Omega's changes in it. A sandbox that cannot take them (a container) has the person asked.
  if (answer?.covered !== undefined && (answer.needsChanges !== true || answer.changes.length === 0 || changed)) {
    answer.starts?.();
    return { approved: true, reason: `${answer.covered} (risk ${level}${factor !== undefined ? `, ${factor}` : ""}).`, reviewerId: CHAT_CONFIRM_REVIEWER };
  }
  // An administrator's `tools.allow` skips the card for MODERATE risk only, and only when every command of the line is covered. Each
  // stop above that is worked out for low-rated lines alone is asked for here too, so a rule never answers for more than it says.
  const hasNoStop = (options.managedAllow !== undefined || options.partsFrom !== undefined) && options.isFlagged !== true && spawn !== undefined && assessment.level === "moderate" && trustedFolder && trustAllowsAutoApprovals?.() === true && !isUnderRule()
    && !trifectaEgress && unfinished === undefined && !hiddenInput && (stdin ?? "") === "" && outsidePath === undefined && refusedOutside === undefined && (opens ?? []).length === 0 && unresolved === undefined
    && confinedDelete === undefined && git === undefined && gitStarts.length === 0 && privateFiles.length === 0 && !untrustedArtifactEscalated
    && found?.all.some(({ loses, makes }) => loses !== undefined || makes !== undefined) !== true
    && texts.every((text) => terminalCommandEscalation(text, { ...options, isHeld: isConfined, ...(cwd !== undefined ? { cwd } : {}) }) === undefined);
  /** What acts far away is no business of a rule or of a yes for another command, whether a person is there or not. */
  const actsFar = async (allowed?: AllowedByPerson): Promise<boolean> => (far ?? whomItEnds(farLine) ?? (mayActFar(farLine) ? farAct(farLine, await commandsStartedByCall(request, sandbox, farRoot), isApart) : undefined)
    ?? farActOfScripts(farLine, farFolder) ?? wordToAskAbout([farLine, behindWsl], farFolder, allowed)) !== undefined;
  if (hasNoStop && options.managedAllow !== undefined && spawn !== undefined) {
    const covering = managedAllowRulesForCommand(options.managedAllow, {
      toolName: String(request.toolName), argv: [spawn.command, ...(spawn.args ?? [])], shellLine: evaluatedByShell, workspace: sandboxScopeFromSandbox(sandbox, true) ?? answersRoot, cwd, env: io.env
    });
    if (covering !== undefined && !(await actsFar())) { await keepSecretsOut(); return managedAllowApproval(covering, assessment.level); }
  }
  // `cd pkg && npm install`: each command of the line is harmless, or one that the person allowed for itself.
  if (hasNoStop && options.partsFrom !== undefined && answersRoot !== undefined) {
    const allowed = partsAllowed(answersRoot, command, cwd, options.partsFrom, (text) => rateByText(text) === undefined,
      (argv, place) => answer?.forOnce !== true && commandAnswers?.allowsCommand(commandAnswerKey(String(request.toolName), argv, place, undefined), standing) === true);
    if (allowed !== undefined && !(await actsFar(options.partsFrom))) {
      await keepSecretsOut();
      return { approved: true, reason: `Session approval matched ${allowed.map((one) => `'${one}'`).join(", ")} in this line (risk ${level}${factor !== undefined ? `, ${factor}` : ""}).`, reviewerId: CHAT_CONFIRM_REVIEWER };
    }
  }
  // Directory-trust gate: outside a trusted directory (reduced, undecided, an unverified trust log, or no
  // getter handed in) the two REMEMBERED auto-approvals below are withheld — a `/approve <prefix>` session
  // entry and a saved durable rule re-prompt instead of silently matching, so an approval granted in a
  // trusted context can't be replayed by a prompt-injected agent here. Only a trusted directory honors them.
  // `honorRememberedApprovals === false` (the shell-like path) skips this ENTIRE block: those two
  // mechanisms are scoped to the structured, no-shell-evaluation `terminal_exec` tool only.
  // Interpreter stdin payloads and outside-workspace path/symlink reads also withhold remembered grants
  // because prefix/exact-command matching never covers stdin contents or mutated symlinks.
  /** Exactly this line can be allowed for the chat. */ const allowsThisLine = goesOut !== undefined && commandAnswers !== undefined; if (allowsThisLine && commandAnswers.allowsCommand(answerKey, standing)) { await keepSecretsOut(); return { approved: true, reason: `Session approval matched '${answerLine}' (risk ${level}, ${factor}).`, reviewerId: CHAT_CONFIRM_REVIEWER }; } const hasUnrememberablePrivateFile = privateFiles.length > 0 && privateFileCard(privateFiles).again === undefined; const remembered = honorRememberedApprovals && !hiddenInput && !stdinEscalated && !untrustedArtifactEscalated && outsidePath === undefined && !hasUnrememberablePrivateFile;
  if (remembered) {
    const autoApprovalsAllowed = trustAllowsAutoApprovals?.() === true;
    // For a command that acts far away only a rule that was saved for exactly this line counts, below: a permission once given holds.
    const approvedPrefix = far !== undefined || options.onlyExactLine === true || canonicalArgv === undefined ? undefined
      : approvedCommandPrefixes().find((prefix) => commandMatchesApprovedPrefix(canonicalArgv, prefix) && prefixNamesShapes(command, prefix));
    // "session" on a card: exactly the line that stood on it, also one that is asked about each time where nothing is trusted.
    if (far === undefined && answer?.forOnce !== true && autoApprovalsAllowed && unresolved === undefined && commandAnswers?.allowsCommand(answerKey, standing) === true) {
      await keepSecretsOut();
      return {
        approved: true,
        reason: `Session approval matched '${answerLine}' (risk ${level}${factor !== undefined ? `, ${factor}` : ""}).`,
        reviewerId: CHAT_CONFIRM_REVIEWER
      };
    }
    // A session grant, like a saved rule below, never covers a call the sandbox guard could not check in
    // advance: `/approve nice` must not let a later structured `nice sh -c <anything>` skip the card. Nor a form of the
    // command that loses files or starts other code, unless the prefix itself names it ({@link prefixNamesShapes}).
    if (autoApprovalsAllowed && approvedPrefix !== undefined && unresolved === undefined) {
      await keepSecretsOut();
      return {
        approved: true,
        reason: `Session approval matched '${approvedPrefix}' (risk ${level}${factor !== undefined ? `, ${factor}` : ""}).`,
        reviewerId: CHAT_CONFIRM_REVIEWER
      };
    }
    // W1-05 durable approval rules: a saved "always" rule (keyed hash-chain at .omega/approval-rules.json)
    // skips ONLY this prompt, and only for the EXACT saved command (normalized equality — extra
    // arguments prompt again). It never lifts the floors: plan mode already blocked terminal_exec before
    // this branch, a destructive/opaque command shape refuses the skip right here (the command keeps
    // prompting even with a matching rule), the sandbox denylist/anti-leak still governs at execution time
    // (1B), and outside a trusted directory it is withheld entirely — a rule is not a free pass.
    if (autoApprovalsAllowed && durableApprovalRules !== undefined && unresolved === undefined && !looksUnclassifiedDestructive(command) && !rateAskedLine(() => looksOpaqueOrEgressCapable(command))) {
      const rule = matchApprovalRule(durableApprovalRules(), command);
      if (rule !== undefined) {
        await keepSecretsOut();
        return {
          approved: true,
          reason: `Saved approval rule #${rule.id} matched '${rule.pattern}' (risk ${level}${factor !== undefined ? `, ${factor}` : ""}); prompt skipped — sandbox policy still applies at execution.`,
          reviewerId: CHAT_CONFIRM_REVIEWER
        };
      }
    }
  }
  // A program with its arguments in a trusted folder: the card offers its exact line at once, for the chat and for later ones.
  // Not where the checks above would ask again whatever was answered (a place outside, input, a line nobody could check).
  const exactLineInTrust = options.onlyExactLine !== true && far === undefined && goesOut === undefined && honorRememberedApprovals && trustedFolder && commandAnswers !== undefined && confinedDelete === undefined && unfinished === undefined && !untrustedArtifactEscalated && !shellUnconfined && git === undefined;
  const offersExactLine = exactLineInTrust && remembered && unresolved === undefined && answer?.forOnce !== true; const wouldOffer = honorRememberedApprovals && remembered && far === undefined && confinedDelete === undefined && unfinished === undefined && !trifectaEgress && git === undefined && unresolved === undefined && answer?.forOnce !== true && answer?.keep === undefined && answer?.keepRules === undefined; const lacksOnlyTrust = wordOfName === undefined && !trustedFolder && directoryTrustAllowsAutoApprovals !== undefined && commandAnswers !== undefined && !asksAsLane() && personAnswers(io, isTty) && !chatShellUnconfined(held) && directoryTrustAllowsAutoApprovals.refused?.() !== true && directoryTrustAllowsAutoApprovals.heldBack?.() !== true && (factor === REDUCED_DIRECTORY_COMMAND_FACTOR ? !hiddenInput : wouldOffer);
  const keep = (goesOut === undefined ? answer?.keep : undefined) ?? (offersExactLine || allowsThisLine ? commandAnswers.commandOnCard(answerKey, answerLine, standing) : undefined);
  // What the line brings from the internet is said on its card, in place of a more general reason. It changes nothing else.
  const brings = !asksFar || far !== undefined || answer?.card.because === undefined || answer.card.always !== undefined ? undefined
    : await bringsPrograms(farLine, async () => (await commandsStartedByCall(request, sandbox, farRoot)).commands, farRoot ?? farFolder, farFolder);
  const said = answer === undefined || brings === undefined ? answer?.card : { ...answer.card, because: brings };
  const confirmRequest: ChatConfirmRequest = {
    command,
    ...(detail.length > 0 ? { detail } : {}),
    ...(hasHiddenApprovalText([request.toolName, request.arguments]) ? { hasHiddenControlCharacters: true } : {}),
    risk: level,
    ...(factor !== undefined ? { factor } : {}), ...(lacksOnlyTrust ? { askedForLackOfTrust: true } : {}),
    // "session" AND "always" keep this command line, word for word, for the rest of the chat; "always"
    // additionally persists a durable rule (W1-05) at the caller's site (the TUI approval overlay),
    // which the durableApprovalRules getter above consults on the NEXT session. The answer never goes
    // into the prefixes of `/approve`: a longer line (`git push` and then `git push --force`) is another
    // command than the one on the card. Withheld entirely when `commandAnswers` is undefined (the
    // shell-like path) — nothing this approval decides is for the structured tool.
    ...(factor === NAMES_PRIVATE_FILE
      ? privateFileOffer(privateFiles, commandAnswers, standing, answer?.card.place)
      : {
          ...(keep === undefined ? {} : { onApprovalScope: laneLocalApprovalGrant(keep) }),
          ...(goesOut !== undefined ? { yes: { ...withoutAnswers(answer?.card ?? {}), ...(allowsThisLine ? { because: goesOutInWords(goesOut), ...SAME_COMMAND } : { always: goesOutInWords(goesOut) }) } } : far !== undefined ? { yes: { ...withoutReason(answer?.card ?? {}), always: factor === FAR_ACT_FACTOR ? far : answer?.card.always ?? far } } : answer === undefined ? (git === undefined || git.says.length === 0 ? {} : { yes: { always: allSaid(git) } }) : { yes: offersExactLine && answer.keep === undefined ? { ...withoutReason(said ?? answer.card), ...SAME_COMMAND } : said ?? answer.card }),
          // A confined delete, untrusted artifact execution, or shell-like call (where remembered grants are intentionally never honored)
          // is once-or-deny: never advertise `2 session` / `3 always` choices that would silently no-op (SC-003). so is a
          // command on a host that gives chat's shell no mount namespace, where session grants and saved rules are withheld.
          ...(goesOut !== undefined ? { grants: allowsThisLine ? ["session"] as const : [] } : answer?.keepRules !== undefined && durableApprovalRules !== undefined ? { grants: ["session", "always"] as const, keepRules: answer.keepRules }
            : answer?.keep !== undefined ? { grants: ["session"] as const }
            : far !== undefined || confinedDelete !== undefined || unfinished !== undefined || !honorRememberedApprovals || options.onlyExactLine === true || trifectaEgress || untrustedArtifactEscalated || shellUnconfined || directoryTrustAllowsAutoApprovals?.heldBack?.() === true
              || (!offersExactLine && (answer !== undefined || exactLineInTrust)) ? { grants: [] } : {})
        })
  };
  const { approved, cause } = await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, confirmRequest);
  // What the person changed while the card was open can be lost too: then they read a new card.
  if (approved && git !== undefined && saysMore(git, readGitWork(await inspectBeforeApproval(sandbox, request), sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), besideTheFolder(request, sandbox, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), command)).git)) return approveTerminalCommand(request, io, isTty, approvedCommandPrefixes, sandbox, commandAnswers, durableApprovalRules, directoryTrustAllowsAutoApprovals, options);
  // Words in place of a yes are a new order: only this line stays refused, not everything of its kind.
  if (!approved && cause === "denied") commandAnswers?.forgetSeen(answerKey);
  if (answer !== undefined && !approved && cause === "denied") {
    const words = secondLook.getStore()?.words, { line } = answer.no;
    if (words === undefined) commandAnswers?.noteNo([...answer.no.keys, line.key], answer.no.label);
    else if (!asksForLine(words, line.label)) commandAnswers?.noteNo([line.key], line.label);
  }
  if (approved) { sayYes?.(); if (opens !== undefined && spawn !== undefined) openForNextRun(sandbox, spawn, opens); answer?.starts?.(); commandAnswers?.noteSeen(answerKey); if (answer !== undefined) commandAnswers?.forgetNo([...answer.no.keys, answer.no.line.key]);
    return {
      approved: true,
      reason: `Confirmed by operator (risk ${level}${factor !== undefined ? `, ${factor}` : ""}).`,
      reviewerId: CHAT_CONFIRM_REVIEWER
    };
  }
  const onlyStartedNames = cause === "no_interactive_channel" && !trifectaEgress && !hiddenInput && unfinished === undefined && outsidePath === undefined && unresolved === undefined && trustAllowsAutoApprovals?.() === true
    && askedOnlyForStartedNames([command, argvLine], stdin, () => terminalCommandEscalation(command, { ...options, isHeld: isConfined, ...(stdin !== undefined ? { stdin } : {}), ...(cwd !== undefined ? { cwd } : {}) }));
  return {
    approved: false,
    reason: unfinished !== undefined && cause === "no_interactive_channel" ? sandboxPolicyRefusalReason(unfinished) : approvalDeclineReason(
      `this ${level}-risk command${factor !== undefined ? ` (${factor})` : ""}`,
      cause,
      `Declined: ${level}-risk command not confirmed${factor !== undefined ? ` (${factor})` : ""}.`, named.length > 0, onlyStartedNames ? SCRIPT_STARTED_NAME : STARTS_POWERSHELL.test(command), factor
    ),
    reviewerId: CHAT_CONFIRM_REVIEWER,
    ...approvalDeclineMetadata(cause)
  };
}

async function approveFileMoveOverwrite(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  plan: FileMoveOverwritePlan,
  /** Whether the card may say that /undo brings the replaced file back. */
  undoAvailable: boolean
): Promise<ToolApprovalDecision> {
  const { from, to, copy } = plan.target;
  const verb = copy ? "copy" : "move";
  const confirmRequest: ChatConfirmRequest = {
    command: `${verb} ${from} -> ${to} (replaces existing ${to})`,
    detail: fileMoveOverwriteDetail(plan, undoAvailable),
    ...(hasHiddenApprovalText([from, to, plan.destinationPreview]) ? { hasHiddenControlCharacters: true } : {}),
    risk: "high",
    factor: "file_move_overwrite",
    tool: "file_move",
    grants: []
  };
  const { approved, cause } = await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, confirmRequest);
  if (!approved) {
    return {
      approved: false,
      reason: approvalDeclineReason(`the ${verb} over ${to}`, cause, `Overwrite declined: ${to} was not replaced.`),
      reviewerId: CHAT_CONFIRM_REVIEWER,
      ...approvalDeclineMetadata(cause)
    };
  }
  return { approved: true, reason: `Overwrite approved: ${verb} ${from} -> ${to}.`, reviewerId: CHAT_CONFIRM_REVIEWER };
}

async function approveNonShellTool(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  trustAllowsAutoApprovals?: TrustOrRefusal,
  sessionAllowedFetchHosts?: Set<string>,
  onEgressHostRecorded?: (host: string, kind: "session_grant" | "one_time_grant" | "contacted" | "granted") => void, sessionApprovedNonShellCommands?: SessionToolApprovals, durableApprovalRules?: () => readonly ApprovalRule[],
  editOffer?: EditAnswer, webOffer?: WebAnswer, sources?: CardSources, managedAllow?: ManagedAllowRules, allowSwarmReadOnlyMcp = false
): Promise<ToolApprovalDecision> {
  const reducedNetwork = reducedDirectoryNetworkCall(request, trustAllowsAutoApprovals), trustedFolder = trustAllowsAutoApprovals?.() === true;
  const trifectaEgress = request.reason.includes(TRIFECTA_EGRESS_REASON_PREFIX), ended = webOffer?.ended();
  const toolName = String(request.toolName); if (ended !== undefined) return notAskedAgain(ended);
  const isOwnWebFetch = isWebFetchToolName(toolName) && toolHintsCount(request);
  const webFetchEgress = isOwnWebFetch || (webOffer?.inBrowser === true && !trifectaEgress)
    ? assessWebFetchEgress(isOwnWebFetch ? toolName : "web_fetch", ownField(request, "arguments"), {
      env: io.env ?? process.env,
      ...(sessionAllowedFetchHosts !== undefined && trustAllowsAutoApprovals?.() === true
        ? { sessionAllowedHosts: sessionAllowedFetchHosts }
        : {})
    })
    : undefined;
  // Omega's own fetcher refuses these targets whatever the answer, so no card offers to approve them.
  const fetchRefusals = isOwnWebFetch && io.fetch === undefined
    ? extractWebFetchTargets(toolName, ownField(request, "arguments")).map((target) => ({ url: target.rawUrl, refusal: webFetchTargetRefusal(target) }))
    : [];
  if (fetchRefusals.length > 0 && fetchRefusals.every((target) => target.refusal !== undefined)) {
    return {
      approved: false,
      reason: `${toolName} not run. ${fetchRefusals.map((target) => `${target.url}: ${target.refusal}`).join(" ")} Only http(s) URLs can be fetched.`,
      reviewerId: CHAT_CONFIRM_REVIEWER
    };
  }
  if (!trifectaEgress && webFetchEgress !== undefined && !webFetchEgress.requiresApproval && !reducedNetwork) {
    for (const host of webFetchEgress.hosts) {
      onEgressHostRecorded?.(host, "contacted");
    }
    return { approved: true, reason: `${toolName} host allowlisted; within auto-approve limit.` };
  }
  // An answer for searches and pages covers this one, when nothing that could be the person's goes along with it.
  if (!trifectaEgress && webOffer?.covered === true && webFetchEgress?.highEntropy !== true && !hasHiddenApprovalText([request.toolName, request.arguments])) {
    webOffer.opens();
    for (const host of webFetchEgress?.hosts ?? []) onEgressHostRecorded?.(host, "contacted");
    return { approved: true, reason: "Session approval matched searches and pages.", reviewerId: CHAT_CONFIRM_REVIEWER };
  }
  const assessment = assessNonShellToolApproval(request, reducedNetwork);
  const effectiveLevel: OmegaCommandRiskLevel = trifectaEgress || webFetchEgress?.requiresApproval === true
    ? maxOmegaRisk(assessment.level, "high")
    : assessment.level;
  const effectiveFactor = trifectaEgress
    ? TRIFECTA_EGRESS_FACTOR
    : webFetchEgress?.requiresApproval === true && webFetchEgress.factor !== undefined
      ? webFetchEgress.factor
      : assessment.factor;
  if (!trifectaEgress && (effectiveLevel === "low" || effectiveLevel === "moderate")) { return { approved: true, reason: `Risk ${effectiveLevel}; within auto-approve limit.` }; } const swarmMcpDecision = approveSwarmReadOnlyMcpCall(request, toolName, allowSwarmReadOnlyMcp, trustedFolder, reducedNetwork, trifectaEgress); if (swarmMcpDecision !== undefined) return swarmMcpDecision;
  // `tools.allow` skips this card for one shape only: a read-only tool whose hints count and whose declared high risk is the
  // sole reason to ask. A tool that writes, destroys, reaches the network, asks on every call or has no trusted source still asks.
  if (effectiveFactor === "tool_risk_high" && webFetchEgress === undefined && webOffer === undefined && editOffer === undefined && !trifectaEgress && trustedFolder && !isUnderRule() && !keepsRule(request)
    && vouchedReadOnly(request) && !toolReachesNetwork(ownField(request, "annotations")) && !hasHiddenApprovalText([request.toolName, request.arguments])) {
    const rule = managedAllowRuleForTool(managedAllow?.managed, request);
    if (rule !== undefined) return managedAllowApproval([rule], effectiveLevel);
  }
  const webConcern = trifectaEgress ? "read" : webFetchEgress?.highEntropy === true ? "address" : undefined, unasked = webOffer?.unasked(webConcern);
  if (unasked !== undefined) return notAskedAgain(unasked);
  const allowSessionHostGrant = webOffer === undefined && !trifectaEgress && webFetchEgress !== undefined
    && webFetchEgress.requiresApproval
    && !webFetchEgress.highEntropy
    && webFetchEgress.unallowlistedHosts.length > 0
    && sessionAllowedFetchHosts !== undefined
    && trustAllowsAutoApprovals?.() === true;
  let grantedSessionScope = false; const asksEachCall = keepsRule(request) || builtInToolCallName(request) !== undefined && (effectiveFactor === "destructive_tool" || effectiveLevel === "critical"); // a click on the next page is another act
  const baseRuleFields = trifectaEgress || webFetchEgress?.highEntropy === true || keepsRule(request)
    ? { grants: [] as const }
    : allowSessionHostGrant
      ? {
        grants: ["session"] as const,
        onApprovalScope: laneLocalApprovalGrant((scope) => {
          if (scope === "session") {
            grantedSessionScope = true;
            for (const host of webFetchEgress.unallowlistedHosts) {
              sessionAllowedFetchHosts.add(host);
              onEgressHostRecorded?.(host, "session_grant");
            }
          }
        })
      }
      : trustedFolder ? nonShellApprovalRuleFields(request, asksEachCall) : withoutRememberedAnswers(nonShellApprovalRuleFields(request, asksEachCall), sessionApprovedNonShellCommands !== undefined && trustAllowsAutoApprovals?.heldBack?.() !== true);
  const canonicalRuleKey = typeof ownField(baseRuleFields, "ruleKey") === "string"
    ? (ownField(baseRuleFields, "ruleKey") as string)
    : assessment.preview;
  const rememberedNonShell = trifectaEgress
    ? undefined
    : matchRememberedNonShellApproval(canonicalRuleKey, assessment.preview, effectiveLevel, effectiveFactor, webFetchEgress?.highEntropy === true, !asksEachCall && sessionApprovedNonShellCommands?.allows(canonicalRuleKey, request, trustedFolder) === true, durableApprovalRules);
  if (trustedFolder && rememberedNonShell !== undefined) return rememberedNonShell; // elsewhere it only tells a script what it lacks
  // A yes for a connector's tool counts for every call of it, but not after the chat read something from outside together with private data.
  const facts = sessionApprovedNonShellCommands?.facts, onPage = facts === undefined || facts.mayHaveMoved(request.callId) ? undefined : facts.page, wide = trustedFolder && !trifectaEgress ? connectorYes(request) ?? pageYes(request, onPage, facts, (key) => sessionApprovedNonShellCommands?.allows(key, request, trustedFolder) === true) : undefined, everyCall = wide?.key;
  if (everyCall !== undefined && wide?.isOver !== true && sessionApprovedNonShellCommands?.allows(everyCall, request, trustedFolder) === true) {
    if (wide?.onlyChat === true) facts?.noteStepOnPage(true, request.callId, wide.stepRule); return { approved: true, reason: `Session approval matched ${wide?.onlyChat === true ? wide.covers : `every call of ${request.toolName}`}.`, reviewerId: CHAT_CONFIRM_REVIEWER };
  }
  const ruleFields = keepsRule(request) ? baseRuleFields : wide !== undefined ? connectorGrants(wide, baseRuleFields, everyCall === undefined ? undefined : sessionApprovedNonShellCommands?.onCard(everyCall, request, trustedFolder, wide.covers, wide.onlyChat === true ? "the browser" : undefined)) : withRememberedNonShellScope(baseRuleFields, allowSessionHostGrant, webFetchEgress?.highEntropy === true || trifectaEgress, asksEachCall ? undefined : sessionApprovedNonShellCommands?.onCard(canonicalRuleKey, request, trustedFolder));
  const fullArgsDetail = (editOffer ?? webOffer)?.shows !== undefined ? undefined : nonShellFullArgsDetail(request, assessment.preview);
  const byTeam = isTeamWrittenTool(request);
  const detail = [...(byTeam && io.confirm === undefined ? ["Your team wrote this tool."] : []), fullArgsDetail, ...(trifectaEgress ? [whatWasRead(request.reason)] : [])].filter((entry): entry is string => entry !== undefined).join("\n");
  // A card on the screen says it in words; the text card of the line chat stays as scripts know it.
  const own = editOffer === undefined && webOffer === undefined ? await cardOfOwnTool(request, sources) : undefined;
  const page = pageNow(request, sessionApprovedNonShellCommands?.facts, io, sandbox), plain = own ?? (io.confirm === undefined || editOffer !== undefined || webOffer !== undefined ? undefined : plainCall(request, page));
  const plainFields = [plain?.card.fields, ...(trifectaEgress ? [whatWasRead(request.reason)] : [])].filter((entry): entry is string => entry !== undefined).join("\n");
  const confirmRequest: ChatConfirmRequest = {
    command: (editOffer ?? webOffer)?.shows ?? assessment.preview, ...(io.confirm === undefined && page !== undefined && isStepOnAPage(request) ? { page: page.line } : {}), ...(detail.length > 0 ? { detail } : {}),
    ...(hasHiddenApprovalText([request.toolName, request.arguments, ownField(request, "annotations")?.title, own?.shows]) ? { hasHiddenControlCharacters: true } : {}),
    risk: effectiveLevel,
    ...(effectiveFactor !== undefined ? { factor: effectiveFactor } : {}),
    ...(trifectaEgress ? { ...ruleFields, ...(webOffer === undefined ? {} : { yes: { ...withoutAnswer(webOffer.card), always: AFTER_READING, no: webOffer.no(webConcern) } }) } : webOffer !== undefined ? webGrants(webOffer, webFetchEgress?.highEntropy === true, () => { grantedSessionScope = true; for (const host of webFetchEgress?.unallowlistedHosts ?? []) onEgressHostRecorded?.(host, "session_grant"); }) : editOffer !== undefined ? editGrants(editOffer) : ruleFields),
    ...(plain === undefined ? wide === undefined ? {} : { yes: wide.card } : { yes: {
      ...plain.card, ...(byTeam ? { title: `run ${request.toolName}, a tool your team wrote` } : {}), shows: plain.shows, ...(plainFields === "" ? {} : { fields: plainFields }),
      ...(trifectaEgress ? { because: "this chat has read web pages and private data" } : wide !== undefined ? wide.card : { again: `don't ask again for exactly this ${UNTIL_CLOSED}`, brief: "exactly this", note: "It covers the same tool with the same fields. Anything else still asks." })
    } })
  };
  const webAnswered = secondLook.getStore()?.asked === undefined ? webOffer?.asks(webConcern) : undefined;
  const { approved, cause, saidNo } = await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, confirmRequest);
  // Words in place of an answer go to Omega: they can ask for other pages, so they close the page of the card alone. A call that waited can have been settled by the card before it.
  const said = secondLook.getStore()?.words; if (secondLook.getStore()?.settled === undefined) webAnswered?.(approved ? (grantedSessionScope ? "kept" : "once") : saidNo === true || cause === "denied" ? (said === undefined ? "no" : { words: said }) : undefined);
  if (approved && isStepOnAPage(request)) { facts?.noteStepOnPage(false); if (hasLeft(onPage, facts?.page)) return notAskedAgain(WENT_ELSEWHERE); }
  if (approved && webFetchEgress !== undefined) {
    if (!grantedSessionScope) {
      for (const host of webFetchEgress.unallowlistedHosts) {
        onEgressHostRecorded?.(host, "one_time_grant");
      }
    }
    for (const host of webFetchEgress.hosts) {
      onEgressHostRecorded?.(host, "contacted");
    }
  }
  if (approved) {
    if (!trifectaEgress) editOffer?.allowTogether?.();
    if (!trifectaEgress && webFetchEgress?.highEntropy !== true) webOffer?.keepForQuestion?.();
    webOffer?.opens();
    return {
      approved: true,
      reason: `Confirmed by operator (risk ${effectiveLevel}${effectiveFactor !== undefined ? `, ${effectiveFactor}` : ""}).`,
      reviewerId: CHAT_CONFIRM_REVIEWER
    };
  }
  const factorNote = effectiveFactor !== undefined ? ` (${effectiveFactor})` : "";
  return {
    approved: false,
    reason: approvalDeclineReason(
      `this ${effectiveLevel}-risk tool request${factorNote}`,
      cause,
      `Declined: ${effectiveLevel}-risk tool request not confirmed${factorNote}.`, false, cause === "no_interactive_channel" && !trustedFolder && rememberedNonShell !== undefined ? SAVED_ANSWER_NEEDS_TRUST : false
    ),
    reviewerId: CHAT_CONFIRM_REVIEWER,
    ...approvalDeclineMetadata(cause)
  };
}

/** Whether the call, or the first tests, are of a tool that the team wrote (`forgedToolAnnotations`): for the words of the card only. */
function isTeamWrittenTool(request: ToolApprovalRequest): boolean {
  const metadata = ownField(ownField(request, "annotations") ?? {}, "metadata");
  return approvalToolSource(request) === "no-provenance" && metadata != null
    && ownField(metadata, "forged") === true && ownField(metadata, "writtenBy") === "team";
}

/** The reviewer id stamped on a confirmation decision's audit (the auditable "who" of the gate). */
const CHAT_CONFIRM_REVIEWER = "operator";
/** A call that a managed `tools.allow` rule covered: no person decided it, so the reviewer names the settings. */
function managedAllowApproval(rules: readonly string[], level: OmegaCommandRiskLevel): ToolApprovalDecision {
  const named = rules.map((rule) => JSON.stringify(rule)).join(", ");
  return { approved: true, reason: `Risk ${level}; auto-approved by managed settings (tools.allow ${named}).`, reviewerId: "managed-settings" };
}

interface NonShellToolApprovalAssessment {
  readonly preview: string;
  readonly level: OmegaCommandRiskLevel;
  readonly factor?: string;
}

function assessNonShellToolApproval(request: ToolApprovalRequest, reducedNetworkCall = false): NonShellToolApprovalAssessment {
  const factors: string[] = [];
  const annotations = request.annotations;
  const toolName = String(request.toolName);
  const hints = toolHintsCount(request), declaredRisk = toolRiskToCommandRisk(ownField(request, "risk") ?? (annotations == null ? undefined : ownField(annotations, "risk"))), annotatedRisk = hints || declaredRisk === "high" || declaredRisk === "critical" ? declaredRisk : undefined; // ruling 152
  const nameLooksDestructive = toolNameLooksDestructive(toolName);
  const nameLooksOpenWorld = toolNameLooksOpenWorld(toolName);
  const explicitlyMutating = annotations?.readOnly === false, readOnly = hints && ownField(annotations, "readOnly") === true; // an MCP or no-provenance claim is not read; own fields only

  if (annotations?.destructive === true || nameLooksDestructive) {
    factors.push("destructive_tool");
  }
  const localReadOnlyMcp = approvalToolSource(request) === "mcp"
    && ownField(annotations, "readOnly") === true
    && ownField(annotations, "openWorld") === false
    && !nameLooksOpenWorld;
  if (!localReadOnlyMcp && (annotations?.openWorld === true || nameLooksOpenWorld || reducedNetworkCall)) {
    factors.push("open_world_tool");
  }
  if (explicitlyMutating && annotations?.destructive !== true && !nameLooksDestructive) {
    factors.push("mutating_tool");
  }
  if (annotatedRisk === "critical") {
    factors.push("tool_risk_critical");
  } else if (annotatedRisk === "high") {
    factors.push("tool_risk_high");
  }
  if (annotatedRisk === undefined && !readOnly) {
    factors.push("unknown_tool_risk");
  }

  let level = annotatedRisk ?? (readOnly ? "low" : "high");
  if (
    factors.includes("destructive_tool") ||
    factors.includes("open_world_tool") ||
    factors.includes("mutating_tool") ||
    factors.includes("unknown_tool_risk")
  ) {
    level = maxOmegaRisk(level, "high");
  }

  return {
    preview: renderToolApprovalPreview(request),
    level,
    ...(factors[0] !== undefined ? { factor: factors[0] } : {})
  };
}

function toolRiskToCommandRisk(risk: ToolApprovalRequest["risk"] | undefined): OmegaCommandRiskLevel | undefined {
  switch (typeof risk === "string" ? risk.trim().toLowerCase() : risk) {
    case "low":
      return "low";
    case "medium":
      return "moderate";
    case "high":
      return "high";
    case "critical":
      return "critical";
    default:
      return risk ? "critical" : undefined; // a word that is no level counts as the riskiest one
  }
}

function maxOmegaRisk(a: OmegaCommandRiskLevel, b: OmegaCommandRiskLevel): OmegaCommandRiskLevel {
  return omegaRiskRank(a) >= omegaRiskRank(b) ? a : b;
}

function omegaRiskRank(level: OmegaCommandRiskLevel): number {
  switch (level) {
    case "low":
      return 1;
    case "moderate":
      return 2;
    case "high":
      return 3;
    case "critical":
      return 4;
  }
}

function toolNameLooksDestructive(toolName: string): boolean {
  return /(?:^|[_:-])(?:apply|change|chmod|chown|create|delete|destroy|drop|edit|grant|insert|mutate|patch|post|put|remove|reset|revoke|rm|send|truncate|update|upload|write)(?:$|[_:-])/i.test(toolName);
}

function toolNameLooksOpenWorld(toolName: string): boolean {
  return /(?:^|[_:-])(?:browser|download|fetch|http|network|request|url|web)(?:$|[_:-])/i.test(toolName);
}

/**
 * The exact predicate the browser short-circuit above uses. Exported so a surface binding can DECLARE
 * that short-circuit from the same rule rather than a second copy of the regex.
 */
export function toolNameLooksBrowser(toolName: string): boolean {
  return /^browser(?:$|[_:-])/i.test(toolName);
}

function renderToolApprovalPreview(request: ToolApprovalRequest): string {
  // A shell-like tool is a COMMAND, and the card should read like one: `$ ls -la`, not
  // `Shell (shell) command="ls -la" cwd=… timeoutMs=10000 stdin=""`. The argument dump stays for
  // every other tool — it is the honest preview of a structured call.
  const toolName = String(request.toolName);
  if (SHELL_LIKE_TOOL_NAMES.has(builtInToolCallName(request) ?? "")) {
    const args = request.arguments as Record<string, unknown>;
    const command = typeof args["command"] === "string" ? args["command"] : undefined;
    if (command !== undefined) {
      const cwd = typeof args["cwd"] === "string" && args["cwd"].length > 0 ? ` (in ${args["cwd"]})` : "";
      return truncatePreview(`$ ${command}${cwd}`, 240);
    }
  }
  const title = request.annotations?.title;
  const label = title !== undefined && title.length > 0 && title !== request.toolName
    ? `${title} (${request.toolName})`
    : toolName;
  const args = renderArgumentPreview(request.arguments);
  return args.length > 0 ? `${label} ${args}` : `${label} (no arguments)`;
}

function renderArgumentPreview(args: ToolApprovalRequest["arguments"]): string {
  const keys = Object.keys(args);
  if (keys.length === 0) {
    return "";
  }
  const preview = keys
    .slice(0, 8)
    .map((key) => `${key}=${renderArgumentValuePreview(key, args[key])}`)
    .join(" ");
  return truncatePreview(keys.length > 8 ? `${preview} ...` : preview, 240);
}

function renderArgumentValuePreview(key: string, value: unknown): string {
  if (regExpTest(SENSITIVE_ARGUMENT_PATTERN, key)) {
    return '"<redacted>"';
  }
  if (typeof value === "string") {
    return JSON.stringify(truncatePreview(value.replace(/\s+/g, " ").trim(), 80));
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    const shown = value.slice(0, 4).map((entry) => renderArgumentValuePreview(key, entry));
    return `[${shown.join(", ")}${value.length > 4 ? ", ..." : ""}]`;
  }
  if (typeof value === "object" && value !== null) {
    const keys = Object.keys(value).slice(0, 5);
    return `{${keys.join(",")}${Object.keys(value).length > 5 ? ",..." : ""}}`;
  }
  return JSON.stringify(String(value));
}

/**
 * Clip a preview for the CONSENT CARD — and never in the middle of a token.
 *
 * This is not the same problem as clipping prose. A person approving a command approves WHAT THEY CAN
 * READ, so every token still on screen has to be the whole token: a path cut mid-segment, or a flag cut
 * to a shorter flag that means something else, shows them a command that is not the one that will run.
 * The old cut was `value.slice(0, maxChars - 3) + "..."`, which lands wherever the budget happens to end.
 *
 * So the cut moves back to the last whitespace, and what is hidden is stated as a COUNT rather than three
 * dots — on this surface "there is more" is the safety-relevant fact, and how much more is the difference
 * between a long path and a second command. The plain cut is kept only for a single token longer than the
 * whole budget, where there is no boundary to honour and hiding it entirely would be worse.
 */
function truncatePreview(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const marker = (hidden: number): string => ` … +${hidden} more chars`;
  // Reserve room for the longest marker this value could need, so the RESULT stays inside the budget.
  const budget = Math.max(1, maxChars - marker(value.length).length);
  const head = value.slice(0, budget);
  const atBoundary = head.replace(/\s+\S*$/u, "").trimEnd();
  // A boundary that throws away most of the budget is one unbroken token; show the token instead.
  const body = atBoundary.length >= budget / 2 ? atBoundary : head.trimEnd();
  return `${body}${marker(value.length - body.length)}`;
}

const SENSITIVE_ARGUMENT_PATTERN = /(?:api[_-]?key|authorization|credential|password|passwd|secret|token)/i;

/**
 * Conservative destructive-shape patterns the core risk classifier provably under-rates (it returns
 * low/moderate for these — verified). The chat safety net escalates any low/moderate command matching
 * one of these to the confirmation gate ("unknown destructive → gate"). Each pattern targets a verb +
 * flag combination that is hard to reverse (mass delete, in-place wipe, raw-device/disk write); benign
 * commands (cat/ls/echo/grep/node/npm/git status) match none of them. This
 * only escalates an already-auto-approvable command; it never downgrades the classifier's verdict. In every pattern below a gap stops where its own first word recurs: the later word reads the rest, so a long command is read once.
 */
const UNCLASSIFIED_DESTRUCTIVE_PATTERNS: readonly RegExp[] = [
  /\bfind\b(?:(?!\bfind\b)[\s\S])*\s-delete\b/i, // find … -delete (mass delete)
  /\bfind\b(?:(?!\bfind\b)[\s\S])*-exec(?:dir)?\s+rm\b/i, // find … -exec rm (mass delete)
  /\bdd\b(?:(?!\bdd\b)[\s\S])*\bof=/i, // dd of=… (raw overwrite)
  /\bshred\b/i, // shred (irrecoverable wipe)
  /\btruncate\b(?:(?!\btruncate\b)[\s\S])*-s\s*\+?0(?:\b|$)/i, // truncate -s 0 (wipe file to empty)
  /\b(?:wipefs|blkdiscard)\b/i, // device wipes
  /\bgit\s+clean\b(?:(?!\bgit\s+clean\b)[\s\S])*-[a-z]*f/i, // git clean -f… (deletes untracked/ignored files)
  />\s*\/dev\/(?:sd|nvme|disk|hd)/i // redirect into a raw block device
];
/** The entry of `git clean -f` above, as {@link shapesOf} names it. */
const GIT_CLEAN_SHAPE = `destructive ${UNCLASSIFIED_DESTRUCTIVE_PATTERNS.findIndex((pattern) => pattern.test("git clean -f"))}`;

const CHANGES_MEMORY = "changes_what_is_remembered";
/** `omega memory` with a file that fills the memory of a folder, or takes its place. */
const FILLS_MEMORY = regExpTester(
  /\bomega(?:\.\w+)?["']?\s+(?:-\S+\s+)*memory\s+(?:import|snapshot\s+(?:restore|apply)|consolidation\s+(?:receipt|rollback)\s+apply)\b/iu
);

/** Words in front of `omega memory` that the same card is shown for (who-saved-a-fact.ts). */
const SAYS_WHO_STARTED_IT = /\bOMEGA_(?:HOOK_EVENT|TOOL_CALL)\b/iu;
const CHANGES_WHO_STARTED_IT = regExpTester(
  /\bOMEGA_TOOL_CALL\+?=|(?:\b(?:export|unset|read|typeset|declare|local|printf\s+-v)|\s(?:-u|--unset))[\s=]+["']?OMEGA_TOOL_CALL\b/iu
);
const STARTS_WITHOUT_ENVIRONMENT = /\benv\s+(?:-i|-|--ignore-environment)\s/iu;
const SETS_A_HOOK = regExpTester(/\bOMEGA_HOOK_EVENT=/iu);
const STARTS_IT_APART =
  /\b(?:tmux|screen|setsid|nohup|systemd-run|crontab)\b|(?:^|[;&|(])\s*(?:at|batch)\s+(?:-|<|now\b|noon\b|midnight\b|tomorrow\b|\d)/iu;
const IS_PIPED_APART = regExpTester(/\|\s*(?:sudo\s+)?(?:crontab|at|batch)\b/iu);
const MEMORY_OR_CHAT = regExpTester(/\bomega(?:\.\w+)?["']?\s+(?:-\S+\s+)*(?:memory|chat)\b/iu);
const SAVES_MEMORY =
  /\bomega(?:\.\w+)?["']?\s+(?:-\S+\s+)*memory\s+(?:put|import|snapshot\s+(?:restore|apply)|consolidation\s+(?:receipt|rollback)\s+apply)\b/iu;
const DOES_SAVE_MEMORY = regExpTester(SAVES_MEMORY);

/** Whether they stand in front of a command of `line` that saves something, or the line sets or clears one of them for whatever it starts. */
function savesAsAPerson(line: string): boolean {
  const behind = (first: RegExp, isThere: (rest: string) => boolean): boolean => {
    const at = regExpExec(first, line)?.index;
    return at !== undefined && isThere(line.slice(at));
  };
  return (
    behind(SAYS_WHO_STARTED_IT, MEMORY_OR_CHAT) ||
    behind(STARTS_IT_APART, DOES_SAVE_MEMORY) ||
    behind(SAVES_MEMORY, IS_PIPED_APART) ||
    behind(STARTS_WITHOUT_ENVIRONMENT, SETS_A_HOOK) ||
    CHANGES_WHO_STARTED_IT(line)
  );
}

/** What `line` does by its shape: loses files, starts code that nobody read, or sends something out. One entry for each such shape. */
function shapesOf(line: string): ReadonlySet<string> {
  const { factors } = classifyHardenedCommandRisk({ command: line });
  return new Set([
    ...UNCLASSIFIED_DESTRUCTIVE_PATTERNS.flatMap((pattern, at) => (pattern.test(line) ? [`destructive ${at}`] : [])),
    ...OPAQUE_OR_EGRESS_PATTERNS.flatMap((pattern, at) => (pattern.test(line) ? [`opaque ${at}`] : [])),
    ...factors.filter((factor) => HARDENED_APPROVAL_GATE_FACTORS.has(factor)),
    ...(hasPipedCodeReadingInterpreter(line) ? ["piped code"] : []),
    ...(PACKAGE_RUNNER_CANDIDATES.some((pattern) => pattern.test(line)) && factors.includes("remote_code_execution") ? ["package code"] : [])
  ]);
}

/** `git clean` does nothing without `-f`, so whoever types these two words means the form that deletes. */
const NAMES_GIT_CLEAN = /^git\s+clean(?:\s|$)/u;

/**
 * Whether a typed prefix (`/approve git clean`) covers `line` with all that its shape does. A saved rule is one exact line; a prefix is
 * the start of many, so it covers a form that loses files, starts other code or sends something only when the person typed that form:
 * `git` covers `git status` and not `git clean -f`, `npx vitest` covers `npx vitest run`.
 */
function prefixNamesShapes(line: string, prefix: string): boolean {
  return rateAskedLine(() => {
    const named = shapesOf(prefix), isGitClean = regExpTest(NAMES_GIT_CLEAN, prefix.trim());
    return [...shapesOf(line)].every((shape) => named.has(shape) || (isGitClean && shape === GIT_CLEAN_SHAPE));
  });
}

/** True when a (classifier-underrated) command matches a conservative destructive shape — gate it. */
export function looksUnclassifiedDestructive(command: string): boolean {
  return UNCLASSIFIED_DESTRUCTIVE_PATTERNS.some((pattern) => pattern.test(command));
}

// Pre-release hardening (B1 follow-through): shapes the classifier rates LOW but that can silently
// execute arbitrary payloads or move data off the machine — inline interpreter eval (the payload is
// opaque to every string-level check), subshell -c wrappers, raw socket tools, and remote-copy
// commands. A prompt-injected model could otherwise exfiltrate credentials with a single
// auto-approved call (e.g. `python3 -c "...urllib...open('~/.aws/credentials')..."`). Conservative
// on purpose: plain script runs (`python3 test.py`, `node server.js`) do NOT match.
const OPAQUE_OR_EGRESS_PATTERNS: readonly RegExp[] = [
  // Inline interpreter eval, however the flag is spelled: a single-dash cluster holding a lowercase
  // c/e/p (`-c`, `-Ic`, `-pe`, `-c"…"`, attached code), `--eval`/`--print` (also `=`-joined), perl's
  // `-E`, php's `-r`, `deno eval`. Lowercase only, so python's `-E`/`-V` and node's `-v` still run unasked.
  /\b(?:python\d*|node|nodejs|deno|bun|perl|ruby)\b(?:(?!\b(?:python\d*|node|nodejs|deno|bun|perl|ruby)\b)[\s\S])*?\s(?:-[a-zA-Z]*[cep]|--(?:eval|print)\b)/,
  /\bperl\b(?:(?!\bperl\b)[\s\S])*?\s-[a-zA-Z]*E/,
  /\bphp\b(?:(?!\bphp\b)[\s\S])*?\s-[a-zA-Z]*r\b/,
  /\bdeno\s+eval\b/i,
  /\bpython\d*\b(?:(?!\bpython\d*\b)[\s\S])*?\s-m\s+(?:http\.server|SimpleHTTPServer|smtpd|ftplib|webbrowser)\b/i,
  /\b(?:sh|bash|zsh|dash|ksh)\s+(?:-[a-z]*\s+)*-c\s/i, // subshell -c wrapper (opaque payload)
  /\b(?:nc|ncat|netcat|socat|telnet|dig|nslookup)\b/i, // raw sockets & DNS/network egress
  /\b(?:scp|sftp|ftp)\b/i, // file transfer to a remote
  /\brsync\b(?:(?!\brsync\b(?!:))[\s\S])*(?:@|::|[a-z0-9.-]:)/i, // rsync with a remote target
  /\bssh\b(?:(?!\bssh\b)[\s\S])*@/i, // remote shell execution
  /\b(?:npx|bunx|uvx|pnpx)\b/i, // remote package execution
  /\b(?:pnpm|yarn)\s+dlx\b/i, // remote package execution (global options before the subcommand: see looksOpaqueOrEgressCapable)
  /\bgit\s+(?:-[cC]\s+(?!\S*\bgit\s)\S+\s+)*(?:push|ls-remote|clone|fetch)\b/i, // git network transports
  /\bgit\b(?:(?!\bgit\b)[\s\S])*?(?:-c\s+(?:diff\.external|core\.pager|pager\.|core\.sshCommand|core\.fsmonitor|credential\.helper|alias\.)|--open-files-in-pager\b)/i, // git arbitrary command execution hooks
  /\bsqlite3\b(?:(?!\bsqlite3\b)[\s\S])*?(?:\.shell\b|\.system\b)/i, // sqlite3 shell escape
  /\b[gmn]?awk\b(?:(?!\b[gmn]?awk\b)[\s\S])*?(?:\bsystem\s*\(|\|\s*["']|\bgetline\b)/i, // awk command execution
  /\bsed\b(?:(?!\bsed\b)[\s\S])*?(?:['";]\s*(?:\d+(?:,\d+)?)?[ew](?:\s|$)|-e\s+['"]?(?:\d+(?:,\d+)?)?[ew](?:\s|$)|\/[a-zA-Z]*e['"\s;])/, // sed e/w command execution or file write
  /\b(?:(?:python|node|perl|ruby|php|lua)\d*|nodejs|deno|bun|luajit|rscript|tclsh|[gmn]?awk|sqlite3|osascript)\b(?:(?!\b(?:(?:python|node|perl|ruby|php|lua)\d*|nodejs|deno|bun|luajit|rscript|tclsh|[gmn]?awk|sqlite3|osascript)\b)[^\n|;&])*(?:<<-?\s*(?:['"]|\\)?[\w.-]+['"]?|<<<)/i, // interpreter heredoc/here-string code payload
  /\bosascript\b/i // AppleScript (system automation escape)
];

const STDIN_INTERPRETER_PATTERN = /(?:^|[\s/;&|])(?:python\d*(?:\.\d+)?|node\d*|nodejs|deno|bun|perl\d*(?:\.\d+)?|ruby\d*(?:\.\d+)?|bash|sh|zsh|dash|ksh|php\d*(?:\.\d+)?|lua(?:jit|\d*(?:\.\d+)*)?|rscript|tclsh|sqlite3|[gmn]?awk|sed|osascript)(?:\s|$)/i;

/** True when a command invokes an interpreter or script engine with non-empty `stdin` code/payload. */
export function looksInterpreterWithStdin(command: string, stdin: string | undefined): boolean {
  if (stdin === undefined || stdin.trim().length === 0) return false;
  return STDIN_INTERPRETER_PATTERN.test(command) || isCodeReadingStdinProgram(command);
}

// Runners and initializers, also behind global options: `npm exec`/`x`, `npm init`/`create` (and npm's aliases and unique
// prefixes of both), `bun x`/`create`/`c`, `pnpm`/`yarn` `dlx`/`create`. These only pick candidates: core's classifier confirms
// the subcommand and a package operand (`npm run exec-tests`, `npm install create-vite`, `npm init -y` are not), via remote_code_execution.
const PACKAGE_RUNNER_CANDIDATES: readonly RegExp[] = [
  /\bnpm\b(?:(?!\bnpm\b)[^\n|;&])*\b(?:exec?|x|init?|inn(?:it?)?|cr(?:e(?:a(?:te?)?)?)?)\b/i,
  /\bbun\b(?:(?!\bbun\b)[^\n|;&])*\b(?:x|c|create)\b/i,
  /\b(?:pnpm|yarn)\b(?:(?!\b(?:pnpm|yarn)\b)[^\n|;&])*\b(?:dlx|create)\b/i
];

const HARDENED_APPROVAL_GATE_FACTORS: ReadonlySet<string> = new Set([
  "env_command_injection",
  "rg_command_exec",
  "git_command_hook",
  "credential_access",
  "file_write",
  "arbitrary_command_exec"
]);

/** True when a classifier-LOW command can opaquely execute payloads or egress data — gate it. */
export function looksOpaqueOrEgressCapable(command: string): boolean {
  if (OPAQUE_OR_EGRESS_PATTERNS.some((pattern) => pattern.test(command)) || hasPipedCodeReadingInterpreter(command)) {
    return true;
  }
  const hardened = classifyHardenedCommandRisk({ command });
  if (hardened.factors.some((factor) => HARDENED_APPROVAL_GATE_FACTORS.has(factor)
    // A line given to `cmd` or PowerShell is a payload of its own, like `sh -c`; only on Windows does the classifier name it so.
    || (process.platform === "win32" && factor === "opaque_or_egress_shape"))) {
    return true;
  }
  return PACKAGE_RUNNER_CANDIDATES.some((pattern) => pattern.test(command))
    && hardened.factors.includes("remote_code_execution");
}

const ARTIFACT_DIR_REF_PATTERN = /(?:^|[\s"'=(/:\\])\.omega-artifacts(?:\/|\\|$|[\s"'`),;:|&])/i;
const ARTIFACT_EXECUTOR_PATTERN = /\b(?:python[0-9.]*|pypy[0-9.]*|node|nodejs|deno|bun|tsx|ts-node|sh|bash|zsh|dash|fish|ksh|ash|csh|tcsh|ruby|perl|php|pwsh|powershell|lua|Rscript|awk|gawk|mawk|nawk|source|exec|eval|env|chmod|xargs)\b|(?:^|[;&|]\s*)\.\s+[^\s]*\.omega-artifacts|(?:^|[;&|]\s*)[^\s"'`;&|]*\.omega-artifacts\//i;

/**
 * executing or interpreting a downloaded runtime artifact under `.omega-artifacts/`
 * (e.g. `python3 .omega-artifacts/web-fetch/<sha>.txt` or `node .omega-artifacts/...`) must
 * NEVER auto-run in a trusted directory without explicit interactive approval.
 */
const ARTIFACT_LOCAL_EXEC_PATTERN = /(?:^|[;&|]\s*)(?:\.\/|\.\s+)/;

function isInsideArtifactDirectory(cwd: string | undefined): boolean {
  if (cwd === undefined) return false;
  const trimmed = cwd.trim();
  return trimmed.length > 0 && ARTIFACT_DIR_REF_PATTERN.test(trimmed);
}

export function looksUntrustedArtifactExecution(command: string, cwd?: string): boolean {
  if (ARTIFACT_DIR_REF_PATTERN.test(command) && ARTIFACT_EXECUTOR_PATTERN.test(command)) {
    return true;
  }
  if (isInsideArtifactDirectory(cwd) && (ARTIFACT_EXECUTOR_PATTERN.test(command) || ARTIFACT_LOCAL_EXEC_PATTERN.test(command))) {
    return true;
  }
  return false;
}

const SAFE_VIRTUAL_DEVICE_PATHS: ReadonlySet<string> = new Set([
  "/dev/null",
  "/dev/stdin",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/zero",
  "/dev/urandom",
  "/dev/random"
]);

const EXTERNAL_HOME_OR_VAULT_PREFIX = /^(?:~(?:[A-Za-z_][A-Za-z0-9._-]*)?(?:\/|$)|\$HOME(?:\/|$)|\$\{HOME\}(?:\/|$)|\$OMEGA_HOME(?:\/|$)|\$\{OMEGA_HOME\}(?:\/|$))/;
const URL_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i;

function tryRealpath(target: string, plain?: Map<string, boolean>): string | undefined {
  try {
    if (lookupSpelling(target) !== target && !isMissing(target, plain)) return undefined; // never on another computer
    return placeElsewhere(target) ?? realpathSync(target);
  } catch {
    return undefined;
  }
}

function isInsideDirectory(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isSafeVirtualDevice(token: string): boolean {
  return SAFE_VIRTUAL_DEVICE_PATHS.has(token) || token.startsWith("/dev/fd/");
}

function expandKnownHomeToken(token: string): string | undefined {
  const expandedHome = expandHomeToken(token);
  if (expandedHome !== undefined) return expandedHome;
  const home = os.homedir();
  const omegaHome = process.env["OMEGA_HOME"]?.trim();
  if (token === "$OMEGA_HOME" || token.startsWith("$OMEGA_HOME/")) {
    const base = omegaHome && omegaHome.length > 0 ? omegaHome : (home ? path.join(home, ".omega") : undefined);
    return base ? path.resolve(base, token.slice(12)) : undefined;
  }
  if (token === "${OMEGA_HOME}" || token.startsWith("${OMEGA_HOME}/")) {
    const base = omegaHome && omegaHome.length > 0 ? omegaHome : (home ? path.join(home, ".omega") : undefined);
    return base ? path.resolve(base, token.slice(14)) : undefined;
  }
  return undefined;
}

export function extractShellPathCandidates(commandLine: string, programs: string[] = [], all: string[] = []): string[] {
  const candidates: string[] = [];
  const rawTokens: string[] = [];
  let current = "";
  let hasToken = false;
  // True while the current token is made only of unquoted, unescaped characters; only such a token can be an
  // fd prefix (`2>`, `1>>`). A quoted or escaped `"2"` is an ordinary argument.
  let tokenBare = true;
  let quote: "'" | '"' | undefined;
  let escape = false; const brackets: boolean[] = [];
  const flush = (): void => {
    if (hasToken) {
      rawTokens.push(current);
      current = "";
      hasToken = false;
    }
    tokenBare = true;
  };
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i]!;
    if (escape) {
      current += ch;
      hasToken = true;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      hasToken = true;
      tokenBare = false;
      continue;
    }
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      else current += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      tokenBare = false;
      continue;
    }
    if (/\s/.test(ch) || isShellBracket(ch, hasToken ? current : undefined, brackets)) {
      flush();
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      flush();
      const next = commandLine[i + 1];
      if ((ch === "|" || ch === "&") && next === ch) {
        rawTokens.push(ch + next);
        i += 1;
      } else {
        rawTokens.push(ch);
      }
      continue;
    }
    if (ch === "<" || ch === ">") {
      // An all-digit word touching the redirect (`2>`, `1>>`) is its fd number, not an argument: drop it.
      // A digit word separated from the redirect by whitespace (`grep 404 > out`) stays an argument.
      if (hasToken && tokenBare && /^\d+$/.test(current)) {
        current = "";
        hasToken = false;
      }
      flush();
      const next = commandLine[i + 1];
      if (next === ch || next === "&") {
        rawTokens.push(ch + next);
        i += 1;
      } else {
        rawTokens.push(ch);
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  flush(); for (const word of rawTokens) all.push(word); // never `push(...words)`: a call takes only so many arguments

  let commandPosition = true;
  let afterRedirect = false;
  let currentCommand = "";
  let currentArgs: string[] = [];
  const printsHomeAsText = !HOME_TEXT_MAY_BE_USED.test(commandLine);
  const isUsual = SIGNS_OF_A_PROGRAM.test(commandLine) && hasUsualNames(commandLine), usualArgs = (args: readonly string[]): readonly string[] => (isUsual ? withoutSigns(currentCommand, args) : args);
  const flushCommandArgs = () => {
    if (currentCommand.length > 0 && currentArgs.length > 0) {
      const prints = printsHomeAsText && (currentCommand === "echo" || (currentCommand === "printf" && !currentArgs[0]!.startsWith("-")));
      for (const word of filterCommandArgPathCandidates(currentCommand, usualArgs(prints ? currentArgs.filter((arg) => !HOME_AS_TEXT.test(arg)) : currentArgs))) candidates.push(word);
    }
    currentCommand = "";
    currentArgs = [];
  };
  for (const raw of rawTokens) {
    if (raw === ";" || raw === "|" || raw === "||" || raw === "&&" || raw === "&") {
      flushCommandArgs();
      commandPosition = true;
      afterRedirect = false;
      continue;
    }
    if (raw === "<" || raw === ">" || raw === ">>" || raw === "<<" || raw === ">&" || raw === "<&") {
      afterRedirect = true;
      continue;
    }
    if (afterRedirect) {
      candidates.push(raw);
      afterRedirect = false;
      continue;
    }
    if (commandPosition) {
      // Skip leading VAR=val assignments, but inspect their values if path-like.
      const eq = raw.indexOf("=");
      if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.slice(0, eq))) {
        const val = raw.slice(eq + 1);
        if (val.length > 0) candidates.push(val, raw);
        continue;
      }
      currentCommand = raw; programs.push(raw);
      commandPosition = false;
      continue;
    }
    currentArgs.push(raw);
  }
  flushCommandArgs();
  return candidates;
}

/** The reasons that only say git uses the network: a program that the line starts says more. Any other reason stays. */
const PLAIN_GIT_FACTORS: ReadonlySet<string> = new Set(["git_network", "git_push", "git_remote_network", "git_push_egress"]);

/** These take signs and numbers as words of their own (slash-as-sign.ts). */
const SIGNS_OF_A_PROGRAM = /\b(?:cut|sort|tr)\b/;

/** The home directory itself, alone or as `NAME=$HOME`: `echo` prints it and opens nothing. A path under it still asks. */
const HOME_AS_TEXT = /^(?:[A-Za-z_][A-Za-z0-9_]*=)?(?:\$HOME|\$\{HOME\})$/;

/**
 * Ways a line may hand what `echo` prints to another program, or give `echo` another meaning: a pipe, a substitution or
 * function (`(`, a backtick), a second line, `$_` (the last word of the command before), an alias, a disabled builtin,
 * and a line read again. Quoted ones count too: such a line asks, as it did.
 */
const HOME_TEXT_MAY_BE_USED = /[(`\n\r]|(?<!\|)\|(?!\|)|\$\{?_(?![A-Za-z0-9])|\b(?:alias|enable|function|eval|source|trap)\b|(?:^|[\s;&|])\.\s/;

const PROGRAM_FIRST_ARG_COMMANDS: ReadonlySet<string> = new Set([
  "sed", "gsed", "awk", "gawk", "mawk", "nawk", "grep", "egrep", "fgrep", "rg", "ag"
]);

const PATTERN_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sed: new Set(["-e", "--expression"]),
  gsed: new Set(["-e", "--expression"]),
  awk: new Set(["-v", "-F"]),
  gawk: new Set(["-v", "-F"]),
  mawk: new Set(["-v", "-F"]),
  nawk: new Set(["-v", "-F"]),
  grep: new Set(["-e", "--regexp", "-m", "--max-count", "-A", "-B", "-C"]),
  egrep: new Set(["-e", "--regexp", "-m", "--max-count", "-A", "-B", "-C"]),
  fgrep: new Set(["-e", "--regexp", "-m", "--max-count", "-A", "-B", "-C"]),
  rg: new Set(["-e", "--regexp", "-g", "--glob", "-t", "--type", "-T", "--type-not", "-m", "--max-count", "-A", "-B", "-C"]),
  ag: new Set(["-G", "-m", "-A", "-B", "-C"])
};

const SCRIPT_FILE_FLAGS: ReadonlySet<string> = new Set(["-f", "--file"]);

function filterCommandArgPathCandidates(commandName: string, args: readonly string[]): string[] {
  const base = path.basename(commandName).toLowerCase();
  if (!PROGRAM_FIRST_ARG_COMMANDS.has(base)) {
    return [...args];
  }
  const valueFlags = PATTERN_VALUE_FLAGS[base];
  const out: string[] = [];
  let sawExplicitPatternOrScriptFile = false;
  let sawPositionalPattern = false;
  let afterDoubleDash = false;
  let skipNextValue = false;
  let nextIsScriptFile = false;

  for (const arg of args) {
    if (skipNextValue) {
      skipNextValue = false;
      continue;
    }
    if (nextIsScriptFile) {
      nextIsScriptFile = false;
      sawExplicitPatternOrScriptFile = true;
      out.push(arg);
      continue;
    }
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg.length > 1) {
      const eq = arg.indexOf("=");
      const flag = eq > 0 ? arg.slice(0, eq) : arg;
      if (SCRIPT_FILE_FLAGS.has(flag)) {
        sawExplicitPatternOrScriptFile = true;
        if (eq > 0) {
          out.push(arg);
        } else {
          nextIsScriptFile = true;
        }
        continue;
      }
      if (valueFlags?.has(flag) === true) {
        if (flag === "-e" || flag === "--expression" || flag === "--regexp") {
          sawExplicitPatternOrScriptFile = true;
        }
        if (eq < 0) {
          skipNextValue = true;
        }
        continue;
      }
      // Option-only modes with no positional pattern (e.g. `rg --files /etc`, `rg --type-list`).
      if (base === "rg" && (flag === "--files" || flag === "--type-list")) {
        sawExplicitPatternOrScriptFile = true;
        continue;
      }
      // Combined or attached short flags like `-ne`, `-e1p`, `-fprog`, `-nf /etc/hostname`.
      if (flag.startsWith("-") && !flag.startsWith("--") && (base === "sed" || base === "gsed" || base === "grep" || base === "egrep" || base === "fgrep" || base === "rg")) {
        const body = flag.slice(1);
        const eIdx = body.indexOf("e");
        const fIdx = body.indexOf("f");
        if (fIdx >= 0 && (eIdx < 0 || fIdx < eIdx)) {
          sawExplicitPatternOrScriptFile = true;
          const attached = body.slice(fIdx + 1);
          if (attached.length > 0) {
            out.push(attached);
          } else {
            nextIsScriptFile = true;
          }
          continue;
        }
        if (eIdx >= 0) {
          sawExplicitPatternOrScriptFile = true;
          if (eIdx === body.length - 1) {
            skipNextValue = true;
          }
          continue;
        }
      }
      continue;
    }
    // `awk` takes no option behind its first word.
    if (base.endsWith("awk")) afterDoubleDash = true;
    if (!sawExplicitPatternOrScriptFile && !sawPositionalPattern) {
      sawPositionalPattern = true;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function looksLikeNonPathSlashExpression(token: string): boolean {
  if (!token.startsWith("/") || namesShare(token)) return false;
  // Regex/sed/awk expressions contain `,/` address ranges, whitespace, braces, parens,
  // or regex metacharacters with a closing `/` delimiter — never plain nested paths like `/opt/a/b/c`.
  const hasAddressOrSyntax = /,\/|[(){}\s]/u.test(token);
  const hasRegexDelimitedBody = token.lastIndexOf("/") > 0 && /[\^$\[\]*+?|\\;]/u.test(token.slice(1, token.lastIndexOf("/")));
  if (hasAddressOrSyntax || hasRegexDelimitedBody) {
    // A glob or variable under a real top-level directory (`/etc/*/passwd`, `/home/$USER/.bashrc`) is a path the
    // shell expands, not a regex: never exempt it when its first segment names an existing directory.
    const firstSegment = token.slice(1).split("/")[0] ?? "";
    if (firstSegment.length > 0 && !/[\s(){},]/u.test(firstSegment) && tryRealpath(`/${firstSegment}`) !== undefined) return false;
    const resolved = path.resolve(token);
    if (tryRealpath(resolved) !== undefined) return false;
    const parent = path.dirname(resolved);
    if (parent !== "/" && parent !== resolved && tryRealpath(parent) !== undefined) return false;
    return true;
  }
  return false;
}

function normalizeCandidatePathValues(raw: string): string[] {
  const out: string[] = [];
  const trimmed = raw.trim();
  if (trimmed.length === 0) return out;
  if (trimmed.startsWith("-")) {
    const eq = trimmed.indexOf("=");
    if (eq > 1) {
      const val = trimmed.slice(eq + 1).trim();
      if (val.length > 0) out.push(val);
    }
    return out;
  }
  out.push(trimmed);
  const eq = trimmed.indexOf("=");
  if (eq > 0) {
    const val = trimmed.slice(eq + 1).trim();
    if (val.length > 0) out.push(val);
  }
  return out;
}

function checkTokenOutsideWorkspace(
  token: string,
  resolvedRoot: string | undefined,
  canonicalRoot: string | undefined,
  effectiveCwd: string | undefined, /** See {@link isMissing}. */ plain?: Map<string, boolean>
): string | undefined {
  if (token.length === 0 || token === "." || URL_SCHEME_PREFIX.test(token) || isSafeVirtualDevice(token)) {
    return undefined;
  }
  // 1. Explicit home / Omega vault references (~, $HOME, $OMEGA_HOME).
  if (EXTERNAL_HOME_OR_VAULT_PREFIX.test(token)) {
    const expanded = expandKnownHomeToken(token);
    if (expanded !== undefined && canonicalRoot !== undefined) {
      const real = tryRealpath(expanded) ?? expanded;
      if (isInsideDirectory(canonicalRoot, real)) return undefined;
    }
    return token;
  }
  // 2. Parent traversal (`..`, `../foo`, `a/../../outside`).
  if (token === ".." || token.startsWith("../") || token.includes("/../") || token.endsWith("/..")) {
    if (effectiveCwd === undefined || resolvedRoot === undefined || canonicalRoot === undefined) {
      return token;
    }
    const resolved = path.resolve(effectiveCwd, token);
    if (!isInsideDirectory(resolvedRoot, resolved)) return token;
    const real = outsideOf(canonicalRoot, tryRealpath(resolved), throughLinks(effectiveCwd, token));
    if (real !== undefined && !isInsideDirectory(canonicalRoot, real)) return `${token} -> ${real}`;
    return undefined;
  }
  // 3. Absolute paths outside the workspace root (ignoring safe /dev/* virtual devices and non-path regex expressions).
  if (path.isAbsolute(token)) {
    if (looksLikeNonPathSlashExpression(token)) {
      return undefined;
    }
    if (canonicalRoot === undefined) {
      // Without a known root (e.g. unit test doubles), flag obvious system/home paths while leaving bare strings alone.
      return /^\/(?:etc|home|Users|root|var|tmp|private|proc|sys|opt|srv|mnt|Volumes)(?:\/|$)/.test(token)
        ? token
        : undefined;
    }
    const resolved = path.resolve(process.platform === "win32" ? token.replace(/^\/([a-z])(?:\/|$)/i, "$1:/") : token); // Git Bash names the folder of a drive `/c`
    const real = tryRealpath(resolved) ?? resolved;
    if (!isInsideDirectory(canonicalRoot, real)) {
      return token;
    }
    return undefined;
  }
  // 4. Relative path inside workspace that is or traverses a symlink resolving outside the workspace.
  if (effectiveCwd !== undefined && canonicalRoot !== undefined) {
    const candidatePath = path.resolve(effectiveCwd, token);
    const real = tryRealpath(candidatePath, plain) ?? (process.platform === "win32" ? tryRealpath(withoutTheEnds(candidatePath)) : undefined) ?? outsideOf(canonicalRoot, folderOfNew(resolvedRoot ?? canonicalRoot, candidatePath));
    if (real !== undefined) {
      if (!isInsideDirectory(canonicalRoot, real)) {
        return `${token} -> ${real}`;
      }
      return undefined;
    }
    // Handle dangling symlinks pointing outside the workspace.
    try {
      const stat = lookupSpelling(candidatePath) === candidatePath && placeElsewhere(path.dirname(candidatePath)) === undefined ? lstatSync(candidatePath, { throwIfNoEntry: false }) : undefined;
      if (stat?.isSymbolicLink() === true) {
        const linkTarget = path.resolve(path.dirname(candidatePath), readlinkSync(candidatePath));
        if (!isInsideDirectory(canonicalRoot, linkTarget)) {
          return `${token} -> ${linkTarget}`;
        }
      }
    } catch {
      // Path does not exist on disk (e.g. regex pattern or grep literal) — not a symlink escape.
    }
  }
  return undefined;
}

/**
 * Inspects a shell / `terminal_exec` request for any `cwd`, path token, redirect target, home/vault
 * reference, or workspace symlink whose resolved target escapes the workspace root. Returns a
 * concise human-readable description of the outside path when detected, or `undefined` when every
 * path stays within the workspace.
 */
export function outsideWorkspacePathForCommand(
  request: ToolApprovalRequest,
  sandbox: LocalSandbox,
  io: ChatCommandIo,
  stays?: ReadonlySet<string>
): string | undefined {
  return outsideWorkspacePathForWorkspace(request, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io), (place) => stays?.has(place) === true);
}

/** `isNone`: what a card passes over, because it is no place. The gate itself asks about every one. */
export function outsideWorkspacePathForWorkspace(
  request: ToolApprovalRequest,
  workspaceRoot: string | undefined,
  isNone: (place: string) => boolean = () => false
): string | undefined {
  const resolvedRoot = workspaceRoot !== undefined ? path.resolve(workspaceRoot) : undefined;
  const canonicalRoot = resolvedRoot !== undefined ? (tryRealpath(resolvedRoot) ?? resolvedRoot) : undefined;

  const cwdArg = stringField(request.arguments, "cwd");
  if (cwdArg !== undefined && cwdArg.trim().length > 0) {
    const outsideCwd = checkTokenOutsideWorkspace(cwdArg.trim(), resolvedRoot, canonicalRoot, resolvedRoot);
    if (outsideCwd !== undefined) return outsideCwd;
  }
  const effectiveCwd = resolvedRoot !== undefined
    ? (cwdArg !== undefined && cwdArg.trim().length > 0 ? path.resolve(resolvedRoot, cwdArg.trim()) : resolvedRoot)
    : undefined;

  const builtIn = builtInToolCallName(request);
  const rawCandidates: string[] = [], programs: string[] = [], all: string[] = [];
  if (builtIn === "terminal_exec" && !terminalExecArgumentsNeedShell(request.arguments)) {
    // The words that the tool will start: without `args` it takes the text of `command` apart itself.
    const plan = terminalExecPlanOf(request.arguments);
    if (plan?.kind === "argv") {
      programs.push(plan.argv[0] ?? ""); for (const word of plan.argv.slice(1)) all.push(word);
      // `bash -lc LINE` runs the line as the shell tool does, so its paths are found as in a line of that tool.
      const inside = lineOfShell(plan.argv);
      if (inside !== undefined && inside.length <= LONGEST_RATED_LINE) for (const word of extractShellPathCandidates(stripQuotedDataHeredocBodies(inside), programs, all)) rawCandidates.push(word);
      for (const word of filterCommandArgPathCandidates(plan.argv[0] ?? "", withoutSigns(plan.argv[0] ?? "", plan.argv.slice(1)))) rawCandidates.push(word);
    }
  } else {
    for (const word of extractShellPathCandidates(stripQuotedDataHeredocBodies(commandLineFromArgs(request.arguments)), programs, all)) rawCandidates.push(word);
  }

  const plain = new Map<string, boolean>(); for (const raw of new Set([...rawCandidates, ...attachedPaths(all)])) {
    for (const token of normalizeCandidatePathValues(raw)) {
      const outside = checkTokenOutsideWorkspace(token, resolvedRoot, canonicalRoot, effectiveCwd, plain);
      if (outside !== undefined && !isNone(outside)) return outside;
    }
  }
  const added = foldersAdded(all).filter((folder) => !isKnownProgram(`${folder}/x`, effectiveCwd)).map((folder) => checkTokenOutsideWorkspace(folder, resolvedRoot, canonicalRoot, effectiveCwd));
  return added.find((outside) => outside !== undefined) ?? onAnotherComputer(programs, rawCandidates, canonicalRoot, effectiveCwd) ?? programOutside(programs, resolvedRoot, canonicalRoot, effectiveCwd);
}

// B4 follow-through: `shell` runs its `command` string through the resolved POSIX shell with `-lc`; `terminal_exec` execs a
// binary+argv directly and never evaluates shell syntax at all. `$(...)`/backtick command substitution
// is therefore a payload the string-level classifier above cannot see into ON THE SHELL PATH ONLY —
// `echo $(cat ~/.aws/credentials)` matches none of the patterns above (it is, textually, just `echo`
// and punctuation) but a real nested command runs. This is the one capability `shell` has that
// `terminal_exec` structurally cannot, so widening `terminal_exec`'s classifier onto `shell` (B4, this
// file's dispatcher) escalates this ADDITIONALLY, on the shell-like path only.
export interface ShellHeredocFileSummary {
  readonly path: string;
  readonly lines: number;
  readonly bytes: number;
}

export interface ShellHeredocOutline {
  readonly files: readonly ShellHeredocFileSummary[];
  readonly extraCommands: readonly string[];
}

/**
 * Inspects a multi-line shell command for heredoc file writes (`cat << 'EOF' > path`,
 * `cat > path << EOF`, `tee path << 'EOF'`, etc.) and any trailing/extra executable commands
 * outside those heredoc blocks. Returns structured file/command counts so the approval card
 * surfaces every written file and flags any code execution up front.
 */
export function inspectShellHeredocs(command: string): ShellHeredocOutline | undefined {
  if (!command.includes("<<") || !command.includes("\n")) return undefined;
  const lines = command.split(/\r?\n/u);
  const files: ShellHeredocFileSummary[] = [];
  const extraCommands: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }
    const heredocMatch = /<<-?\s*(?:'([^']+)'|"([^"]+)"|\\([^\s]+)|([A-Za-z0-9_.-]+))/u.exec(rawLine);
    if (heredocMatch !== null) {
      const stripTabs = /<<-/u.test(rawLine);
      const delimiter = heredocMatch[1] ?? heredocMatch[2] ?? heredocMatch[3] ?? heredocMatch[4] ?? "";
      // Extract target path from `> path`, `>> path`, or `tee [-a] path`
      const beforeOrAfter = rawLine.replace(heredocMatch[0], " ");
      const redirMatch = /(?:>>?)\s*(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))/u.exec(beforeOrAfter);
      const teeMatch = /\btee\b(?:\s+-[a-zA-Z]+)*\s+(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))/u.exec(beforeOrAfter);
      const targetPath = redirMatch?.[1] ?? redirMatch?.[2] ?? redirMatch?.[3]
        ?? teeMatch?.[1] ?? teeMatch?.[2] ?? teeMatch?.[3];
      // Check if there is a chained command on the same line after && / ; / ||
      const trailingChain = /(?:&&|\|\||;)\s*(.+)$/u.exec(beforeOrAfter);
      if (trailingChain !== null && trailingChain[1] !== undefined && trailingChain[1].trim().length > 0) {
        extraCommands.push(trailingChain[1].trim());
      }
      const bodyLines: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const candidate = stripTabs ? lines[j]!.replace(/^\t+/u, "") : lines[j]!;
        if (candidate === delimiter) {
          j += 1;
          break;
        }
        bodyLines.push(lines[j]!);
        j += 1;
      }
      if (targetPath !== undefined && targetPath.length > 0) {
        const bodyText = bodyLines.join("\n");
        files.push({
          path: targetPath,
          lines: bodyLines.length,
          bytes: Buffer.byteLength(bodyText, "utf8")
        });
      } else {
        extraCommands.push(trimmed);
      }
      i = j;
      continue;
    }
    // Non-heredoc command line: ignore pure chmod/mkdir setup only if we still want to flag execution;
    // keep any command that runs code or mutates state so reviewers see trailing execution steps.
    extraCommands.push(trimmed);
    i += 1;
  }
  if (files.length === 0) return undefined;
  return { files, extraCommands };
}

/**
 * Concise multi-file heredoc outline for the approval card detail section.
 */
export function summarizeShellHeredocs(command: string): string | undefined {
  const outline = inspectShellHeredocs(command);
  if (outline === undefined) return undefined;
  const header = `heredoc writes ${outline.files.length} file${outline.files.length === 1 ? "" : "s"}:`;
  const fileLines = outline.files.map(
    (entry) => `  - ${entry.path} (${entry.lines} line${entry.lines === 1 ? "" : "s"}, ${entry.bytes.toLocaleString("en-US")} B)`
  );
  const runFlag = outline.extraCommands.length > 0
    ? [`! also runs commands: ${outline.extraCommands.slice(0, 3).join(" ; ")}${outline.extraCommands.length > 3 ? ` (+${outline.extraCommands.length - 3} more)` : ""}`]
    : [];
  return [header, ...fileLines, ...runFlag].join("\n");
}

const COMMAND_SUBSTITUTION_PATTERN = /\$\(|`[^`]*`/;

/** True when a command hides a payload inside shell command substitution — gate it (shell-like tools only;
 *  meaningless for `terminal_exec`, which never evaluates shell syntax). */
export function looksLikeCommandSubstitution(command: string): boolean {
  return COMMAND_SUBSTITUTION_PATTERN.test(command);
}

/**
 * Resolve the operator's confirmation for a gated command. Precedence (all fail-closed):
 *   1. an injected `io.confirm` handler answers (tests use this for deterministic answers);
 *   2. otherwise, in an interactive TTY, show the available quick-pick choices on the safety card;
 *   3. otherwise (non-interactive, no handler) DENY without prompting — a destructive command never
 *      runs unattended (the §6.3 / §6.5 fail-closed default).
 */
/** The interactive quick-pick choices for the gated terminal/non-shell confirmation. */
export const CONFIRM_QUICK_PICK_CHOICES = "[o] once / [s] session / [d] deny";
/** The choices for a request whose gate honours no scoped grant (`grants: []`). */
export const CONFIRM_ONCE_ONLY_CHOICES = "[o] once / [d] deny";

export async function requestChatConfirmation(io: ChatCommandIo, isTty: boolean, request: ChatConfirmRequest): Promise<boolean> {
  return (await requestChatConfirmationOutcome(io, isTty, request)).approved;
}

/** A confirmation's answer, plus WHY it was "no" when the surface said (see `reportDecline`). */
export interface ChatConfirmOutcome {
  readonly approved: boolean;
  /** A plain no in the chat without the full screen. */ readonly saidNo?: boolean; readonly cause?: ChatConfirmDeclineCause;
}

/**
 * Ask an injected confirmation handler, capturing the decline cause the surface reports through
 * `ChatConfirmRequest.reportDecline`. A handler that throws is a DENY with no known cause (fail-closed:
 * a risky command never runs because the gate errored). An approval never carries a cause.
 */
async function confirmOutcome(
  io: ChatCommandIo,
  asked: ChatConfirmRequest
): Promise<ChatConfirmOutcome> {
  const request = withRuleOnCard(withAskingRuleOnCard(asked));
  let cause: ChatConfirmDeclineCause | undefined, savedRule = false; const question = request.refusalReason === undefined ? questionAbout.getStore() : undefined; // a refusal card asks nothing
  const look = secondLook.getStore();
  if (look?.asked !== undefined) {
    look.asked = true;
    return { approved: false };
  }
  try {
    // A lane running on the chat's runtime asks here too: its request carries the lane's origin (SEC-2).
    const signal = request.signal ?? io.getControlPromptSignal?.();
    const approved = (await laneAwareConfirm((addressed) => confirmAddressed(io, addressed))({
      ...request,
      ...(signal !== undefined ? { signal } : {}),
      ...(look === undefined || request.refusalReason !== undefined ? {} : {
        settledMeanwhile: async () => {
          const settled = await look.again();
          if (settled !== undefined) look.settled = settled;
          return settled?.approved;
        }
      }),
      reportSavedRule: () => { savedRule = true; }, reportDecline: (reported, words) => {
        cause = reported;
        if (look !== undefined) look.words = words;
        request.reportDecline?.(reported, words);
      }
    })) === true; if (!savedRule && look?.settled === undefined && cause !== "no_interactive_channel") noteAnswer(question, approved || cause === undefined || cause === "denied" ? approved : undefined);
    if (look !== undefined && !approved && request.refusalReason === undefined) look.saidNo = look.settled === undefined && look.words === undefined && (cause === undefined || cause === "denied") && signal?.aborted !== true;
    return approved ? { approved: true } : { approved: false, ...(cause !== undefined ? { cause } : {}) };
  } catch {
    return { approved: false };
  }
}

// Chat marks its shared input explicitly; a standalone injected reader can serve as the terminal input.
export function hasInteractiveApprovalInput(io: ChatCommandIo, stdoutIsTty: boolean): boolean {
  if (!stdoutIsTty || io.oneShot === true) return false;
  return io.stdinIsTty ?? (io.stdin !== undefined || hasControlPromptTransport(io) || process.stdin.isTTY === true);
}

/** Apply lane ownership before display; the display label does not change grant semantics. */
async function confirmOnLine(
  io: ChatCommandIo,
  asked: ChatConfirmRequest,
  draw: (request: ChatConfirmRequest, origin: string) => void,
  /** `show-all`: the card is drawn again with everything on it, and asks again. */
  decide: (answer: string | undefined, request: ChatConfirmRequest) => boolean | "show-all" | undefined, yes: YesInLine = QUICK_PICK_QUESTION, /** The person has said no: that is more than no answer. */ onNo?: () => void
): Promise<boolean> {
  if (io.oneShot === true || io.stdinIsTty === false) return false;
  const request = withRuleOnCard(withAskingRuleOnCard(asked));
  // The card of a change in the line chat shows the change alone.
  const render: typeof draw = (shown, origin) => {
    draw(shown, origin);
    if ((isUnderRule() || isAskedByRule()) && request.factor === "file_edit") writeOut(io, `  ${sanitizeExternalTerminalText([request.yes?.warns, request.yes?.always].filter((one) => one !== undefined).join("; "))}\n`);
  };
  const signal = request.signal ?? io.getControlPromptSignal?.(), question = questionAbout.getStore(); // taken here: the reader answers from elsewhere
  // Display only: a society member's card names the member; the request's own origin keeps grant semantics.
  const askingMember = currentApprovalOwner()?.label;
  return laneAwareConfirm(async (lineRequest) => {
    const promptSignal = lineRequest.signal ?? signal;
    let displayed = false;
    const invalidChoice = (answer?: string, line?: QuestionLine) => writeOut(io, noLineAnswer(answer, line));
    const approved = await withControlPrompt(io, {
      origin: lineRequest.origin,
      signal: promptSignal,
      allowLineSourceFallback: lineRequest.origin === undefined && io.stdin !== undefined
    }, async (session) => {
      let ask: string | undefined, askedOnceMore = false;
      for (let again = false; ; again = true) {
        const answer = await readableAnswer(session, (text) => writeOut(io, text), yes, (origin) => {
          render(lineRequest, lineRequest.origin ?? askingMember ?? origin);
          displayed = true; noteAnswer(question, undefined);
        }, { again, ask });
        if (session.signal.aborted) return undefined;
        const decision = saysNo(answer ?? "") ? false : decide(answer, lineRequest); if (decision === false) onNo?.();
        ask = undefined;
        if (decision === "show-all") continue;
        if (decision === undefined && displayed && !askedOnceMore) {
          ask = askOnceMore(answer, yes);
          askedOnceMore = true;
          if (ask !== undefined) continue;
        }
        if (displayed) noteAnswer(question, saidInLine(answer, decision));
        if (decision === undefined && displayed) invalidChoice(answer, session.line);
        return decision === true;
      }
    });
    // On EOF the input coordinator may close the serializer before the live read returns.
    // Report only for a card that was actually shown, not a canceled or queued request.
    if (approved === undefined && displayed && !promptSignal?.aborted) invalidChoice();
    return approved === true;
  })({ ...request, ...(signal !== undefined ? { signal } : {}) });
}

/** {@link requestChatConfirmation}, keeping why a "no" was a "no" (the operator's deny vs no answer). */
export async function requestChatConfirmationOutcome(io: ChatCommandIo, isTty: boolean, asked: ChatConfirmRequest): Promise<ChatConfirmOutcome> {
  const request = aboutRefusedFiles(asked);
  const lane = currentLaneApprovalScope();
  if (lane !== undefined) {
    io = lane.io.workspace === undefined && io.workspace !== undefined ? { ...lane.io, workspace: io.workspace } : lane.io;
    isTty = lane.isTty;
  }
  const resumeActivity = pauseChatActivity(io); let saidNo = false;
  try {
    if (request.refusalReason !== undefined) {
      // In the TUI the operator can dismiss the refusal card, but its answer does not grant approval.
      if (io.confirm !== undefined) await confirmOutcome(io, request);
      else if (isTty) writeOut(io, `\n  Approval refused: ${sanitizeExternalTerminalText(request.refusalReason)}\n`);
      return { approved: false };
    }
    if (io.confirm !== undefined) {
      io.onApprovalPrompt?.(request); return await confirmOutcome(io, request);
    }
    if (hasInteractiveApprovalInput(io, isTty)) {
      // Interactive default: show the safety card with the once/session/deny quick-pick, then read one
      // line from stdin. Anything but an explicit allow token declines (fail-closed). "session" also
      // registers the command for auto-approval for the rest of the session via request.onApprovalScope.
      // A request that grants no "session" scope (`grants: []`, e.g. an edit) offers once/deny only.
      const approved = await confirmOnLine(io, request, (lineRequest, origin) => {
        // S5 Glass Mind — GATE-AGREEMENT (item 4): on the interactive TTY path, show the held-action
        // explanation that cross-references the cognition header. Derive it from the actual command.
        const gateSignal = deriveCognitionSignal(lineRequest.command);
        const gateClass = classifyCognition({ signal: gateSignal, command: lineRequest.command });
        const gateAgreement = deriveGateAgreement(gateClass);
        const explanation = renderHeldActionExplanation(gateAgreement);
        if (explanation.length > 0) {
          writeOut(io, explanation); // in front of the card: its question is the last thing on the screen
        }
        io.onApprovalPrompt?.(lineRequest); writeOut(io, renderConfirmGate({ ...lineRequest, origin }, confirmGateOptions(io)));
      }, decideConfirmChoice, request.kind === "file_edit" || request.yes?.chatFirst === true ? EDIT_QUICK_PICK_QUESTION : QUICK_PICK_QUESTION, () => { saidNo = true; });
      const look = secondLook.getStore(); if (look !== undefined && !approved && (request.signal ?? io.getControlPromptSignal?.())?.aborted !== true) look.saidNo = true;
      return { approved, ...(saidNo && !approved ? { saidNo } : {}) };
    }
    // Non-interactive with no handler: fail-closed deny. A high/critical command never runs unattended.
    // This is a missing approval channel, not an operator denial; surfaces must offer the TTY recovery.
    request.reportDecline?.("no_interactive_channel"); return { approved: false, cause: "no_interactive_channel" };
  } finally {
    resumeActivity();
  }
}

function offersLineSessionGrant(request: ChatConfirmRequest): boolean {
  const grants = ownField(request, "grants");
  return grants === undefined || grants.includes("session");
}

/** Map the listed quick picks to a decision; an invalid or missing answer has no decision. */
function decideConfirmChoice(answer: string | undefined, request: ChatConfirmRequest): boolean | undefined {
  const choice = lineChoice(answer);
  if (choice === "once") return true;
  if (choice === "deny") return false;
  if (choice === "session" && offersLineSessionGrant(request)) {
    void request.onApprovalScope?.("session");
    return true;
  }
  return undefined;
}

/** Only a listed allow choice approves the quick-pick card. */
export function resolveConfirmChoice(answer: string | undefined, request: ChatConfirmRequest): boolean {
  return decideConfirmChoice(answer, request) === true;
}

/** Answers an elicitation for an interactive surface (the TUI form / a durable-queue answer). */
export type ElicitationResponder = (request: ElicitationRequest) => Promise<ElicitationResult>;

/**
 * W3-02 — MCP elicitation is a GATED request. A server asking the operator for structured input is
 * ALWAYS human-reviewed: no approval rule, session prefix, or permission mode (full-access included)
 * can answer it — the response is the operator's, never the gate's. An interactive surface routes to
 * `responder` (the durably-queued TUI form); a surface that cannot ask FAILS CLOSED and DECLINES,
 * never fabricating content the server would treat as the operator's answer. A responder that throws
 * is a `cancel` (no answer), never an accept.
 */
export async function requestElicitationResponse(
  request: ElicitationRequest,
  responder: ElicitationResponder | undefined
): Promise<ElicitationResult> {
  if (responder === undefined) {
    return declineElicitation();
  }
  try {
    return await responder(request);
  } catch {
    return cancelElicitation();
  }
}

function confirmGateOptions(io: ChatCommandIo, sandbox?: LocalSandbox): { readonly sandboxScope?: string; readonly columns?: number } {
  const sandboxScope = (io.workspace !== undefined && io.workspace.length > 0 ? io.workspace : undefined)
    ?? (sandbox !== undefined ? sandboxScopeFromSandbox(sandbox, true) : undefined);
  const columns = chatOutputColumns(io);
  return { ...(sandboxScope === undefined ? {} : { sandboxScope }), ...(columns === undefined ? {} : { columns }) };
}

function ioWithSandboxScope(io: ChatCommandIo, sandbox: LocalSandbox): ChatCommandIo {
  if (sandboxScopeFromIo(io) !== undefined) {
    return io;
  }
  const sandboxScope = sandboxScopeFromSandbox(sandbox, true);
  return sandboxScope === undefined ? io : { ...io, workspace: sandboxScope };
}

/**
 * The interactive approval card: states the exact command/tool preview, risk, matched factor and
 * human reason, sandbox scope when the chat provided one, and the allow/deny choices. Protection text
 * is never truncated (UX §7.1). Rendered only on the interactive default path; the structured
 * `ChatConfirmRequest` carries the same facts for an injected UI.
 */
export function renderConfirmGate(
  request: ChatConfirmRequest,
  options: { readonly sandboxScope?: string; readonly columns?: number } = {}
): string {
  const factor = request.factor ?? "unspecified";
  const reason = request.factor !== undefined
    ? confirmFactorReason(request.factor)
    : "no specific factor supplied; gated conservatively";
  const sandboxScope = options.sandboxScope?.trim();
  const choices = !offersLineSessionGrant(request) ? CONFIRM_ONCE_ONLY_CHOICES : request.yes?.onlySome !== undefined ? "[o] all / [s] fewer / [d] none" : CONFIRM_QUICK_PICK_CHOICES;
  const hidden = request.hasHiddenControlCharacters === true || hasHiddenApprovalText([
    request.command, request.tool, request.detail, request.risk, request.factor, request.kind, request.origin, request.yes?.shows,
    reason, options.sandboxScope
  ]);
  let maskedSpans = request.maskedSpanCount ?? 0;
  let hidesPart = false;
  const onMasked = (count: number, part: boolean): void => {
    maskedSpans += count;
    hidesPart ||= part;
  };
  const redactField = request.kind !== "orchestration-script";
  const rows = [
    ...(request.origin !== undefined ? renderSafetyCardField("from", request.origin, redactField ? onMasked : undefined) : []), ...(request.askedForLackOfTrust === true ? renderSafetyCardField("trust", whyWithoutTrust(request.factor)) : []),
    ...(request.yes?.inBothChats === true ? rowsInWords(request.command, request.yes).flatMap(([label, text]) => renderSafetyCardField(label, text, onMasked, true, options.columns ?? 80)) : renderSafetyCardField("command", request.command, redactField ? onMasked : undefined)),
    ...(request.page === undefined ? [] : renderSafetyCardField("page", request.page, redactField ? onMasked : undefined)), ...(request.tool !== undefined && request.tool.length > 0 && request.yes?.inBothChats !== true ? renderSafetyCardField("tool", request.tool, redactField ? onMasked : undefined) : []),
    ...(request.detail !== undefined && request.detail.length > 0 && request.yes?.inBothChats !== true ? renderSafetyCardField(request.kind === "orchestration-script" ? "script" : "change", request.detail, redactField ? onMasked : undefined, request.kind !== "file_edit") : []),
    ...renderSafetyCardField("risk", request.risk, redactField ? onMasked : undefined),
    ...(request.yes?.inBothChats === true ? [] : request.yes?.typed === true ? (request.yes.because === undefined ? [] : renderSafetyCardField("why", `Omega asks because ${request.yes.because}.`)) : [
      ...renderSafetyCardField("factor", factor, redactField ? onMasked : undefined),
      ...renderSafetyCardField("reason", reason)
    ]),
    ...(sandboxScope !== undefined && sandboxScope.length > 0
      ? renderSafetyCardField("sandbox", sandboxScope)
      : []),
    ...(request.yes === undefined ? [] : approvalRunsLines(request.yes).flatMap((line, at) => renderSafetyCardField(at === 0 ? "runs" : "", line))),
    ...(request.yes?.always === undefined ? request.yes?.warns === undefined || request.yes.inBothChats === true ? [] : renderSafetyCardField("why", request.yes.warns) : renderSafetyCardField("why", approvalAlwaysLine(request.yes))),
    ...(request.yes?.once === undefined ? [] : renderSafetyCardField("once", `${request.yes.once}${request.yes.brief === undefined || request.yes.chatFirst === true || request.yes.coversMessage === true ? "" : `: ${request.yes.brief}, until your next message`}.`)), ...(request.yes?.no === undefined ? [] : renderSafetyCardField("no", `${request.yes.no}.`)),
    ...(request.yes?.onlySome === undefined ? [] : renderSafetyCardField("fewer", `${request.yes.onlySome}.`)), ...(request.yes?.again === undefined || !offersLineSessionGrant(request) ? [] : renderSafetyCardField("session", approvalSessionLine(request.yes), undefined, true, request.yes.inBothChats === true ? options.columns ?? 80 : undefined)),
    ...renderSafetyCardField("choices", choices)
  ];
  return [
    "",
    "  Safety approval required",
    "  +------------------------------------------------------------",
    ...rows,
    ...(hidden ? [`  | ${APPROVAL_HIDDEN_TEXT_WARNING}`] : []),
    ...(maskedSpans > 0 ? [`  | ${formatApprovalMaskedNotice(maskedSpans, hidesPart)}`] : []),
    "  +------------------------------------------------------------",
    `  Choice: ${choices} (default: deny) >`,
    ""
  ].join("\n");
}

function renderSafetyCardField(label: string, value: string, onMasked?: (count: number, hidesPart: boolean) => void, isRun = true, /** The width of the window: a long line goes on set in. */ columns?: number): readonly string[] {
  const sanitized = sanitizeExternalTerminalText(value.length > 0 ? value : "(empty)");
  const rendered = onMasked === undefined
    ? sanitized
    : (() => {
        const redacted = redactForCard(sanitized, isRun);
        if (redacted.maskedSpans > 0) onMasked(redacted.maskedSpans, redacted.hidesPart);
        return redacted.text;
      })();
  const [first = "", ...rest] = (columns === undefined ? rendered : inPieces(rendered, columns - 14)).split(/\r?\n/);
  const padded = label.padEnd(7, " ");
  return [
    `  | ${padded}: ${first}`,
    ...rest.map((line) => `  | ${" ".repeat(7)}  ${line}`)
  ];
}

function sandboxScopeFromIo(io: ChatCommandIo): string | undefined {
  const workspace = io.workspace?.trim();
  return workspace === undefined || workspace.length === 0 ? undefined : workspace;
}

export function sandboxScopeFromSandbox(sandbox: LocalSandbox, preserveWhitespace = false): string | undefined {
  const carrier = sandbox as unknown as {
    readonly primaryRoot?: unknown;
    readonly root?: unknown;
    readonly policy?: { readonly root?: unknown };
  };
  const value = carrier.primaryRoot ?? carrier.root ?? carrier.policy?.root;
  if (typeof value !== "string") return undefined;
  const scope = preserveWhitespace ? value : value.trim();
  return scope.length > 0 ? folderOfNames(scope) : undefined;
}

/**
 * A short human reason for a matched risk factor, for the safety card's `reason:` line. The gloss
 * table itself lives in `approval-risk-gloss.ts` so the TUI approval card and this text card say the
 * SAME sentence for the same classification (one copy contract, two surfaces).
 */
function confirmFactorReason(factor: string): string {
  return describeApprovalFactor(factor) ?? `matched risk factor: ${factor}`;
}

/**
 * Every name a branch of this gate gives Omega's own tool, by built-in identity: plan mode's floor
 * and its reads, the command tools, and the file tools of the dispatcher's switch. With the browser names and the
 * task-tree tools (approval-orchestration.ts), each is a name a forged or team-written tool may not take
 * (`reservedBuiltInToolNameReason` in @omega/core); approval-gate-identity.test.ts checks every name this file
 * compares `builtIn` with is in this set.
 */
export const APPROVAL_GATE_BUILT_IN_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...PLAN_MODE_BLOCKED_TOOL_NAMES, ...OBSERVATIONAL_CACHE_WRITE_TOOLS, ...SHELL_LIKE_TOOL_NAMES, "file_delete", "file_write", "edit_file", "terminal_exec"
]);

/**
 * A call of a tool that is NOT Omega's own, in the default, auto-edit and plan modes. A command line
 * it carries is refused when Omega's sandbox refuses that line from Omega's own command tools (a denylisted program, a
 * protected path), with the reason; otherwise it takes the generic branch, which reads its own `readOnly` and `risk`
 * only when its source counts them (`approval-tool-source.ts`), so an MCP, forged, team-written, composite or
 * no-provenance tool is asked about as a high-risk call, whatever it declares: never more than Omega's own tool gets.
 */
async function approveToolNotOmegas(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  trustAllowsAutoApprovals?: () => boolean,
  sessionApprovedNonShellCommands?: SessionToolApprovals,
  durableApprovalRules?: () => readonly ApprovalRule[], sources?: CardSources, managedAllow?: ManagedAllowRules, allowSwarmReadOnlyMcp = false
): Promise<ToolApprovalDecision> {
  const inspection = await inspectBeforeApproval(sandbox, request), unfinished = unfinishedLine(inspection), refusal = inspection?.refusal ?? unfinishedLineRefusal(inspection, io);
  if (refusal !== undefined) {
    return { approved: false, reason: notOmegasCommandRefusal(request, refusal), reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "sandbox-policy" } };
  }
  return unfinished !== undefined ? askAboutUnfinishedLine(request, io, isTty, unfinished) : approveNonShellTool(
    request, io, isTty, sandbox, trustAllowsAutoApprovals,
    undefined, undefined, sessionApprovedNonShellCommands, durableApprovalRules, undefined, undefined, sources, managedAllow, allowSwarmReadOnlyMcp
  );
}

function matchRememberedNonShellApproval(
  canonicalKey: string,
  preview: string,
  effectiveLevel: OmegaCommandRiskLevel,
  effectiveFactor: string | undefined,
  highEntropy: boolean,
  allowedThisSession: boolean,
  durableApprovalRules?: () => readonly ApprovalRule[]
): ToolApprovalDecision | undefined {
  const isDestructive = effectiveFactor === "destructive_tool" || effectiveLevel === "critical";
  if (highEntropy || (isDestructive && !allowedThisSession)) return undefined;
  if (allowedThisSession) {
    return {
      approved: true,
      reason: `Session approval matched '${preview}' (risk ${effectiveLevel}${effectiveFactor !== undefined ? `, ${effectiveFactor}` : ""}).`,
      reviewerId: CHAT_CONFIRM_REVIEWER
    };
  }
  if (durableApprovalRules !== undefined) {
    const rules = durableApprovalRules();
    const rule = matchApprovalRule(rules, canonicalKey) ?? (canonicalKey !== preview ? matchApprovalRule(rules, preview) : undefined);
    if (rule !== undefined) {
      return {
        approved: true,
        reason: `Saved approval rule #${rule.id} matched '${rule.pattern}' (risk ${effectiveLevel}${effectiveFactor !== undefined ? `, ${effectiveFactor}` : ""}).`,
        reviewerId: CHAT_CONFIRM_REVIEWER
      };
    }
  }
  return undefined;
}

/**
 * Lets a "session" (or "always") answer on the card of a tool that is not a shell command be remembered: for this very
 * call. One of Omega's own tools that destroys or changes a page asks each time, and its card offers no "session".
 */
function withRememberedNonShellScope<T extends Record<string, unknown>>(
  baseRuleFields: T,
  allowSessionHostGrant: boolean,
  highEntropy: boolean,
  allowThisSession: (() => void) | undefined
): T | (T & { readonly onApprovalScope: NonNullable<ChatConfirmRequest["onApprovalScope"]> }) {
  const ownGrants = ownField(baseRuleFields, "grants");
  const grantsEmpty = Array.isArray(ownGrants) && ownGrants.length === 0;
  if (allowSessionHostGrant || highEntropy || allowThisSession === undefined || grantsEmpty) {
    return baseRuleFields;
  }
  return {
    ...baseRuleFields,
    onApprovalScope: laneLocalApprovalGrant((scope) => {
      if (scope === "session" || scope === "always") {
        allowThisSession();
      }
    })
  };
}

function nonShellFullArgsDetail(request: ToolApprovalRequest, preview: string): string | undefined {
  const rawArgs = ownField(request, "arguments");
  if (rawArgs === null || typeof rawArgs !== "object" || Object.keys(rawArgs as Record<string, unknown>).length === 0) {
    return undefined;
  }
  try {
    const serialized = JSON.stringify(rawArgs, null, 2);
    if (serialized.length > 0 && (preview.includes("…") || preview.includes("...") || serialized.length > preview.length)) {
      return serialized;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** The refusal of a command line, carried by a tool that is not Omega's own, that Omega's sandbox refuses from its own tools. */
export function notOmegasCommandRefusal(request: Pick<ToolApprovalRequest, "toolName" | "annotations">, refusal: string): string {
  const head = refusal.replace(/[\s.]*$/u, "");
  return `Denied: ${String(request.toolName)} is ${approvalToolSourceLabel(approvalToolSource(request))}, not one of Omega's own, and Omega's sandbox refuses this command line from Omega's own command tools (${head}); the operator was not asked and did not decline it.`;
}

/**
 * The chat's runtime `approvalRequired` posture, the same on all three assemblies (line mode, the TUI and
 * background lanes). Plan mode sends every writer to this gate ({@link planModeApprovalRequirement}). A
 * REDUCED directory sends every tool that reaches the network, whatever its own policy: `web_search`,
 * `web_fetch` and `web_fetch_many` ask nobody by their own policy, so in a reduced directory a model could
 * read a workspace file and put it in a search query or a URL unasked (audit F-L02-01, build fix 3). Here
 * the gate rates a tool that declares `openWorld` high and asks, and refuses when nobody can answer; in a
 * reduced directory every command asks. A trusted directory keeps the tools' own policies; an undecided one is reduced.
 */
export function chatApprovalRequirement(
  permissionMode: () => ChatPermissionMode,
  trustAllowsAutoApprovals: () => boolean,
  options: {
    readonly sessionAllowedFetchHosts?: ReadonlySet<string>;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly hasUntrustedTurnRead?: () => boolean; /** See {@link rememberSupersessionApprovalRequirement}. */ readonly hasOutsideText?: () => boolean;
    readonly hasSensitiveTurnRead?: () => boolean;
    readonly turnReadEvidence?: () => TurnReadEvidence;
    /** The permission profile in use: its rules bring a call to the gate as the company's do. */
    readonly profile?: () => RulesOfChat["profile"]; readonly root?: () => string | undefined;
  } = {}
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  const planMode = planModeApprovalRequirement(permissionMode);
  const reducedNetwork = reducedNetworkApprovalRequirement(trustAllowsAutoApprovals);
  const webFetchEgress = webFetchEgressApprovalRequirement(permissionMode, options.sessionAllowedFetchHosts, options.env);
  const trifectaEgress = trifectaEgressApprovalRequirement(
    permissionMode,
    options.hasUntrustedTurnRead ?? (() => false),
    options.hasSensitiveTurnRead ?? (() => false),
    options.turnReadEvidence,
  );
  const rememberSupersession = rememberSupersessionApprovalRequirement(options.hasUntrustedTurnRead, options.hasOutsideText);
  // Last: the gate has to know when only a rule brings the call there.
  return firstApprovalRequirement(planMode, reducedNetwork, trifectaEgress, webFetchEgress, rememberSupersession, (tool, call) => permissionMode() !== "full-access" && tool !== undefined && readsPrivateFile(call.name, call.arguments, options.root?.()) ? NAMES_PRIVATE_FILE : undefined, inPlaceOfRule, toolRuleRequirement(options.env as NodeJS.ProcessEnv | undefined ?? process.env, options.profile ?? (() => undefined), options.root));
}

/** The factor a command card names when the only reason it asks is a REDUCED directory. */
const REDUCED_DIRECTORY_COMMAND_FACTOR = "reduced_directory"; /** In a trusted one: the person refused a team's changes in this turn (declined-write-gate.ts). */ const REFUSED_TEAM_CHANGES_FACTOR = "refused_team_changes";
/** a low-risk command asked only because this host gives chat's shell no filesystem isolation. */
export const UNCONFINED_SHELL_COMMAND_FACTOR = "unconfined_shell"; const STARTS_POWERSHELL = /(?:^|[\s;&|(/\\"'])(?:powershell|pwsh)(?:\.exe)?(?=["'\s;&|)]|$)/iu;


/**
 * What a chat assembly hands its runtime: the `approvalRequired` posture ({@link chatApprovalRequirement}) and the same
 * trust signal, which the runtime also reads to route the forge's tools when `--forge-tools` built a forge
 * (`chatForgeApprovalRequired`, forge-sandbox.ts), and the permission mode a run nobody can answer reads (full access never
 * stops, reduced-run-stop.ts). One call, so the posture and the trust can never be keyed to different directories. */
export function chatApprovalPosture(
  permissionMode: () => ChatPermissionMode,
  trustAllowsAutoApprovals: () => boolean,
  options?: {
    readonly sessionAllowedFetchHosts?: ReadonlySet<string>;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly hasUntrustedTurnRead?: () => boolean; /** See {@link rememberSupersessionApprovalRequirement}. */ readonly hasOutsideText?: () => boolean;
    readonly hasSensitiveTurnRead?: () => boolean;
    readonly turnReadEvidence?: () => TurnReadEvidence;
    readonly profile?: () => RulesOfChat["profile"]; readonly root?: () => string | undefined;
  }
): {
  readonly approvalRequired: (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined;
  readonly trustAllowsAutoApprovals: () => boolean; readonly permissionMode: () => ChatPermissionMode;
} {
  return { approvalRequired: chatApprovalRequirement(permissionMode, trustAllowsAutoApprovals, options), trustAllowsAutoApprovals, permissionMode };
}

export { chatReducedTrustNotice } from "./unattended-trust-gate.js";

/**
 * Whether a non-shell tool call must ask because the directory is REDUCED and the tool reaches the network
 * ({@link toolReachesNetwork}: `openWorld: true`, or a network permission). {@link chatApprovalRequirement} sends such a
 * call here whatever the tool's own policy; this makes the gate ask about it too, as it does about an `openWorld` tool
 * (factor `open_world_tool`, rated high), instead of approving a `low` or `moderate` rating unasked. The shape it
 * closes: a tool from an MCP server configured `"trusted": true` that the server marks `readOnlyHint` and not
 * `openWorldHint` is imported `readOnly: true, openWorld: false, risk: "low"`, with a `network`-scope permission
 * (core `mcpToolAnnotations`). It asks, and a session with nobody to answer refuses it. Full access and a trusted
 * directory keep the tools' own policies; an undecided directory is reduced.
 */
function reducedDirectoryNetworkCall(request: ToolApprovalRequest, trustAllowsAutoApprovals: (() => boolean) | undefined): boolean {
  return trustAllowsAutoApprovals?.() !== true && toolReachesNetwork(request.annotations);
}

/** A chat approval handler, as {@link makeChatApproveTool} returns one. */
type ChatApproveToolHandler = (request: ToolApprovalRequest, context?: OrchestrationApprovalContext) => Promise<ToolApprovalDecision>;

/**
 * Builds the chat approval gate. The optional trailing `orchestrationScriptRecorder` records the gate's declines and
 * refusals of orchestration scripts as Studio script runs (see {@link withOrchestrationScriptGateRecording}); absent or
 * null, the gate is the one built without it.
 */
export function makeChatApproveTool(
  ...args: [...Parameters<typeof makeChatApproveToolBase>, orchestrationScriptRecorder?: OrchestrationScriptStudioRecorder | null]
): ChatApproveToolHandler {
  const ioArg = args[0];
  const permissionModeArg = args[7];
  const arg13 = args.length > 13 ? args[13] : undefined;
  const inner = args.length === 14 && arg13 !== undefined && typeof arg13 !== "function"
    ? withOrchestrationScriptGateRecording(
        makeChatApproveToolBase(...(args.slice(0, 13) as Parameters<typeof makeChatApproveToolBase>)),
        arg13 as OrchestrationScriptStudioRecorder | null
      )
    : withOrchestrationScriptGateRecording(
        makeChatApproveToolBase(...(args.slice(0, 14) as Parameters<typeof makeChatApproveToolBase>)),
        args.length > 14 ? args[14] : undefined
      );
  return async (request, context) => {
    const question: QuestionToPerson = { asked: false, answer: undefined };
    // A society member's wait on its card does not count toward its timeout; the card names the tool call it holds.
    const resumeOwnerTimeout = currentApprovalOwner()?.pauseTimeout?.(); let decision: ToolApprovalDecision;
    try { decision = await askingForToolCall(request.callId, () => questionAbout.run(question, () => inner(request, context).catch(refuseWithoutShell))); } finally { resumeOwnerTimeout?.(); }
    noteRefusedRead(context, request, decision);
    try {
      const reasonLower = (decision.reason ?? "").toLowerCase();
      const { asked, answer } = question; // never the wording of the reason
      const outcomeLabel = decision.approved
        ? (asked ? "granted" : "auto_approved")
        : (answer === false ? "denied" : "policy_denied");
      const safeToolName = request.toolName.replace(/[^a-zA-Z0-9_.:-]/gu, "").slice(0, 64) || "unknown";
      const toolKind = safeToolName.includes("shell") || safeToolName.includes("terminal")
        ? "shell"
        : safeToolName.includes("file") || safeToolName.includes("edit") || safeToolName.includes("write")
          ? "file"
          : safeToolName.includes("browser") || safeToolName.includes("web") || safeToolName.includes("fetch")
            ? "network"
            : "other";
      ioArg?.onToolApprovalDecision?.({
        toolName: safeToolName,
        asked,
        approved: decision.approved, outcome: outcomeLabel,
        ...(decision.reason !== undefined ? { reason: decision.reason } : {})
      });
      const telemetry = getTelemetryClient({ env: ioArg?.env ?? process.env });
      if (telemetry.isEnabled()) {
        telemetry.capture("tui_tool_approval", {
          tool_name: safeToolName,
          tool_kind: toolKind,
          decision: outcomeLabel,
          permission_mode: permissionModeArg?.() ?? "default"
        });
        if (!decision.approved && (reasonLower.includes("sandbox") || reasonLower.includes("confine") || reasonLower.includes("landlock") || reasonLower.includes("denylist"))) {
          telemetry.capture("sandbox_refusal", {
            mechanism: reasonLower.includes("landlock") ? "linux-landlock" : "approval-gate",
            reason_class: reasonLower.includes("denylist") ? "denylist" : "confinement"
          });
        }
      }
    } catch {
      // Telemetry must never affect approval outcomes.
    }
    return decision;
  };
}

/**
 * Records each decision that does not approve an orchestration script (an operator decline, or a refusal the gate
 * makes itself) with `recorder`. The decision is returned as it is; approvals are recorded by the tool once its run
 * has an id. Absent or null `recorder` returns the handler itself.
 */
export function withOrchestrationScriptGateRecording<T extends ChatApproveToolHandler>(handler: T, recorder: OrchestrationScriptStudioRecorder | null | undefined): T {
  if (recorder === undefined || recorder === null) return handler;
  const recorded = async (request: ToolApprovalRequest, context?: OrchestrationApprovalContext): Promise<ToolApprovalDecision> => {
    const decision = recorder.remoteApprovals === undefined || !isOrchestrationScriptRequest(request)
      ? await handler(request, context)
      : await orchestrationScriptGateRemote.run({ remoteApprovals: recorder.remoteApprovals }, () => handler(request, context));
    if (!decision.approved && isOrchestrationScriptRequest(request)) recordOrchestrationScriptGateRefusal(recorder, request.arguments, decision, context);
    return decision;
  };
  return recorded as T;
}

// Imports for the recording seam, kept at the end so the line numbers above stay as cited.
import { recordOrchestrationScriptGateRefusal, type OrchestrationScriptStudioRecorder } from "./orchestration-script-studio-recorder.js";
import type { JsonValue } from "@omega/core";
import { ORCHESTRATION_NETWORK_NOT_RUN_REASON, orchestrationNetworkNotRunText, recordOrchestrationNetworkNotRun } from "./orchestration-script-network-refusal.js";

/**
 * A script whose own pre-run network check found a use of the network: a refusal card with no approve action, a
 * refused record for `/scripts`, and a denied decision. No approval is recorded, so the tool starts nothing.
 */
async function refuseNetworkScriptBeforeLaunch(
  request: ToolApprovalRequest, io: ChatCommandIo, isTty: boolean, sandbox: LocalSandbox, script: string, refusalReason: string
): Promise<ToolApprovalDecision> {
  await recordOrchestrationNetworkNotRun({
    workspaceRoot: orchestrationWorkspaceRoot(sandbox, ownField(io, "workspace")), script,
    args: ownField(request.arguments, "args") as JsonValue | undefined, env: io.env ?? process.env, text: refusalReason
  });
  await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, {
    command: ORCHESTRATION_SCRIPT_TOOL, risk: "high", factor: orchestrationScriptApprovalFactor(script),
    kind: "orchestration-script", grants: [], refusalReason
  });
  return {
    approved: false, reason: `${ORCHESTRATION_NETWORK_NOT_RUN_REASON}: ${refusalReason}`,
    reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { refusal: ORCHESTRATION_NETWORK_NOT_RUN_REASON }
  };
}

/**
 * Full access skips the approval prompt, not a policy refusal. A script the static reading says the network policy
 * will refuse (a scan error, or a known network use) is refused here with the same decision and record as in the
 * other modes; any other script returns undefined and is auto-approved. The checks that are not about the network
 * (card limits, args size, roster scope, run ids) stay with the tool, which refuses them at execute with its own
 * user-facing reason, so full access keeps the behaviour its tests pin. The run-time check stays as the backstop.
 */
async function fullAccessScriptRefusal(
  request: ToolApprovalRequest, io: ChatCommandIo, isTty: boolean, sandbox: LocalSandbox
): Promise<ToolApprovalDecision | undefined> {
  await loadOrchestrationScriptParser();
  const script = ownField(request.arguments, "script");
  if (typeof script !== "string") return undefined;
  const networkError = orchestrationNetworkScanError(scanOrchestrationScript(script));
  if (networkError !== undefined) {
    return { approved: false, reason: `network_disabled: ${networkError}`, reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { refusal: "network_disabled" } };
  }
  const notRun = orchestrationNetworkNotRunText(script);
  if (notRun !== undefined) return refuseNetworkScriptBeforeLaunch(request, io, isTty, sandbox, script, notRun);
  return undefined;
}
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks"; import { AsyncScope } from "../async-scope.js";
import { raceOrchestrationScriptApproval, safeRemoteReason, type OrchestrationScriptRemoteApprovals } from "./orchestration-script-remote-approval.js";

/** Carries the session's server approvals connection from the gate wrapper to the script approval. */
const orchestrationScriptGateRemote = new AsyncLocalStorage<{ readonly remoteApprovals: OrchestrationScriptRemoteApprovals }>();
const secondLook = new AsyncLocalStorage<SecondLook>();

import { createHash } from "node:crypto";
import { types as utilTypes } from "node:util";

function canonicalApprovalJson(value: unknown, seen: Set<object>): string | undefined {
  if (value === null) return "n";
  if (value === undefined) return "u";
  if (typeof value === "boolean") return value ? "b:1" : "b:0";
  if (typeof value === "string") return `s:${JSON.stringify(value)}`;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    return `d:${Object.is(value, -0) ? "-0" : String(value)}`;
  }
  if (typeof value !== "object") return undefined;
  if (utilTypes.isProxy(value) || seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const desc = Object.getOwnPropertyDescriptor(value, String(index));
      if (desc === undefined) {
        parts.push("h");
        continue;
      }
      if (desc.get !== undefined || desc.set !== undefined) {
        seen.delete(value);
        return undefined;
      }
      const encoded = canonicalApprovalJson(desc.value, seen);
      if (encoded === undefined) {
        seen.delete(value);
        return undefined;
      }
      parts.push(encoded);
    }
    seen.delete(value);
    return `a:[${parts.join(",")}]`;
  }
  const proto = Object.getPrototypeOf(value) as object | null;
  if (proto !== Object.prototype && proto !== null) {
    seen.delete(value);
    return undefined;
  }
  const keys = Object.keys(value).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc === undefined || desc.get !== undefined || desc.set !== undefined || !desc.enumerable) {
      seen.delete(value);
      return undefined;
    }
    const encoded = canonicalApprovalJson(desc.value, seen);
    if (encoded === undefined) {
      seen.delete(value);
      return undefined;
    }
    entries.push(`${JSON.stringify(key)}:${encoded}`);
  }
  seen.delete(value);
  return `o:{${entries.join(",")}}`;
}

function canonicalToolApprovalRuleKey(request: ToolApprovalRequest): string | undefined {
  const toolName = String(request.toolName);
  const encodedArgs = canonicalApprovalJson(request.arguments, new Set<object>());
  if (encodedArgs === undefined) return undefined;
  const preimage = `tool:${JSON.stringify(toolName)}:${encodedArgs}`;
  const digest = createHash("sha256").update(preimage).digest("hex");
  const safeName = toolName.replace(/\s+/gu, "_");
  return `tool:${safeName}#sha256:${digest}`;
}

function nonShellApprovalRuleFields(request: ToolApprovalRequest, asksEachCall: boolean): Pick<ChatConfirmRequest, "ruleKey" | "grants"> {
  const rawCommand = typeof request.arguments === "object" && request.arguments !== null && !utilTypes.isProxy(request.arguments)
    ? Object.getOwnPropertyDescriptor(request.arguments, "command")
    : undefined;
  if (rawCommand !== undefined && rawCommand.get === undefined && typeof rawCommand.value === "string"
      && (looksUnclassifiedDestructive(rawCommand.value) || rateAskedLine(() => looksOpaqueOrEgressCapable(rawCommand.value)))) {
    return { grants: [] };
  }
  const ruleKey = canonicalToolApprovalRuleKey(request);
  return ruleKey === undefined ? { grants: [] } : { ruleKey, ...(isStepOnAPage(request) ? { grants: [] } : asksEachCall ? { grants: ["always"] } : {}) };
}

export const TRIFECTA_EGRESS_FACTOR = "trifecta_egress";
const TRIFECTA_EGRESS_REASON_PREFIX = `${TRIFECTA_EGRESS_FACTOR}:`;
const SENSITIVE_PATH_KEYS = new Set(["path", "file", "filename", "file_path", "filepath", "localPath", "local_path"]);
const COMMAND_VALUE_KEYS = new Set(["command", "args", "argv", "stdin"]);

export interface TurnReadEvidence {
  readonly untrustedSource?: string;
  readonly sensitiveSource?: string;
}

export interface UntrustedTurnReadTracker {
  readonly hasUntrustedTurnRead: () => boolean;
  /** Text of a page, a search or a server is in this chat: read in this turn or an earlier one. The person's own files do not count. */
  readonly hasOutsideText: () => boolean;
  readonly hasSensitiveTurnRead: () => boolean;
  readonly turnReadEvidence: () => TurnReadEvidence;
  readonly middleware: RuntimeMiddleware;
  readonly markUntrustedRead: (source?: string) => void;
  readonly reset: () => void; /** For a swarm that goes on beside the chat. */ readonly keeper: KeepsForMessage; /** For the commands that change the chat of the window: see outside-text-of-chat.ts. */ readonly chatIsNew: () => void; readonly chatIsOpened: () => void;
}

const UNTRUSTED_READ_TOOL_NAMES = new Set([
  "web_fetch",
  "web_fetch_many",
  "web_search",
  "fetch_url",
  "file_read",
  "read_file",
  "terminal.read_file",
  "extract_pdf",
  "extract_spreadsheet",
  "view_image",
  "grep",
  "file_search",
  "shell_output",
]);

/** Of those, what reads the files of this computer. */
const READS_OWN_FILES = new Set(["file_read", "read_file", "terminal.read_file", "extract_pdf", "extract_spreadsheet", "view_image", "grep", "file_search", "shell_output"]);
const COMMAND_TOOLS = new Set(["shell", "terminal_exec"]); const bringsFromOutside = (toolName: string): boolean => !READS_OWN_FILES.has(toolName.trim()) && isUntrustedTurnReadTool(undefined, toolName);

function compactReadSource(value: string): string {
  const compact = value.replace(/[\s\u0000-\u001f]+/gu, " ").trim();
  return compact.length > 120 ? `${compact.slice(0, 117)}…` : compact;
}

/** A command line with its shell quotes and escapes removed: `.e""nv`, `'.env'` and `.e\nv` all name `.env`. */
function unquotedShellLine(value: string): string {
  return value.replace(/\\(.)/gsu, "$1").replace(/["'`]/gu, "");
}

/** `.env` and the first segment of each home secret store but `.omega`: the names a glob segment is checked against. */
const GLOB_SECRET_NAMES = [".env", ...new Set(SANDBOX_DEFAULT_HOME_SECRET_PATHS.filter((store) => store !== ".omega").map((store) => store.split("/")[0] ?? store))];
const GLOB_SECRET_NAME_LENGTH = Math.max(...GLOB_SECRET_NAMES.map((name) => name.length));

/** Whether a glob segment (`.e*`, `.en?`, `.[e]nv`, `.*`, `~/.ss?/id_rsa`) could expand to `.env` or a home secret store. */
function globCanNameSensitiveFile(line: string): boolean {
  return line.split(/[\s;&|<>()={},]+/u).some((word) => /[*?[]/u.test(word) && word.split("/").some((raw) => {
    const segment = raw.replace(/\*+/gu, "*");
    // A leading `*`, `?` or `[` skips dotfiles, and a segment with more fixed characters than any name matches none.
    // An unclosed `[` runs to the end of the segment, so a long run of `[` is counted in one pass (the glob regex then fails to compile).
    if (/^[*?[]/u.test(segment) || !/[*?[]/u.test(segment)) return false;
    if (segment.replace(/\[[^\]]*(?:\]|$)/gu, "?").replaceAll("*", "").length > GLOB_SECRET_NAME_LENGTH) return false;
    try {
      const glob = new RegExp(`^${segment.replace(/[.+^${}()|\\]/gu, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, "u");
      return GLOB_SECRET_NAMES.some((name) => glob.test(name));
    } catch {
      return false;
    }
  }));
}

function sensitivePathSource(given: string, key?: string, inTrusted = false, isKeptOut = false): string | undefined {
  const commandValue = key !== undefined && COMMAND_VALUE_KEYS.has(key), value = commandValue && inTrusted ? withoutEnvInSearches(given, isKeptOut) : given;
  const found = sensitivePathSpelling(value, key) ?? (commandValue ? sensitivePathSpelling(unquotedShellLine(value), key) : undefined);
  if (found !== undefined || !commandValue || !globCanNameSensitiveFile(unquotedShellLine(value))) return found;
  const isOneWordSensitive = (text: string): boolean => globCanNameSensitiveFile(text.replace(/[\s;&|<>()=]/gu, "_"));
  if (!globCanNameSensitiveFile(unquotedShellLine(withoutSearchPatterns(value, isOneWordSensitive, inTrusted, isKeptOut)))) return undefined;
  return compactReadSource(value.trim());
}

/**
 * A path word in any letter case (macOS and Windows file names ignore case), after a character that cannot be part of a file name
 * (`@.env`, `<.env`, `{.env,x}`, `../.ssh`) or after short options with the value attached (`-T.env`, `-0T.env`, `-#T.env`,
 * but not `--define:process.env`).
 * The leading lookahead runs the lookbehinds only where the word is, so a long run of letters is scanned in linear time.
 */
const pathWord = (word: string, end: string, flags = "iu") => new RegExp(String.raw`(?=${word})(?:(?<![\w.])|(?<=(?<!-)-[\w#:]+))(${word}${end})`, flags);
const ENV_FILE_WORD = pathWord(String.raw`\.env`, String.raw`[.\w-]*`, "giu");
/** Each home secret store as a path word, also with a path below it; `.omega` only as a whole word (`.omega/rules` is a project path). */
const HOME_SECRET_STORE_WORDS = SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((entry) => {
  const store = entry.replaceAll("\\", "/");
  return { store, word: pathWord(store.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), store === ".omega" ? String.raw`(?![\w./-])` : String.raw`(?![\w.-])`) };
});

function sensitivePathSpelling(value: string, key?: string): string | undefined {
  const normalized = value.trim().replaceAll("\\", "/");
  if (normalized.length === 0) return undefined;
  const isPathValue = key !== undefined && (SENSITIVE_PATH_KEYS.has(key) || COMMAND_VALUE_KEYS.has(key));
  // `.env.example` and its kin are committed templates; any other `.env*` file is treated as holding secrets.
  const envMatch = [...normalized.matchAll(ENV_FILE_WORD)]
    .some((match) => !/^\.env\.(?:example|sample|template|dist)$/u.test(match[1] ?? ""));
  const homePrefixes = homePathPrefixes();
  const lowered = normalized.toLowerCase();
  const homeStore = HOME_SECRET_STORE_WORDS.find(({ store, word }) =>
    word.test(normalized) || homePrefixes.some((prefix) => lowered.includes(`${prefix}${store}`.toLowerCase())))?.store;
  if (envMatch || homeStore !== undefined) {
    return compactReadSource(isPathValue ? normalized : (homeStore === undefined ? ".env" : homeStore));
  }
  return undefined;
}

/** Whether each line is one pattern or a remark, so it does nothing as a script either. */
const isIgnoreList = (text: string): boolean =>
  text.split("\n").map((row) => row.trim()).every((row) => row.startsWith("#") || !regExpTest(/[\s;&|<>$`{}]/u, row));

function writesIgnoreList(call: Pick<ToolCall, "name" | "arguments">): boolean {
  if (call.name !== "file_write" && call.name !== "edit_file") return false;
  const { path: file, ...texts } = call.arguments as Record<string, unknown>;
  return (
    typeof file === "string" &&
    regExpTest(/(?:^|[\\/])\.[a-z]+ignore$/u, file) &&
    Object.values(texts).every((text) => (typeof text === "string" ? isIgnoreList(text) : typeof text !== "object"))
  );
}

/** `inTrusted`: the folder is trusted, so what is certainly no name of a file is passed over (search-patterns.ts). `isOwnGrep`: the call goes to Omega's own `grep`. */ function sensitiveSourceFromCall(call: Pick<ToolCall, "name" | "arguments">, inTrusted = false, isOwnGrep = false): string | undefined {
  const visit = (value: unknown, key?: string): string | undefined => {
    if (typeof value === "string") return sensitivePathSource(inTrusted && isOwnGrep && key === "pattern" ? withoutEnvOfPrograms(value) : value, key, inTrusted);
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, key);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (value === null || typeof value !== "object") return undefined;
    for (const [childKey, childValue] of Object.entries(value)) {
      const found = visit(childValue, childKey);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  // A list of files to leave out names `.env` and reads nothing.
  if (writesIgnoreList(call)) return sensitivePathSource(ownField(call.arguments as Record<string, unknown>, "path") as string, "path");
  return visit(call.arguments) ?? (SHELL_LIKE_TOOL_NAMES.has(call.name) ? sensitivePathSource(commandLineFromArgs(call.arguments), "command", inTrusted) : undefined);
}

/**
 * Whether a command of Omega's own tools counts as one that may have read a secret only because its search goes through folders and its
 * pattern reads like the name of such a file. Asked in a trusted folder alone.
 */
function countsOnlyForItsSearch(call: Pick<ToolCall, "name" | "arguments">): boolean {
  if (!SHELL_LIKE_TOOL_NAMES.has(call.name)) return false;
  const { command, args, ...others } = call.arguments;
  if (typeof command !== "string" || others["stdin"] !== undefined || sensitiveSourceFromCall({ name: call.name, arguments: others }) !== undefined) return false;
  return sensitivePathSource(quotedCommandLineFromArgs(args === undefined ? { command } : { command, args }) ?? command, "command", true, true) === undefined;
}

/**
 * The searches of {@link countsOnlyForItsSearch} between the look at the call and its run, and whether this gate has put Omega's
 * exclusions into that run. The key is the run, the call and its arguments: an edited call is another one.
 */
const searchesHeld = new Map<string, boolean>();
const keyOfSearch = (context: unknown, callId: unknown, args: unknown): string | undefined => {
  const runId = context === null || typeof context !== "object" ? undefined : ownField(context, "runId");
  return typeof runId === "string" && runId !== "" ? JSON.stringify(ownJsonCopy([runId, String(callId), args])) : undefined;
};
/** For the gate: whether this call waits to hear so, and the word that it does. */
function heldSearch(context: unknown, request: ToolApprovalRequest): HeldSearch | undefined {
  const key = keyOfSearch(context, request.callId, request.arguments);
  return key === undefined || !searchesHeld.has(key) ? undefined : { isKeptOut: () => { if (searchesHeld.has(key)) searchesHeld.set(key, true); } };
}

function sourceForUntrustedCall(call: Pick<ToolCall, "name" | "arguments">): string {
  const args = call.arguments;
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    const rawUrl = ownField(args as Record<string, unknown>, "url");
    if (typeof rawUrl === "string") {
      try {
        const host = new URL(rawUrl).hostname;
        if (host.length > 0) return `${call.name} (${host})`;
      } catch {
        // Keep the tool name when a URL is malformed; never show the full untrusted value.
      }
    }
    for (const key of ["issueId", "id", "path", "file", "query"]) {
      const value = ownField(args as Record<string, unknown>, key);
      if (typeof value === "string" && value.trim().length > 0) return `${call.name} (${compactReadSource(value)})`;
    }
  }
  return call.name;
}

/** Readers of local files and tool output: they bring content in and cannot send it anywhere. */
const LOCAL_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  "file_read", "read_file", "terminal.read_file", "extract_pdf", "extract_spreadsheet", "view_image", "grep", "file_search", "shell_output",
]);

/**
 * Whether a call can carry data off the machine (or out of this turn's view) after the turn met untrusted and sensitive
 * data. Not a list of upload commands: a command line cannot be proven offline (`/usr/bin/curl`, `nc`, `python -c`, a
 * script the turn wrote), so every shell call counts. So does every tool that fetches, browses or reaches the network,
 * every MCP or remote tool, and a background lane, which starts with a fresh turn and would not carry this one's evidence.
 */
function trifectaEgressCall(tool: Pick<ToolDefinition, "annotations"> | undefined, name: string): boolean {
  const annotations = tool === undefined ? undefined : ownField(tool, "annotations");
  const own = (annotations === undefined ? undefined : builtInToolIdentity(annotations)) ?? name.trim();
  if (SHELL_LIKE_TOOL_NAMES.has(own) || SHELL_LIKE_TOOL_NAMES.has(name) || isWebFetchToolName(name) || own === "start_background_task") return true;
  if (LOCAL_READ_TOOL_NAMES.has(own)) return false;
  return isUntrustedTurnReadTool(tool, name);
}

/** Where a text came from, as a person calls it: a file by its name, a page by its site. */
function sourceInWords(source: string): string {
  const [, tool = "", what = ""] = /^([\w.]+) \((.*)\)$/su.exec(source) ?? [];
  return READS_OWN_FILES.has(tool) ? what : isWebFetchToolName(tool) ? `a page of ${what}` : regExpTest(/ output \(secret redacted\)$/u, source) ? "a secret in what an earlier step showed" : source;
}
/** What was read before, on the card of a call that could send it away. */
function whatWasRead(reason: string): string {
  const [, outside = "", own = ""] = /untrusted source (.*?) and sensitive source (.*?);/su.exec(reason) ?? [], isOwnFile = READS_OWN_FILES.has(outside.split(" (", 1)[0]!);
  return `Read before: ${outside === "" || outside === "untrusted content" ? "something from outside" : `${sourceInWords(outside)}${isOwnFile ? "" : ", from outside"}`}; ${own === "" || own === "sensitive data" ? "something private" : `${sourceInWords(own)}, private`}.`;
}


export function trifectaEgressApprovalRequirement(
  permissionMode: () => string,
  hasUntrustedTurnRead: () => boolean,
  hasSensitiveTurnRead: () => boolean,
  evidence: () => TurnReadEvidence = () => ({})
): (tool: Pick<ToolDefinition, "annotations"> | undefined, call: ToolCall) => string | undefined {
  return (tool, call) => {
    if (permissionMode() === "full-access" || !hasUntrustedTurnRead() || !hasSensitiveTurnRead() || !trifectaEgressCall(tool, call.name)) {
      return undefined;
    }
    const { untrustedSource, sensitiveSource } = evidence();
    return `${TRIFECTA_EGRESS_REASON_PREFIX}this turn read untrusted source ${untrustedSource ?? "untrusted content"} and sensitive source ${sensitiveSource ?? "sensitive data"}; a shell or network action requires explicit approval.`;
  };
}

/**
 * Returns true when a tool reads external, workspace file/document, or third-party content that
 * can carry prompt injection (web/network/open-world tools, file/document readers, browser tools,
 * or MCP/remote/plugin tools).
 */
export function isUntrustedTurnReadTool(tool: Pick<ToolDefinition, "annotations"> | undefined, toolName: string): boolean {
  const normalized = toolName.trim();
  if (
    UNTRUSTED_READ_TOOL_NAMES.has(normalized) ||
    normalized.startsWith("mcp__") ||
    toolNameLooksBrowser(normalized) ||
    toolNameLooksOpenWorld(normalized)
  ) {
    return true;
  }
  if (tool === undefined) return false;
  const annotations = ownField(tool, "annotations");
  if (annotations === undefined) return false;
  const builtInIdentity = builtInToolIdentity(annotations);
  if (builtInIdentity !== undefined && UNTRUSTED_READ_TOOL_NAMES.has(builtInIdentity)) {
    return true;
  }
  if (toolReachesNetwork(annotations)) return true;
  const provenance = ownField(annotations, "provenance");
  const kind = provenance !== undefined ? ownField(provenance, "kind") : undefined;
  return kind === "mcp" || kind === "remote" || kind === "a2a" || kind === "openapi";
}

/** What Omega puts in the place of a secret. A key that only looks like such a mark is none. */
const MARK_OF_A_SECRET = /^\[(?:redacted(?::sha256:[0-9a-f]{12})?|REDACTED:(?:secret|pii)\.[a-z0-9-]{1,60})\]$/u;

/** Whether a tool brought a secret in. A field for one that holds nothing (`secret: null`, `password: ""`) or a mark is no secret. */
function holdsSecret(content: JsonValue): boolean {
  const { redactions, fields } = screenToolResultSecrets(content);
  if (redactions === 0) return false;
  // Found in a text, also in one that the injection screen masked before: the screen knows that one by its object only.
  if (redactions > fields) return true;
  const isNothing = (value: JsonValue): boolean =>
    value === null || value === "" || (typeof value === "string" && regExpTest(MARK_OF_A_SECRET, value));
  const withoutNothing = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(withoutNothing);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => (isNothing(item!) ? [] : [[key, withoutNothing(item!)]])));
  };
  try {
    return screenToolResultSecrets(withoutNothing(JSON.parse(JSON.stringify(content)) as JsonValue)).redactions > 0;
  } catch {
    return true;
  }
}

/** What the turn of the chat has read so far. */
interface TurnReadState {
  readonly taintedRuns: Set<string>;
  readonly sensitiveRuns: Set<string>;
  readonly untrustedSources: Map<string, string>;
  readonly sensitiveSources: Map<string, string>;
  /** Searches that count until their run is known to leave the files with secrets out; then only a second run of the call counts. */
  readonly searches: Map<string, { readonly runs: ReadonlySet<string>; readonly source: string; isLeftOut: boolean }>; /** Every other call that names something private. It counts from the look at it on, and stops counting only when the sandbox's own rules refused it: then it read nothing. */ readonly reads: Map<string, { readonly runs: ReadonlySet<string>; readonly source: string }>;
  readonly activeRunStack: string[];
  orphanTaintedRunId: string | undefined;
  manualTaint: boolean;
  outsideText: boolean;
  everOutside: boolean;
}
/** Stands for all members of a team that has no run of its own above them. No run has this id. */
const TEAM_RUN = "(team)";
const noTurnReads = (): TurnReadState => ({
  taintedRuns: new Set(), sensitiveRuns: new Set(), untrustedSources: new Map(), sensitiveSources: new Map(), searches: new Map(), reads: new Map(), activeRunStack: [],
  orphanTaintedRunId: undefined, manualTaint: false, outsideText: false, everOutside: false
});

/**
 * Tracks whether the active foreground turn has consumed untrusted tool output so `remember`
 * requires explicit operator approval before persisting facts after untrusted reads.
 */
export function createUntrustedTurnReadTracker(
  tools: readonly ToolDefinition[] = [],
  options: { readonly excludedAgentIds?: ReadonlySet<string>; /** The call reads a page that web_fetch kept: no secret in it is the person's. */ readonly isFetchedPage?: (call: ToolCall, result?: unknown) => boolean; /** The command printed only what is the open folder's own (own-text.ts). */ readonly isOwnText?: (call: ToolCall, result: unknown) => boolean; /** The open folder is trusted. Without it every line is read as in one that is not. */ readonly isTrusted?: () => boolean; /** The run is one of a team's, not the chat's own answer. Members that no tool call started share what they read until the last of them is done. */ readonly isMember?: (agentId: string) => boolean; /** Every run is a member of one team, with no answer of the chat around them. What a member read counts for the whole team until {@link UntrustedTurnReadTracker.reset}: its answer goes to the members after it, and can carry the secret or the order. */ readonly isOneTeam?: boolean; readonly retainAcrossAgents?: boolean } = {}
): UntrustedTurnReadTracker {
  const retainAcrossAgents = options.retainAcrossAgents === true;
  const toolByName = new Map<string, ToolDefinition>();
  for (const tool of tools) {
    toolByName.set(tool.name, tool);
  }
  const activeToolRootRun = new AsyncScope<string>();
  let chat = noTurnReads();
  // A swarm that goes on beside the chat keeps what its own message had read (beside-scope.ts): the end of that answer, and the next one, do not make it forget.
  const heldReads = new Map<TurnReadState, number>();
  const inBeside = (): boolean => heldFor(keeper) !== undefined;
  const now = (): TurnReadState => heldFor<TurnReadState>(keeper) ?? chat;
  const keeper: KeepsForMessage = {
    hold: () => {
      const held = now();
      heldReads.set(held, (heldReads.get(held) ?? 0) + 1);
      let isHeld = true;
      return { held, release: () => {
        if (!isHeld) return;
        isHeld = false;
        const left = (heldReads.get(held) ?? 1) - 1;
        if (left === 0) heldReads.delete(held); else heldReads.set(held, left);
      } };
    }
  };
  /** The turn of the chat is over, or a new one begins. */
  const forgetTurn = (): void => {
    const { outsideText, everOutside } = chat;
    if (heldReads.has(chat)) { chat = { ...noTurnReads(), outsideText, everOutside }; return; }
    chat.activeRunStack.length = 0;
    chat.taintedRuns.clear();
    chat.sensitiveRuns.clear();
    chat.untrustedSources.clear();
    chat.sensitiveSources.clear();
    for (const key of chat.searches.keys()) searchesHeld.delete(key);
    chat.searches.clear(); for (const key of chat.reads.keys()) readsWaiting.delete(key); chat.reads.clear();
    chat.orphanTaintedRunId = undefined;
    chat.manualTaint = false;
  };
  const isExcluded = (agentId: string): boolean => options.excludedAgentIds?.has(agentId) === true;
  const outermostRunId = (): string | undefined =>
    options.isOneTeam === true ? TEAM_RUN : activeToolRootRun.getStore() ?? now().activeRunStack[0] ?? now().orphanTaintedRunId;
  const runsAbout = (runId: string): ReadonlySet<string> => new Set([runId, activeToolRootRun.getStore(), now().activeRunStack[0], options.isOneTeam === true ? TEAM_RUN : undefined].filter((id): id is string => id !== undefined));
  /** The search that still counts for this run, if there is one. */
  const openSearch = (runId: string): string | undefined => [...now().searches.values()].find(({ runs, isLeftOut }) => !isLeftOut && runs.has(runId))?.source ?? [...now().reads].find(([key, { runs }]) => readsWaiting.get(key) !== true && runs.has(runId))?.[1].source;
  const markEvidence = (runId: string, kind: "untrusted" | "sensitive", source: string, runs = runsAbout(runId)): void => {
    for (const id of runs) {
      if (kind === "untrusted") {
        now().taintedRuns.add(id);
        if (!now().untrustedSources.has(id)) now().untrustedSources.set(id, source);
      } else {
        now().sensitiveRuns.add(id);
        if (!now().sensitiveSources.has(id)) now().sensitiveSources.set(id, source);
      }
    }
  };

  const middleware: RuntimeMiddleware = {
    name: "chat-untrusted-turn-read-tracker", editsArguments: false,
    beforeAgent({ agentId, context }) {
      if (isExcluded(agentId)) return undefined;
      const enclosingRoot = activeToolRootRun.getStore();
      if (enclosingRoot === undefined) {
        // A member that begins beside others of its team, or beside the answer, does not make them forget. A run that broke off never says
        // that it is over, so the chat's own answer always begins with nothing read.
        const joins = options.isMember?.(agentId) === true && now().activeRunStack.length > 0;
        if (!inBeside() && !joins && !retainAcrossAgents && options.isOneTeam !== true) forgetTurn();
        now().activeRunStack.push(context.runId);
      } else {
        if (!now().activeRunStack.includes(enclosingRoot)) now().activeRunStack.unshift(enclosingRoot);
        now().activeRunStack.push(context.runId);
      }
      return undefined;
    },
    beforeModel(request, context) {
      if (!isExcluded(context.agent.id) && request.messages.some(bringsOutsideText)) {
        now().outsideText = true;
        markEvidence(context.runId, "untrusted", "the result of a background task");
        const secret = request.messages.map(secretsReadIn).find((source) => source !== undefined);
        if (secret !== undefined) markEvidence(context.runId, "sensitive", secret);
      }
      // A chat that was opened again brings its earlier steps along.
      now().outsideText ||= request.messages.some(({ toolCalls }) => toolCalls?.some(({ name }) => bringsFromOutside(name)) === true);
      return undefined;
    },
    beforeTool(call, context) {
      if (isExcluded(context.agent.id)) return undefined;
      const tool = toolByName.get(call.name), annotations = tool === undefined ? undefined : ownField(tool, "annotations"), sensitiveSource = sensitiveSourceFromCall(call, options.isTrusted?.() === true, annotations !== undefined && builtInToolIdentity(annotations) === "grep" && ["includeHidden", "includeIgnored"].every((wider) => ownField((call.arguments ?? {}) as Record<string, unknown>, wider) !== true));
      if (sensitiveSource === undefined) return undefined;
      const key = keyOfSearch(context, call.id, call.arguments);
      if (key !== undefined && !now().searches.has(key) && options.isTrusted?.() === true && COMMAND_TOOLS.has(annotations === undefined ? "" : builtInToolIdentity(annotations) ?? "") && countsOnlyForItsSearch(call)) {
        now().searches.set(key, { runs: runsAbout(context.runId), source: sensitiveSource, isLeftOut: false });
        searchesHeld.set(key, false);
      } else if (key !== undefined && !now().searches.has(key) && !now().reads.has(key)) { now().reads.set(key, { runs: runsAbout(context.runId), source: sensitiveSource }); readsWaiting.set(key, false); } else markEvidence(context.runId, "sensitive", sensitiveSource);
      return undefined;
    },
    wrapToolCall(call, next, context) {
      const key = keyOfSearch(context, call.id, call.arguments), search = key === undefined ? undefined : now().searches.get(key), read = key === undefined ? undefined : now().reads.get(key); if (key !== undefined && read !== undefined) { now().reads.delete(key); readsWaiting.delete(key); markEvidence(context.runId, "sensitive", read.source, read.runs); }
      if (key !== undefined && search !== undefined) {
        // One word of the gate is for one run. A second one, and a run that the gate said nothing about, starts the line as it was written.
        if (!search.isLeftOut && searchesHeld.get(key) === true) search.isLeftOut = true;
        else { now().searches.delete(key); markEvidence(context.runId, "sensitive", search.source, search.runs); }
        searchesHeld.delete(key);
      }
      if (isExcluded(context.agent.id) || options.isFetchedPage?.(call) === true) return next();
      const rootRunId = activeToolRootRun.getStore() ?? now().activeRunStack[0] ?? context.runId;
      return activeToolRootRun.run(rootRunId, async () => {
        const result = await next();
        try {
          if (options.isFetchedPage?.(call, result.content) !== true && holdsSecret(result.content as JsonValue)) {
            markEvidence(context.runId, "sensitive", `${call.name} output (secret redacted)`);
          }
        } catch {
          // A malformed result is handled by core's normal result validation; the tracker must not affect it.
        }
        return result;
      });
    },
    afterTool(result, context) {
      if (isExcluded(context.agent.id)) return undefined;
      const tool = toolByName.get(result.name);
      const hasUntrustedMetadata =
        result.metadata !== undefined && ownField(result.metadata, "untrustedContent") !== undefined;
      if (hasUntrustedMetadata || isUntrustedTurnReadTool(tool, result.name)) {
        if (options.isFetchedPage?.(context.call, result.content) === true || (now().everOutside && result.name.trim() === "shell_output")) now().outsideText = true; /* a command of the chat before this one can still run */ else if (!READS_OWN_FILES.has(result.name.trim())) now().outsideText ||= hasUntrustedMetadata || !COMMAND_TOOLS.has(result.name.trim()) || options.isOwnText?.(context.call, result.content) !== true;
        markEvidence(context.runId, "untrusted", sourceForUntrustedCall(context.call));
        if (now().activeRunStack.length === 0 && activeToolRootRun.getStore() === undefined) {
          now().orphanTaintedRunId = context.runId;
        }
      }
      return undefined;
    },
    afterAgent({ agentId, context }) {
      if (isExcluded(agentId)) return undefined;
      const idx = now().activeRunStack.lastIndexOf(context.runId);
      if (options.isOneTeam === true) {
        // The member is done, and what it read stays with the team ({@link TEAM_RUN}).
        if (idx >= 0) now().activeRunStack.splice(idx, 1);
        for (const marks of [now().taintedRuns, now().sensitiveRuns, now().untrustedSources, now().sensitiveSources]) marks.delete(context.runId);
        return undefined;
      }
      if (idx === 0 && !inBeside() && options.isMember?.(agentId) === true && now().activeRunStack.length > 1) {
        // The first of a team is done and others still work: what it read stays with them.
        const { untrustedSources, sensitiveSources, activeRunStack } = now(), untrusted = untrustedSources.get(context.runId), sensitive = sensitiveSources.get(context.runId);
        activeRunStack.shift();
        if (untrusted !== undefined) markEvidence(activeRunStack[0]!, "untrusted", untrusted);
        if (sensitive !== undefined) markEvidence(activeRunStack[0]!, "sensitive", sensitive);
        return undefined;
      }
      if (idx === 0 && !inBeside()) {
        // The whole turn is over. Nothing is taken out of what a swarm of it holds, so this comes before anything else is forgotten.
        if (retainAcrossAgents) { now().activeRunStack.length = 0; return undefined; }
        const { orphanTaintedRunId } = chat;
        forgetTurn();
        if (orphanTaintedRunId !== context.runId) chat.orphanTaintedRunId = orphanTaintedRunId;
        return undefined;
      }
      now().taintedRuns.delete(context.runId);
      now().sensitiveRuns.delete(context.runId);
      now().untrustedSources.delete(context.runId);
      now().sensitiveSources.delete(context.runId);
      for (const [key, { runs }] of now().searches) if (runs.size === 1 && runs.has(context.runId)) { now().searches.delete(key); searchesHeld.delete(key); } for (const [key, { runs }] of now().reads) if (runs.size === 1 && runs.has(context.runId)) { now().reads.delete(key); readsWaiting.delete(key); }
      if (now().orphanTaintedRunId === context.runId) now().orphanTaintedRunId = undefined;
      if (idx > 0) now().activeRunStack.splice(idx, 1);
      if (now().activeRunStack.length === 0 && activeToolRootRun.getStore() === undefined && !inBeside()) {
        now().manualTaint = false;
      }
      return undefined;
    }
  };

  return {
    hasUntrustedTurnRead: () => {
      if (now().manualTaint) return true;
      if (retainAcrossAgents) return now().taintedRuns.size > 0;
      const root = outermostRunId();
      return root !== undefined && now().taintedRuns.has(root);
    },
    hasOutsideText: () => now().outsideText, chatIsOpened: () => { now().outsideText ||= now().everOutside; }, chatIsNew: () => { if (!now().outsideText) return; now().everOutside = true; now().outsideText = false; for (const runId of [...now().activeRunStack]) markEvidence(runId, "untrusted", "an earlier step of its chat"); },
    hasSensitiveTurnRead: () => {
      if (retainAcrossAgents) return now().sensitiveRuns.size > 0 || now().searches.size > 0 || now().reads.size > 0;
      const root = outermostRunId();
      return root !== undefined && (now().sensitiveRuns.has(root) || openSearch(root) !== undefined);
    },
    turnReadEvidence: () => {
      const root = outermostRunId();
      if (root === undefined) {
        if (!retainAcrossAgents) return {};
        return {
          ...([...now().untrustedSources.values()][0] === undefined ? {} : { untrustedSource: [...now().untrustedSources.values()][0]! }),
          ...([...now().sensitiveSources.values()][0] === undefined ? {} : { sensitiveSource: [...now().sensitiveSources.values()][0]! })
        };
      }
      return {
        ...((source) => source === undefined ? {} : { untrustedSource: source })(now().untrustedSources.get(root) ?? (retainAcrossAgents ? [...now().untrustedSources.values()][0] : undefined)),
        ...((source) => source === undefined ? {} : { sensitiveSource: source })(now().sensitiveSources.get(root) ?? openSearch(root) ?? (retainAcrossAgents ? [...now().sensitiveSources.values()][0] : undefined))
      };
    },
    middleware,
    markUntrustedRead: (source = "untrusted tool output") => {
      now().manualTaint = true;
      const root = outermostRunId();
      if (root !== undefined && !now().untrustedSources.has(root)) now().untrustedSources.set(root, source);
      now().outsideText = true;
    },
    reset: forgetTurn,
    keeper,
  };
}

import { ShellResolutionError } from "@omega/core";

/**
 * Why a shell line cannot run on this host: bash is not installed, or `OMEGA_SHELL` names no usable shell. The chat
 * and web gates refuse the call with it, so the model reads what is wrong and the turn goes on. `posture` says that no
 * person declined. Any other error is thrown again.
 */
export function refuseWithoutShell(error: unknown): ToolApprovalDecision {
  if (error instanceof RuleNotRead) return { ...refusalOfNotRead(error.message), reviewerId: CHAT_CONFIRM_REVIEWER }; if (!(error instanceof ShellResolutionError)) throw error;
  return { approved: false, reason: error.message, reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "sandbox-policy" } };
}

/**
 * Why a command line the risk classifier rated auto-approvable must still reach the operator
 * ({@link readCommandEscalation}). A line nested deeper than a check can follow is one nobody read, so it is asked about
 * and the turn goes on.
 */
export function terminalCommandEscalation(
  command: string,
  options: TerminalCommandEscalationOptions = {}
): TerminalCommandEscalation | undefined {
  try {
    return firstOfBothNames(command, (line) => readCommandEscalation(line, options));
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return "opaque_or_egress_shape";
  }
}

/** A tool that is not Omega's own carries a line the sandbox could not check to its end: once or deny, never remembered. */
async function askAboutUnfinishedLine(request: ToolApprovalRequest, io: ChatCommandIo, isTty: boolean, refusal: string): Promise<ToolApprovalDecision> {
  const { approved, cause } = await requestChatConfirmationOutcome(io, isTty, {
    command: `${String(request.toolName)}: ${commandLineFromArgs(request.arguments, true)}`,
    ...(hasHiddenApprovalText([request.toolName, request.arguments]) ? { hasHiddenControlCharacters: true } : {}),
    risk: "high",
    factor: UNFINISHED_LINE_FACTOR,
    tool: String(request.toolName),
    grants: []
  });
  if (approved) return { approved: true, reason: `Confirmed by operator (risk high, ${UNFINISHED_LINE_FACTOR}).`, reviewerId: CHAT_CONFIRM_REVIEWER };
  return {
    approved: false,
    reason: cause === "no_interactive_channel" ? notOmegasCommandRefusal(request, refusal)
      : approvalDeclineReason(`this high-risk command (${UNFINISHED_LINE_FACTOR})`, cause, `Declined: high-risk command not confirmed (${UNFINISHED_LINE_FACTOR}).`),
    reviewerId: CHAT_CONFIRM_REVIEWER,
    ...approvalDeclineMetadata(cause)
  };
}

/**
 * Add the trifecta egress reason to an approval request before the gate reads it. Core resolves a call's
 * reason from the tool's own approval policy first, so a shell call (which always asks) never reaches
 * `approvalRequired`, and the gate would otherwise keep auto-approval and remembered grants for it.
 */
export function withTrifectaEgressReason<Rest extends unknown[], Result>(
  approve: (request: ToolApprovalRequest, ...rest: Rest) => Result,
  requirement: (tool: Pick<ToolDefinition, "annotations"> | undefined, call: ToolCall) => string | undefined
): (request: ToolApprovalRequest, ...rest: Rest) => Result {
  return (request, ...rest) => {
    if (request.reason.includes(TRIFECTA_EGRESS_REASON_PREFIX)) return approve(request, ...rest);
    const annotations = ownField(request, "annotations");
    const trifecta = requirement(annotations === undefined ? undefined : { annotations }, { id: request.callId, name: request.toolName, arguments: request.arguments });
    return approve(trifecta === undefined ? request : { ...request, reason: `${request.reason} ${trifecta}` }, ...rest);
  };
}
/** What {@link trifectaEgressGate} reads of a session's {@link createUntrustedTurnReadTracker}. */
type TurnReads = Pick<UntrustedTurnReadTracker, "hasUntrustedTurnRead" | "hasSensitiveTurnRead" | "turnReadEvidence">;
/**
 * A session's rule for a call that could send data out after the turn read untrusted content and sensitive data. With
 * someone to answer, the call asks. Where nobody can (`unattended`), asking would refuse it, so the gate decides as it does
 * without this rule, and stderr gets one line, the first time such a call goes on. A tool that managed settings or the
 * permission profile list under `ask` or `deny` still reaches the gate, which refuses it.
 */
export function trifectaEgressGate(permissionMode: () => string, reads: TurnReads, unattended?: Pick<ChatCommandIo, "env" | "stderr" | "getPermissionProfile">): {
  /** Asked last, after every other rule: a call that reaches it asks nothing else. */
  readonly approvalRequired: (tool: Pick<ToolDefinition, "annotations"> | undefined, call: ToolCall) => string | undefined;
  readonly approveTool: <Rest extends unknown[]>(
    approve: (request: ToolApprovalRequest, ...rest: Rest) => Promise<ToolApprovalDecision> | ToolApprovalDecision
  ) => (request: ToolApprovalRequest, ...rest: Rest) => Promise<ToolApprovalDecision>;
} {
  const requirement = trifectaEgressApprovalRequirement(permissionMode, reads.hasUntrustedTurnRead, reads.hasSensitiveTurnRead, reads.turnReadEvidence);
  if (unattended === undefined) return { approvalRequired: requirement, approveTool: (approve) => withTrifectaEgressReason(async (...call: Parameters<typeof approve>) => approve(...call), requirement) };
  let said = false;
  const policyNames = (call: ToolCall): boolean =>
    isHeldOrUnread({ toolName: call.name, arguments: call.arguments, root: sandboxScopeFromIo(unattended) }, { company: loadManagedSettings(unattended.env ?? process.env).settings.tools, profile: unattended.getPermissionProfile?.() });
  const goesOn = (call: ToolCall): void => {
    if (said) return;
    said = true;
    const { untrustedSource, sensitiveSource } = reads.turnReadEvidence();
    (unattended.stderr ?? process.stderr).write(`${maskForDisplay(printableName(`${call.name} runs after this turn read untrusted content (${untrustedSource ?? "from a tool"}) and sensitive data (${sensitiveSource ?? "from a tool"}): nobody can answer a question here, so none was asked. To have a tool refused in such runs, list it under tools.ask in managed settings or in a permission profile.`))}\n`);
  };
  return {
    approvalRequired: (tool, call) => {
      const reason = requirement(tool, call);
      if (reason === undefined || policyNames(call)) return reason;
      goesOn(call);
      return undefined;
    },
    approveTool: (approve) => async (request, ...rest) => {
      const decision = await approve(request, ...rest);
      const annotations = ownField(request, "annotations");
      const call = { id: request.callId, name: request.toolName, arguments: request.arguments };
      if (decision.approved && requirement(annotations === undefined ? undefined : { annotations }, call) !== undefined) goesOn(call);
      return decision;
    }
  };
}
import { firstOfBothNames } from "./program-names.js"; // last, so the lines above keep their numbers

/**
 * The card of a tool call in a folder that is not trusted: once or deny, as for a command line, because no answer given
 * there is remembered. `ruleKey` stays, so the card still says what kind of call it is. The card names `/trust` when a
 * trusted folder would offer more; a lane remembers nothing in any folder, so its card does not. Nor does a card in a
 * trusted folder after the person refused a team's changes: `/trust` changes nothing there.
 */
function withoutRememberedAnswers(
  offered: Pick<ChatConfirmRequest, "ruleKey" | "grants">,
  remembersWhenTrusted: boolean
): Pick<ChatConfirmRequest, "ruleKey" | "grants" | "askedForLackOfTrust"> {
  const offersMore = remembersWhenTrusted && ownField(offered, "grants")?.length !== 0;
  return { ...offered, grants: [], ...(offersMore ? { askedForLackOfTrust: true } : {}) };
}

/**
 * Whether nothing stands at `target`, with one question to the disk: a long line has thousands of words that name no file.
 * Asked only in a folder no link leads to, where `realpathSync` would say the same; it reads the text of a link in its own way.
 * An error of the disk says nothing. `plain`: the folders asked about so far, for the words of one line.
 */
function isMissing(target: string, plain: Map<string, boolean> | undefined): boolean {
  if (plain === undefined) return false;
  const whole = path.resolve(target), folder = path.dirname(whole);
  try {
    if (!plain.has(folder)) {
      plain.set(folder, false);
      plain.set(folder, realpathSync(folder) === folder);
    }
    return plain.get(folder) === true && lstatSync(whole, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/** Below this many characters a command is too long on no system. */
const SHORTEST_COMMAND_LIMIT = 30_000;

/**
 * The answer to a call of Omega's own command tools that this system cannot start, because its text is too long: given
 * before the line is checked and before anyone is asked, since nothing would run whatever they said. `posture` says that
 * nobody refused it, so the model may do the work in another way. Only for commands that start on this computer: another
 * one has limits of its own.
 */
function refuseTooLongCommand(request: ToolApprovalRequest, builtIn: string, sandbox: LocalSandbox): ToolApprovalDecision | undefined {
  if ((builtIn !== "shell" && builtIn !== "terminal_exec") || shellResolutionTarget(sandbox) !== "local" || commandLineFromArgs(request.arguments).length < SHORTEST_COMMAND_LIMIT) return undefined;
  const spawn = sandboxSpawnForRequest(request, sandbox);
  const reason = spawn === undefined ? undefined : commandTooLongToStart([spawn.command, ...(spawn.args ?? [])]);
  return reason === undefined ? undefined : { approved: false, reason, reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "system-limit" } };
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { whyWithoutTrust, SAVED_ANSWER_NEEDS_TRUST, withWordsOfPerson } from "./approval-decline-copy.js"; import { aboutRefusedFiles, heldAfterARefusedWrite, isAboutRefusedFiles, namesRefusedFile, type TrustOrRefusal } from "./declined-write-gate.js";
import { gitBelow } from "@omega/core"; import { type AllowedByPerson, goesOutInWords, withoutAnswers, wordToAskAbout } from "./goes-out.js"; import { asLocked, bringsPrograms } from "./brought-programs.js"; import { answerToCommand, asksForLine, onlyRunsTheProject, SAME_COMMAND } from "./command-yes.js"; import { dryClean, lookFor } from "./git-work-card.js"; import { type Extractions, extractionsOfCall, ratedWithout } from "./written-over.js"; import { HELD } from "./held-kinds.js"; import { allSaid, answerForGitWork, canLoseWork, factorOfGitWork, ratingBesideGit, readGitWork, saysMore } from "./git-work-card.js";
import { answerToEdit, answerToMoves, isOwnFileMove, type EditAnswer, type EditAnswers, type MoveCall } from "./edit-yes.js"; import { saidWithOthers, severalNewFiles, type SeveralNewFiles } from "./several-new-files.js"; import { outsideFolderRefusal, realFolder } from "./outside-folder-refusal.js"; import { outsideChange, type OutsideChange } from "./outside-file-yes.js";
import { browserAsksLikeFetch, answerToWeb, type WebAnswer } from "./web-yes.js"; import { isShellBracket, LONGEST_RATED_LINE, lineOfShell } from "./line-of-shell.js";
import { bringsOutsideText } from "./settled-lane-results.js"; import { refuseTooManyWords } from "./too-many-words.js";
import { changeNextRun } from "./changed-run.js";
import { comesFirst, openForNextRun } from "./opened-files.js";
import { keptFamilies, UNTIL_CLOSED } from "./kept-families.js";
import { withoutEnvInSearches, withoutEnvOfPrograms, withoutSearchPatterns } from "./search-patterns.js";
import { withReplacedParts } from "./plain-command-line.js"; import { startsReplacingPush } from "./replacing-push.js";
import { isSecretForGit, openFolder, type LineChange } from "./looking-commands.js";
import { changesOfSearches, kindsOfLine, looksAndSendsNothing, outsideBehindCd, whyAlwaysAsked, whyAsked } from "./yes-kinds.js";
import type { CardYes } from "./types.js"; import { cardOfOwnTool, type CardSources, withoutTyped } from "./own-tool-cards.js"; import { chatOutputColumns } from "./terminal-io.js"; import { inPieces, rowsInWords } from "./card-in-line-chat.js";
import { isOpenFolder, isTextOfProgram, namesTheTop } from "./place-on-card.js";
import { plainCall } from "./plain-tool-card.js";
import { connectorYes, type ConnectorYes } from "./connector-yes.js";

/** An address that looks as if it held a key of the person's: its card offers no wider yes. */
const carriesMore = (builtIn: string, request: ToolApprovalRequest): boolean =>
  isWebFetchToolName(builtIn) && assessWebFetchEgress(builtIn, ownField(request, "arguments")).highEntropy;

/** Whether a question of this chat reaches someone who can answer it. */
export function reachesAPerson(io: ChatCommandIo, isTty: boolean): boolean {
  return io.confirm === undefined ? hasInteractiveApprovalInput(io, isTty) : io.oneShot !== true && io.nobodyAnswers !== true;
}

/** A person sits at this chat and can be shown a card: not a script, one prompt given at the start, or a program that answers. */
function personAnswers(io: ChatCommandIo, isTty: boolean): boolean {
  if (!isTty || io.oneShot === true || io.nobodyAnswers === true) return false;
  return io.confirm !== undefined || hasInteractiveApprovalInput(io, isTty);
}

/** The process of a covered command with Omega's changes in it. */
export function changedSpawn(spawn: SandboxRunCommand, line: string, changes: readonly LineChange[], evaluatedByShell: boolean): { readonly command: string; readonly args: readonly string[] } {
  const changed = withReplacedParts(line, changes);
  if (evaluatedByShell) return { command: spawn.command, args: (spawn.args ?? []).map((arg) => (arg === line ? changed : arg)) };
  const plan = planTerminalExecCommand(changed, [], "linux");
  return plan.kind === "argv" && plan.argv[0] !== undefined ? { command: plan.argv[0], args: plan.argv.slice(1) } : { command: spawn.command, args: spawn.args ?? [] };
}

/** A place outside the open folder that the line reaches only after its `cd`. Scripts keep the reading they have. */
function placeBehindCd(line: string, cwd: string | undefined, root: string | undefined): string | undefined {
  const folder = root === undefined || !line.includes("cd") ? undefined : openFolder(root);
  return folder === undefined ? undefined : outsideBehindCd(folder, line, cwd);
}

/** What the git commands of a line say that work in another repository than the one of the open folder. */
function besideTheFolder(request: ToolApprovalRequest, sandbox: LocalSandbox, root: string | undefined, line: string): { readonly says: readonly string[]; readonly line: string } | undefined {
  const spawn = root === undefined || !/\bgit\b/.test(line) ? undefined : sandboxSpawnForRequest(request, sandbox);
  return spawn === undefined || root === undefined ? undefined : { says: gitBelow([spawn.command, ...(spawn.args ?? [])], root, path.resolve(root, spawn.cwd ?? "."), isSecretForGit), line };
}

/** True only when the main chat agent (`omega-chat`) itself asks, never a lane or `/delegate` helper. */
const isChatItself = (context: OrchestrationApprovalContext | undefined, io: ChatCommandIo): boolean =>
  !insideBackgroundLane() && !asksAsLane() && currentLaneApprovalScope() === undefined && io.sessionToolApprovals !== undefined && context?.agent?.id === CHAT_AGENT_ID;

/** What the card of an edit, a new file or a rename offers for the rest of the chat. */
function editGrants(offer: EditAnswer | undefined): Pick<ChatConfirmRequest, "grants" | "onApprovalScope" | "yes"> {
  if (offer === undefined) return { grants: [] };
  return offer.keep === undefined ? { grants: [], yes: offer.card } : { grants: ["session"], yes: offer.card, onApprovalScope: laneLocalApprovalGrant(offer.keep) };
}

const AFTER_READING = "after what was read in this message, this could send something of yours away";
/** The card without its answer for more than this one time. */
function withoutAnswer({ once: _once, again: _again, brief: _brief, note: _note, because: _because, forMessage: _forMessage, ...card }: CardYes): CardYes {
  return card;
}

/** The same for a search or a page. */
function webGrants({ card, keep, no }: WebAnswer, holdsSecret: boolean, onKept: () => void): Pick<ChatConfirmRequest, "grants" | "onApprovalScope" | "yes"> {
  if (holdsSecret) return { grants: [], yes: { ...withoutAnswer(card), always: "the address carries something that looks like a key or a password", no: no("address") } };
  return keep === undefined ? { grants: [], yes: card } : { grants: ["session"], yes: card, onApprovalScope: laneLocalApprovalGrant(() => { keep(); if (card.forMessage !== true) onKept(); }) };
}

const editsWhere = (root: string, answers: SessionToolApprovals, trustedFolder: boolean, isLoose: boolean, undoKeeps?: (path: string, isChange?: boolean) => boolean): EditAnswers =>
  ({ root, answers, standing: { trustedFolder, fenced: true }, freeCommands: trustedFolder && isLoose, ...(undoKeeps === undefined ? {} : { undoKeeps: (one: string) => undoKeeps(one, true) }) });

/** A new file can have been answered on the card of another one of its answer, or bring the ones behind it onto its own card. Without `where` it is asked about alone. */
async function askAboutNewFiles(request: ToolApprovalRequest, where: Parameters<typeof severalNewFiles>[0] | undefined, io: ChatCommandIo, ask: (several: SeveralNewFiles | undefined) => Promise<ToolApprovalDecision>): Promise<ToolApprovalDecision> {
  if (where === undefined) return ask(undefined);
  const callId = String(request.callId), said = saidWithOthers(where, callId, request.arguments);
  if (said === "yes") return { approved: true, reason: "Confirmed by operator on the card of the new files it came with.", reviewerId: CHAT_CONFIRM_REVIEWER };
  if (said === "no") return fileWriteDeclined(stringField(request.arguments, "path") ?? "", "denied");
  // The card has all names on it. A window that is too low for them gets one question for each file.
  return ask(severalNewFiles(where, callId, request.arguments, String(request.toolName), io.confirm === undefined ? undefined : process.stdout.rows));
}

/** The same for an edit: it can have been answered on the card of another one of its answer, or bring the ones behind it onto its own card. */
async function askAboutChangedFiles(request: ToolApprovalRequest, where: Parameters<typeof severalChangedFiles>[0] | undefined, ask: (several: SeveralNewFiles | undefined) => Promise<ToolApprovalDecision>): Promise<ToolApprovalDecision> {
  if (where === undefined) return ask(undefined);
  const callId = String(request.callId), said = saidOfChangeWithOthers(where, callId, request.arguments), file = stringField(request.arguments, "path") ?? "";
  if (said === "yes") return { approved: true, reason: "Confirmed by operator on the card of the edits it came with.", reviewerId: CHAT_CONFIRM_REVIEWER };
  if (said === "no") return { approved: false, reason: approvalDeclineReason(`the edit to ${file}`, "denied", `Declined: the operator did not confirm the edit to ${file}.`), reviewerId: CHAT_CONFIRM_REVIEWER, ...approvalDeclineMetadata("denied") };
  return ask(severalChangedFiles(where, callId, request.arguments, String(request.toolName), process.stdout.rows));
}

/** What the chat's answers say about a call of Omega's own edit tools. A fence around commands does not matter for them. */
function answerToEditRequest(request: ToolApprovalRequest, root: string | undefined, answers: SessionToolApprovals, trustedFolder: boolean, isLoose: boolean, undoKeeps?: (path: string, isChange?: boolean) => boolean): EditAnswer | undefined {
  if (root === undefined) return undefined;
  const from = stringField(request.arguments, "from"), to = stringField(request.arguments, "to"), file = stringField(request.arguments, "path");
  if (from !== undefined && to !== undefined && ownField(request.arguments, "overwrite") === true) return undefined;
  const where = editsWhere(root, answers, trustedFolder, isLoose, undoKeeps), move = moveOf(request.callId, request.arguments);
  if (move !== undefined) return answerToMoves(where, move, answers.facts.replyOf(request.callId).flatMap((call) => call.name === request.toolName ? moveOf(call.id, call.arguments) ?? [] : []));
  return file === undefined ? undefined : answerToEdit(where, { write: file });
}

/** A rename or copy that replaces nothing. */
function moveOf(callId: string, args: ToolApprovalRequest["arguments"]): MoveCall | undefined {
  const from = stringField(args, "from"), to = stringField(args, "to");
  return from === undefined || to === undefined || ownField(args, "overwrite") === true ? undefined : { callId, change: { from, to, copy: ownField(args, "copy") === true } };
}

/** The card offers an answer, so it does not say that this is asked about each time. */
function withoutReason({ always: _always, ...card }: CardYes): CardYes {
  return card;
}
/**
 * What of a line lies on another computer although no argument names a file there: a program, a folder of programs in `PATH=`,
 * and `file://server/...`. Windows only, and from the text alone: a look would already sign in there.
 */
function onAnotherComputer(programs: readonly string[], words: readonly string[], root: string | undefined, cwd: string | undefined): string | undefined {
  if (process.platform !== "win32") return undefined;
  const isOutside = (place: string): boolean => root === undefined || !isInsideDirectory(root, path.resolve(place));
  // `(//server/x)`, `{//server/x,-v}` and `$'//server/x'` start the same program.
  const bare = (word: string): string => (/^\(/.test(word) ? word.replace(/\)+$/, "") : word).replace(/^(?:[({]+|\$(?=[\\/]))/, "");
  for (const program of new Set(programs.map((word) => bare(word.trim())))) {
    // `//$HOST/x`: the shell makes the rest of it, so nobody can say that it stays here.
    if (/^[\\/]{2}[^\\/]/.test(program) && (namesShare(program) || /[$`{}*?[\]]/.test(program)) && isOutside(program)) return program;
    // A link in the project can lead there too.
    const place = cwd === undefined ? undefined : programElsewhere(program, cwd);
    if (place !== undefined && isOutside(place)) return `${program} -> ${place}`;
  }
  for (const word of words) {
    const file = /^(?:--?[\w-]+=)?(file:\/\/+(?!localhost[\\/])[^\\/:]+[\\/].*)$/i.exec(word)?.[1];
    if (file !== undefined && !/^file:\/{3}[^\\/]/i.test(file)) return file;
    const listed = regExpExec(/^\w*PATH=(.*)$/is, word)?.[1]?.replace(/(?<=^|[:;])[a-z][\w+.-]*:\/\//gi, ""); // no web address
    const folders = listed?.split(/(?<=[\\/}\w$]):(?=[\\/]{2}[^\\/])|;/) ?? [];
    const share = [bare(word), ...folders].find((place) => namesShare(place) && isOutside(place));
    if (share !== undefined) return share;
  }
  return undefined;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isReadByShell, placesTheShellMakes, TOO_MANY_PLACES } from "./outside-as-the-shell-reads.js";

/** A path as Windows programs open it: without the dots and spaces at the end of a name. Elsewhere they belong to the name. */
const withoutTheEnds = (file: string): string => process.platform === "win32" ? file.split(path.sep).map((name) => name.replace(/(?<=[^. ])[. ]+$/, "")).join(path.sep) : file;

/**
 * Where the system and its package managers keep programs. One in there by its whole path is no news to the person who installed
 * it. On Windows `/usr/bin/env` is one of Git Bash, and reads as `C:/usr/bin/env`.
 */
const PROGRAM_FOLDER = /^(?:\/(?:usr|bin|sbin|lib|lib64|opt|snap|nix\/store|Applications|Library|System|data\/data\/com\.termux\/files\/usr)\/|\/(?:home\/linuxbrew|run\/(?:current-system|wrappers)|etc\/profiles|var\/lib)\/(?:.+\/)?s?bin\/[^/]+$|[a-z]:\/(?:Windows|Program Files(?: \(x86\))?|ProgramData|usr|bin|mingw64)\/)|\/_bazel_[^/]+\/.+\/bin\/|\/node_modules\/\.bin\/[^/]+$/i;
/** The same below the home folder: `~/.cargo/bin/cargo`, `~/flutter/bin/flutter`, `~/Android/Sdk/platform-tools/adb`. */
const OWN_PROGRAM = /^(?!\.\.(?:\/|$))(?:(?:.+\/)?(?:s?bin|shims|platform-tools)\/[^/]+|\.dotnet\/.+|AppData\/(?:Local\/(?:Programs\/.+|Microsoft\/WindowsApps\/[^/]+)|Roaming\/npm\/[^/]+))$/i;
function isInstalled(full: string): boolean {
  const slashed = full.replaceAll("\\", "/"), below = path.relative(os.homedir(), full).replaceAll("\\", "/");
  return PROGRAM_FOLDER.test(slashed) || OWN_PROGRAM.test(below) || (process.env["PATH"] ?? "").split(path.delimiter).some((folder) => folder !== "" && path.resolve(folder) === path.dirname(full));
}

/** Folders of the system and of package managers. `gcc -I/usr/include` reads them, and that is no news. */
const SYSTEM_FOLDER = /^(?:\/(?:usr|opt|bin|sbin|lib|lib64|snap|nix|Applications|Library|System)\/|[a-z]:[\\/](?:Windows|Program Files(?: \(x86\))?|ProgramData)[\\/])/i;
/** The options that take a file or a folder, also one inside, and whose value may stand right behind them. */
const TAKES_PATH = /[CfILoT]/;
/** Paths that stand in one word with their option, as in `make -C../other`, `awk -f../other/x.awk` and `tar -xzflink/a.tgz`. */
const attachedPaths = (words: readonly string[]): string[] => words.flatMap((word) => {
  const letters = /^-([A-Za-z]+)/.exec(word)?.[1] ?? "";
  return [...letters].flatMap((letter, index) => {
    const value = word.slice(index + 2);
    if (value === "" || SYSTEM_FOLDER.test(value)) return [];
    // Any option may name a place that leads up. `cut -d/usr` splits at a sign.
    return regExpTest(/^(?:\.\.(?:[\\/]|$))/, value) || regExpTest(HOME_TOKEN_PREFIX, value) || (regExpTest(TAKES_PATH, letter) && value.trim() !== "/") ? [value] : [];
  });
});

/** What Windows adds to the name of a program when it looks for one. */
const ENDINGS = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat", ".com"] : [""];
/** Without the signs of a group of commands: `(cd src && ../run.sh)`. */
const withoutGroup = (word: string): string => word.trim().replace(/^[({]+|[)}]+$/g, "");
/**
 * An installed program. One that is named from here (`../other/bin/run`) belongs to another project, unless a link such as
 * `.venv/bin/python` stands for an installed one, or a package manager put it there.
 */
function isKnownProgram(word: string, cwd = "."): boolean {
  const file = path.resolve(tryRealpath(cwd) ?? cwd, expandKnownHomeToken(word) ?? word), real = tryRealpath(file);
  if (path.isAbsolute(expandKnownHomeToken(word) ?? word)) return isInstalled(file) || (real !== undefined && isInstalled(real));
  return /[\\/]node_modules[\\/]\.bin[\\/]/.test(file) || (real !== undefined && real !== file && isInstalled(real));
}
/** `../run.sh`, `bin/run`, `$PWD/../run.sh`: not from the top of the disk or from the home folder. */
const NAMED_FROM_HERE = /^(?:[^~$\\/]|\$\{?PWD|~\+)/;
/** Behind a `cd` a name such as `../run.sh` counts from another folder: {@link placesTheShellMakes} reads it from there. */
const isMoved = (programs: readonly string[]): boolean => programs.some((word) => /^(?:cd|pushd)$/.test(withoutGroup(word)));

/** The first word of a command that is a program outside the open folder, such as `../run.sh`. */
function programOutside(programs: readonly string[], resolvedRoot: string | undefined, canonicalRoot: string | undefined, cwd: string | undefined): string | undefined {
  if (isMoved(programs)) return undefined;
  for (const program of new Set(programs.map(withoutGroup))) {
    if (!/[\\/]/.test(program) || /[$`{}*?[\]]/.test(program)) continue;
    const outside = checkTokenOutsideWorkspace(program, resolvedRoot, canonicalRoot, cwd);
    if (outside !== undefined && !isKnownProgram(program, cwd)) return outside;
  }
  return undefined;
}

/** The first of `places` that is not in `root`. A name such as `...` is one in it. */
const outsideOf = (root: string, ...places: readonly (string | undefined)[]): string | undefined => places.find((place) => place !== undefined && /^\.\.(?:[\\/]|$)|^(?:[a-z]:|[\\/])/i.test(path.relative(root, place)));
/** The last folder on the way from `root` to `file` that is there: something new lies behind it. */
function folderOfNew(root: string, file: string): string | undefined {
  const folder = path.dirname(file);
  if (outsideOf(root, folder) !== undefined) return undefined;
  let last = tryRealpath(root), at = root;
  for (const name of path.relative(root, folder).split(path.sep)) {
    at = path.join(at, name);
    const real = last === undefined ? undefined : tryRealpath(at);
    if (real === undefined) break;
    last = real;
  }
  return last;
}
/** Where `token` ends when each `..` goes up from the folder behind a link, as a shell and most programs do it. */
function throughLinks(from: string, token: string): string | undefined {
  const parts = token.split(/[\\/]+/).filter((name) => name !== "" && name !== ".");
  let at = path.isAbsolute(token) ? path.parse(token).root : tryRealpath(from) ?? from;
  for (const [index, part] of parts.entries()) {
    const next = path.join(at, part), real = part === ".." ? next : tryRealpath(next);
    // The last name can be one that is not there yet.
    if (real === undefined && index < parts.length - 1) return undefined;
    at = real ?? next;
  }
  return at;
}

/** A place as the disk spells it. The open folder may be given by a link, or on Windows by its short name: `C:\Work\MYPROJ~1`. */
function asTheDiskSpellsIt(place: string): string | undefined {
  try {
    if (lookupSpelling(place) !== place) return undefined; // never on another computer
    return placeElsewhere(place) ?? realpathSync.native(place);
  } catch {
    return undefined;
  }
}

/** A place outside the open folder that no word of the line shows: see {@link placesTheShellMakes}. */
export async function outsideAsTheShellReads(spawn: Pick<SandboxRunCommand, "command" | "args" | "cwd"> | undefined, workspaceRoot: string | undefined): Promise<string | undefined> {
  const [option, line, ...more] = spawn?.args ?? [];
  if (spawn === undefined || workspaceRoot === undefined || line === undefined || more.length > 0 || !/^-l?c$/.test(option!) || !isReadByShell(line)) return undefined;
  const root = path.resolve(workspaceRoot), canonicalRoot = tryRealpath(root) ?? root, programs: string[] = [], words: string[] = [];
  const spellings = new Set([canonicalRoot, asTheDiskSpellsIt(root) ?? canonicalRoot]), isInFolder = (place: string): boolean => [...spellings].some((folder) => outsideOf(folder, place) === undefined);
  extractShellPathCandidates(stripQuotedDataHeredocBodies(line), programs, words);
  const cwd = path.resolve(root, spawn.cwd ?? "."), hasMoved = isMoved(programs);
  // A word that leads outside as it stands was asked about, unless nobody looked at it: a pattern of `grep`, a program behind a `cd`.
  const looks = new Map<string, boolean>();
  const isInside = (word: string): boolean => looks.get(word) ?? (looks.set(word, checkTokenOutsideWorkspace(word, root, canonicalRoot, cwd) === undefined), looks.get(word)!);
  const isNoNews = (word: string, isProgram: boolean): boolean => isInside(word)
    || (isProgram && (isKnownProgram(word, cwd) || (hasMoved && ENDINGS.every((ending) => tryRealpath(path.resolve(cwd, word + ending)) === undefined))));
  const started = new Set(programs), written = [...new Set(words)].flatMap((word) => {
    const plain = withoutGroup(word), isProgram = started.has(word), value = /^-[A-Za-z]+((?:[a-z]:)?[\\/].+)$/i.exec(word)?.[1];
    // `--out=/x` and `host:/srv` hold a text that is taken for a place as well.
    // `PATH=$PATH:$HOME/.local/bin`: a program that is installed there is no news, so its folder is none.
    const forPrograms = foldersAdded([word]).filter((folder) => isKnownProgram(`${folder}/x`, cwd)).map((folder) => expandKnownHomeToken(folder) ?? folder);
    return [...forPrograms, ...[word, plain, ...word.split(/[=:]/)].filter((part) => isNoNews(part, isProgram)), ...(value !== undefined && SYSTEM_FOLDER.test(value) ? [value] : [])];
  });
  // A pattern can stand for thousands of files: their folder is looked up once, and a file only when it is a link.
  const folders = new Map<string, string | undefined>();
  const realOf = (place: string): string => {
    const folder = path.dirname(place);
    if (!folders.has(folder)) folders.set(folder, tryRealpath(folder));
    const real = folders.get(folder), plain = withoutTheEnds(place);
    if (real === undefined || isLink(place)) return tryRealpath(place) ?? tryRealpath(plain) ?? endOfLink(place) ?? firstDefined([root, ...spellings], (folder) => folderOfNew(folder, place)) ?? place;
    return (plain === place ? undefined : tryRealpath(plain)) ?? path.join(real, path.basename(place));
  };
  // `sqlite3 a.db "select * from t where p like '/x/%'"`, `awk '$1=="/x"' a.txt`: a piece of a longer text that is no file.
  const isText = (word: string): boolean => /[\s"']/.test(word), texts = words.filter(isText);
  const made = new Set(words.filter((word) => !isText(word) && /[$~{]/.test(word)).map((word) => path.basename(word)));
  const isOnlyText = (place: string): boolean => texts.length > 0 && !made.has(path.basename(place)) && tryRealpath(place) === undefined && texts.some((text) => text.includes(place.replace(/^[a-z]:/i, "").replaceAll("\\", "/")));
  // Below `C:\\w` the line check reads a place as one of the drive `W:` as well, because Git Bash writes that drive as `/w`.
  const looked = new Set(written.map((word) => path.resolve(cwd, word)));
  const isOtherDrive = (place: string): boolean => {
    if (process.platform !== "win32" || !/^[a-z]:/i.test(place) || tryRealpath(place) !== undefined) return false;
    const here = path.join(path.parse(root).root, place[0]!.toLowerCase(), place.slice(2));
    return [...looked].some((one) => one.toLowerCase() === here.toLowerCase()) || outsideOf(root, here) === undefined || isInFolder(here);
  };
  // The programs of the line, as the shell reads them: `"$HOME/.local/bin/uv" run`, `cd src && ../.venv/bin/python a.py`.
  const places = await placesTheShellMakes({ argv: [spawn.command, option!, line], words, written, root, cwd, env: process.env });
  const names = [...new Set(programs.map(withoutGroup))], known = new Set([...places].filter((place) => names.some((word) => endsAs(place, word) && isKnownProgram(NAMED_FROM_HERE.test(word) ? path.relative(cwd, place) : place, cwd))));
  for (const place of places) {
    if (place === TOO_MANY_PLACES) return place; if (isSafeVirtualDevice(place) || known.has(place) || isOnlyText(place) || isOtherDrive(place)) continue;
    const real = realOf(place);
    // Something new lies where the last folder on its way does, and the line may name the open folder by its other name.
    if (!isInFolder(real) && !isInFolder(asTheDiskSpellsIt(real) ?? real)) return real === place ? place : `${place} -> ${real}`;
  }
  return undefined;
}

/** Whether the program that `word` names can lie at `place`: `$HOME/.local/bin/uv` ends with `.local/bin/uv`. */
function endsAs(place: string, word: string): boolean {
  const names = word.split(/[\\/]+/), tail = names.slice(names.reduce((last, name, index) => (/^\.{0,2}$|[$~{}*?[\]]/.test(name) ? index + 1 : last), 0));
  return names.length > 1 && tail.length > 0 && place.replaceAll("\\", "/").endsWith(`/${tail.join("/")}`);
}

/** Whether `place` is a link, or one that nobody can look at. */
function isLink(place: string): boolean {
  try {
    return lookupSpelling(place) !== place || placeElsewhere(place) !== undefined || lstatSync(place, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  } catch {
    return true;
  }
}

/** Where a link leads when nothing is there: a command can make the file. */
function endOfLink(place: string): string | undefined {
  const folder = path.dirname(place);
  try {
    return lookupSpelling(place) === place && placeElsewhere(folder) === undefined ? path.resolve(tryRealpath(folder) ?? folder, readlinkSync(place)) : undefined;
  } catch {
    return undefined;
  }
}

/** The folders that a line gives `PATH`, in front of what it holds and behind it: `PATH=$PATH:../q x.sh` starts `../q/x.sh`. */
const foldersAdded = (words: readonly string[]): string[] =>
  words.flatMap((word) => regExpExec(/^PATH\+?=(.*)$/s, word)?.[1]?.split(process.platform === "win32" ? /;|(?<!(?:^|[:;])[a-z]):/i : ":") ?? []).filter((folder) => folder !== "");

/** Whether a command line names a file or a folder that holds keys or passwords: `.env`, `~/.ssh`, `~/.aws`. */
export const namesPrivateFile = (line: string): boolean => sensitivePathSource(line, "command") !== undefined;

/** Hidden characters in the call of an edit tool or in the file. The line ends of Windows hide nothing in a text; in a path they do. */
function hidesInEdit(request: ToolApprovalRequest, current?: string): boolean {
  const args = Object.entries(request.arguments ?? {});
  const isText = ([key]: readonly [string, unknown]): boolean => /^(?:content|oldString|newString|edits)$/.test(key);
  const plain = (text: unknown): unknown =>
    typeof text === "string" ? text.replace(/\r\n/g, "\n") : text !== null && typeof text === "object" ? Object.entries(text).map((one) => one.map(plain)) : text;
  return hasHiddenApprovalText([request.toolName, args.filter((one) => !isText(one)), plain(args.filter(isText)), plain(current)]);
}

/** The choices of a connector's card: once, and the whole tool for this chat where a yes can cover it. */
function connectorGrants({ card, onlyChat }: ConnectorYes, base: Pick<ChatConfirmRequest, "ruleKey" | "grants">, keep: (() => void) | undefined): Pick<ChatConfirmRequest, "ruleKey" | "grants" | "onApprovalScope"> {
  if (card.again === undefined || keep === undefined) return { ...base, grants: [] };
  // An answer that is saved is for this very call, as before.
  return { ...base, ...(onlyChat === true ? { grants: ["session"] as const } : {}), onApprovalScope: laneLocalApprovalGrant((scope) => { if (scope === "session") keep(); }) };
}

/** What became of the question to a person about one call: whether it was put, and the answer; none when nobody answered. */
interface QuestionToPerson {
  asked: boolean;
  answer: boolean | undefined;
}
const questionAbout = new AsyncScope<QuestionToPerson>();
/** Notes that the question was put and, when a person decided it, how. A later card without an answer takes nothing back. */
function noteAnswer(question: QuestionToPerson | undefined, answer: boolean | undefined): void {
  if (question === undefined) return;
  question.asked = true;
  if (answer !== undefined) question.answer = answer;
}
/** What a person's line says about the call: a plain "no" is one on every card, and a "yes" that the card does not take is none. */
function saidInLine(answer: string | undefined, decision: boolean | undefined): boolean | undefined {
  const said = answer?.trim().toLowerCase();
  if (said === "n" || said === "no") return false;
  return decision === false && (said === "y" || said === "yes") ? undefined : decision;
}
import { ruleNeedsYes } from "./rules-said.js"; import { isRule } from "./rule-tool.js"; import { keepsRule } from "./plain-tool-card.js";
import { decidedUnderRule, inPlaceOfRule, isUnderRule, ruleOver, underRule, withRuleNamed, withRuleOnCard } from "./rule-places.js";
import { setImmediate as othersEnd } from "node:timers/promises";
import { browserLeftOut, WEB_CALLS } from "./web-yes.js";
/** The person has answered already, and the answer leaves this call out. */
const notAskedAgain = ({ person, model }: Unasked): ToolApprovalDecision => ({ approved: false, reason: person, reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "sandbox-policy", reasonForModel: model } });
import type { Unasked } from "./web-yes.js";

/** Where a step in the browser happens, for its card; undefined while another step can still lead somewhere else. */
function pageNow({ callId }: ToolApprovalRequest, facts: CardFacts | undefined, io: ChatCommandIo, sandbox: LocalSandbox): PageInWords | undefined {
  return facts?.page === undefined || facts.mayHaveMoved(callId) ? undefined : pageInWords(facts.page, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io));
}
import type { CardFacts } from "./card-facts.js";
import { isStepOnAPage, pageInWords, type PageInWords } from "./page-on-card.js"; import { hasLeft, pageYes, WENT_ELSEWHERE } from "./page-yes.js";

/**
 * What is judged by the files that it writes. Where Omega does not know them, and none that it knows is lost, the line is judged by
 * its words, as every other one.
 */
function askedAbout(found: Extractions | undefined): Extractions | undefined {
  const lost = found?.all.filter(({ loses }) => loses !== undefined) ?? [];
  return lost.length === 0 || lost.some(({ files }) => files !== undefined) ? found : undefined;
}

/**
 * Nobody is there to ask about files that `tar`, `patch` and the like write over. Such a command runs as it did before there was
 * this question, because a script of the night may not stop for it, and one line on stderr says so.
 */
function tellWhatRuns(io: ChatCommandIo, command: string, found: Extractions | undefined): void {
  const [first] = found?.all.flatMap(({ loses, files }) => (loses === undefined || files === undefined ? [] : [loses])) ?? [];
  if (first === undefined) return;
  const line = command.length > 160 ? `${command.slice(0, 160)}…` : command;
  (io.stderr ?? process.stderr).write(`${maskForDisplay(printableName(`omega: ${line}: ${first}. It runs, because nobody is here to ask.`))}\n`);
}

/**
 * After text from outside together with private data a step of the browser that names an address of another computer asks as web_fetch
 * does, and so does one that Omega made up and in which something could go along. A file, a page of this computer and a look at the open
 * page ask nothing.
 */
function asksLikeWebFetch(request: ToolApprovalRequest, facts?: CardFacts): boolean {
  const address = addressIn(request.arguments);
  return address !== undefined && !staysHere(address) && (request.reason.includes(TRIFECTA_EGRESS_REASON_PREFIX) || (facts !== undefined && browserAsksLikeFetch(address, facts)));
}
import { addressIn, opensWebAddress, staysHere } from "./browser-approval-posture.js";
import { hasUsualNames, withoutSigns } from "./slash-as-sign.js";
/**
 * After private data and text from outside have met, every command asks, because any program can send. This one runs all the same when it only
 * looks inside the open folder: with Omega's changes in it, so that a search leaves out the files with secrets. A sandbox that cannot take
 * the changes, or refuses the changed line, has the person asked.
 */
async function runsLooking(sandbox: LocalSandbox, root: string | undefined, line: string, cwd: string | undefined, spawn: SandboxRunCommand | undefined, evaluatedByShell: boolean, /** Told when the changes stand in the next run of this line. */ isChanged?: () => void, /** The chat itself asks, in a trusted folder where the system holds what a command does. */ isHeld = false): Promise<boolean> {
  const folder = root === undefined || !HELD.looking ? undefined : openFolder(root);
  const changes = folder === undefined || spawn === undefined ? undefined : looksAndSendsNothing(folder, line, cwd) ?? (isHeld ? looksAndOnlyPrints(folder, line, cwd) : undefined);
  if (changes === undefined || spawn === undefined) return false;
  if (changes.length === 0) return true;
  const changed = changedSpawn(spawn, line, changes, evaluatedByShell);
  if (changed === undefined) return false;
  const inspection = await sandbox.inspectCommand?.({ ...spawn, command: changed.command, args: [...changed.args] });
  if (inspection?.refusal !== undefined || !changeNextRun(sandbox, spawn, changed)) return false;
  isChanged?.();
  return true;
}
/** A call whose rules cannot be read goes to the gate, which refuses it. */
const isHeldOrUnread: typeof isHeldUnattended = (...given) => {
  try {
    return isHeldUnattended(...given);
  } catch {
    return true;
  }
};
import { readingRules, RuleNotRead } from "./tool-rule-commands.js"; // last, so the lines above keep their numbers
import { refusalOfNotRead } from "./rule-not-read.js";
/** The next run of `line` with Omega's own exclusions in its searches. Where they cannot be put in, it runs as it was written. */
async function keepSearchesFromSecrets(sandbox: LocalSandbox, root: string | undefined, line: string, cwd: string | undefined, spawn: SandboxRunCommand | undefined, evaluatedByShell: boolean): Promise<void> {
  const changes = spawn === undefined ? [] : changesOfSearches(root, line, cwd);
  if (spawn === undefined || changes.length === 0 || !(await grepLeavesOut())) return;
  const changed = changedSpawn(spawn, line, changes, evaluatedByShell);
  const inspection = await sandbox.inspectCommand?.({ ...spawn, command: changed.command, args: [...changed.args] });
  if (inspection?.refusal === undefined) changeNextRun(sandbox, spawn, changed);
}
import { grepLeavesOut } from "./grep-leaves-out.js";
import { planRuns, willBeHandedBack } from "./many-agents-wish.js"; import { teamIsClosed } from "./why-nobody-starts.js";
import { heldFor, type KeepsForMessage } from "./beside-scope.js"; import { secretsReadIn } from "./settled-lane-results.js";
import { folderOfNames, isAboutOwnFiles, neverByAgents, sandboxOfTheCall } from "./in-the-copy.js";
import { keptRunIn } from "./files-for-later.js";
import { NAMES_PRIVATE_FILE, readsPrivateFile, privateFileCard, privateFileKey, privateFilesOfCall, privateFilesOfLine } from "./private-file-read.js";
/** The card's own words and its answer for the chat: about these files, however they are read. */
function privateFileOffer(files: readonly string[], answers: SessionToolApprovals | undefined, standing: { readonly trustedFolder: boolean; readonly fenced: boolean }, place?: string): Pick<ChatConfirmRequest, "yes" | "grants" | "onApprovalScope"> {
  const card = privateFileCard(files);
  const canRemember = answers !== undefined && card.again !== undefined;
  const keeps = !canRemember ? [] : files.map((file) => answers.commandOnCard(privateFileKey(file), `reading ${file}`, standing));
  return {
    yes: { ...card, ...(place === undefined ? {} : { place }) },
    ...(!canRemember ? { grants: [] } : { grants: ["session"], onApprovalScope: laneLocalApprovalGrant(() => { for (const keep of keeps) keep(); }) }),
  };
}
/** One of Omega's own tools reads a file that can hold secrets by its name. Without a person there it does not. */
async function approvePrivateRead(request: ToolApprovalRequest, builtIn: string, io: ChatCommandIo, isTty: boolean, sandbox: LocalSandbox, answers: SessionToolApprovals | undefined, trustedFolder: boolean): Promise<ToolApprovalDecision> {
  const folder = folderForEdits(sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io) ?? process.cwd()), standing = { trustedFolder, fenced: !chatShellUnconfined(sandbox) };
  const files = (folder === undefined ? [] : privateFilesOfCall(folder, builtIn, request.arguments)).filter((file) => answers?.allowsCommand(privateFileKey(file), standing) !== true);
  if (files.length === 0) return { approved: true, reason: "Nothing asks about it.", reviewerId: CHAT_CONFIRM_REVIEWER };
  const { approved, cause } = await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, { command: `read ${files.join(", ")}`, risk: "high", factor: NAMES_PRIVATE_FILE, ...privateFileOffer(files, answers, standing) });
  if (approved) return { approved: true, reason: `Confirmed by operator (${NAMES_PRIVATE_FILE}).`, reviewerId: CHAT_CONFIRM_REVIEWER };
  return { approved: false, reason: approvalDeclineReason(`reading ${files.join(", ")}, which can hold secrets`, cause, `Reading ${files.join(", ")} was not approved: it can hold secrets.`), reviewerId: CHAT_CONFIRM_REVIEWER, ...approvalDeclineMetadata(cause) };
}
import { folderForEdits } from "./looking-commands.js";
import { managedAllowRuleForTool, managedAllowRulesForCommand, managedAllowRulesInForce, type ManagedAllowRules } from "./managed-tool-allowance.js";
/** The factor on the card of a call that is asked about only for {@link flaggedContent}. */
const FLAGGED_CONTENT_FACTOR = "something this run read holds orders for Omega";
/**
 * Core puts its reason behind the tool's own once a run has read a result that its screen flagged (run-injection-taint.ts). In words for
 * the card, with the tools that brought it; undefined for every other call.
 */
function flaggedContent(reason: string | undefined): string | undefined {
  // A question that this program puts together itself can come without a reason.
  const at = reason?.indexOf(RUN_INJECTION_ESCALATION_PREFIX) ?? -1;
  if (reason === undefined || at < 0) return undefined;
  const from = regExpExec(/\(source ([^;()]{1,200});/u, reason.slice(at))?.[1];
  return `what Omega read${from === undefined ? "" : ` with ${from}`} holds text that tries to give it orders`;
}
import { followCd } from "./yes-kinds.js"; import { realPlace } from "./looking-commands.js"; import { readPlainCommandLine } from "./plain-command-line.js"; import { standsBeside } from "./managed-tool-allowance-programs.js";
/**
 * What the person allowed for single commands (`/approve npm install`, a saved rule, an answer for exactly this command), where a line of
 * several is made of nothing but such commands and harmless ones. Undefined for every other line: one that is not read to its end, one
 * that sets a variable or writes a file, and one that leaves the open folder. The stops of the whole line come before this.
 */
function partsAllowed(
  root: string, line: string, cwd: string | undefined, { prefixes, rules }: AllowedByPerson,
  isHarmless: (command: string) => boolean, isAnswered: (argv: readonly string[], place: string) => boolean
): readonly string[] | undefined {
  const folder = openFolder(root), commands = folder === undefined ? undefined : readPlainCommandLine(line);
  if (folder === undefined || commands === undefined || commands.length < 2) return undefined;
  const allowed = new Set<string>();
  let dir = realPlace(path.resolve(folder.root, cwd ?? "."));
  for (const command of commands) {
    if (dir === undefined || command.variables.length > 0 || command.output !== undefined) return undefined;
    const [program] = command.words, argv = command.words.map(({ text }) => text);
    if (program.text === "cd") { dir = followCd(folder, command, dir); continue; }
    // Harmless alone is not enough: `export` or `set` in front changes what the allowed command does.
    if (standsBeside(program.text) && isHarmless(line.slice(program.start, command.words.at(-1)!.end))) continue;
    // What the shell puts in the place of a pattern stands in no yes, and neither does what comes through a pipe.
    if (command.afterPipe || command.words.some(({ pattern }) => pattern)) return undefined;
    const text = commandApprovalPrefix(argv);
    const prefix = prefixes().find((one) => commandMatchesApprovedPrefix(argv, one) && prefixNamesShapes(text, one));
    const isSaved = !looksUnclassifiedDestructive(text) && !rateAskedLine(() => looksOpaqueOrEgressCapable(text)) && matchApprovalRule(rules(), text) !== undefined;
    if (prefix === undefined && !isSaved && !isAnswered(argv, path.relative(folder.root, dir) || ".")) return undefined;
    allowed.add(prefix ?? text);
  }
  return dir === undefined || allowed.size === 0 ? undefined : [...allowed];
}
/** Whether a call of a tool that is not Omega's own is refused before any card ({@link approveToolNotOmegas}). */
async function isRefusedByInspection(sandbox: LocalSandbox, request: ToolApprovalRequest, io: ChatCommandIo): Promise<boolean> {
  const inspection = await inspectBeforeApproval(sandbox, request);
  return (inspection?.refusal ?? unfinishedLineRefusal(inspection, io)) !== undefined;
}

import { ruleWithStarted, withStartedCommands } from "./company-rules.js";
import { linesThatLook } from "./yes-kinds.js";

/** The calls that name something private, between the look at them and their run, and whether the sandbox's own rules have refused them. */
const readsWaiting = new Map<string, boolean>();
/**
 * A call that Omega's rules refused before anything started has brought nothing in, so what comes after it is asked about as if it had
 * not been there. A No of the person is not meant here, and a call that runs after all counts from its run on.
 */
function noteRefusedRead(context: unknown, request: ToolApprovalRequest, decision: ToolApprovalDecision): void {
  if (decision.approved || ownField(ownField(decision, "metadata") ?? {}, "posture") !== "sandbox-policy") return;
  const key = keyOfSearch(context, request.callId, request.arguments);
  if (key !== undefined && readsWaiting.has(key)) readsWaiting.set(key, true);
}

/**
 * Programs that print what they are given and can send it nowhere, beside the ones that {@link looksAndSendsNothing} knows. What says
 * something of this computer (`env`, `whoami`, `which`, `date`) is not here, and neither is what a project or a setting can make start a
 * program (`git`, tests, builds).
 */
const ONLY_PRINTS: ReadonlySet<string> = new Set(
  "cat cd cut diff du echo file find grep head ls nl pwd rg sed sort stat tail tr tree uniq wc [ awk basename column dirname jq md5 md5sum printf readlink realpath sha256sum shasum test true".split(" ")
);
/** The same answer as {@link looksAndSendsNothing} for the longer lists of a folder where the system holds the commands. */
function looksAndOnlyPrints(folder: OpenFolder, line: string, cwd: string | undefined): readonly LineChange[] | undefined {
  const programs = readPlainCommandLine(line)?.map(({ words }) => words[0]);
  if (programs?.every(({ text, quoted }) => !quoted && ONLY_PRINTS.has(text)) !== true) return undefined;
  const kinds = linesThatLook(folder, line, cwd, "words");
  if (kinds === undefined) return undefined;
  // As there: `rg` takes no options from a file that a variable names.
  return [...programs.flatMap(({ text, end }) => (text === "rg" ? [{ start: end, end, text: " --no-config" }] : [])), ...kinds.changes];
}
import type { OpenFolder } from "./looking-commands.js";

/** In plan mode a change is refused before anybody sees it, so the model hears that it has to show it. Every other call keeps its words. */
const toldInPlanMode = (builtIn: string): { readonly reasonForModel?: string } =>
  ["file_write", "edit_file", "file_move", "file_delete"].includes(builtIn)
    ? { reasonForModel: `${PLAN_MODE_REFUSAL_REASON} Nothing was changed, and the person has not seen this change. Show it in your answer: the name of the file and the lines that would change.` }
    : {};
import { saidOfChangeWithOthers, severalChangedFiles } from "./several-changed-files.js";
import { whyNothingIsTyped } from "./typed-input.js";

/** On the card of a command where the computer holds none: why each one is asked about, whatever was answered before. */
export const NOT_HELD_HERE = "This computer cannot keep commands inside the open folder, so Omega asks before each one and keeps no answer. `omega doctor sandbox` says what is missing.";

/** What a shell does itself in place of starting a program of that name. */
const WORDS_OF_A_SHELL = new Set((". : [[ { alias bg bind builtin case cd command coproc declare dirs disown do done elif else enable esac eval exec exit export fc fg fi for " +
  "function getopts hash history if jobs let local logout mapfile popd pushd read readonly return select set shift shopt source suspend then time times trap type typeset ulimit umask unalias unset until wait while").split(" "));

/**
 * The words that a line without any shell syntax starts a program with; undefined for one that only a shell can run. A line for a
 * shell tool goes to a POSIX shell on every system, so it is read as one there too: `terminal_exec` looks for no such syntax on Windows.
 */
function wordsOfPlainLine(tool: string | undefined, args: unknown): readonly string[] | undefined {
  const line = ownField(args as { readonly command?: unknown } | undefined, "command");
  const plan = tool === "terminal_exec" || typeof line !== "string" ? terminalExecPlanOf(args) : planTerminalExecCommand(line, [], "linux");
  const first = plan?.kind === "argv" ? (plan.argv[0] ?? "") : "";
  return plan?.kind !== "argv" || first.trim() === "" || (tool !== "terminal_exec" && WORDS_OF_A_SHELL.has(first)) ? undefined : plan.argv;
}

/**
 * Whether a yes can be kept for exactly this call. One answer for every tool that runs commands, and for every program that asks
 * about them: the line starts one program with fixed words. A line with a pipe, a redirect, a variable, a glob or a second command
 * does something else each time, or more than its words say.
 */
export function remembersExactLine(tool: string | undefined, args: unknown): boolean {
  return tool !== undefined && (tool === "terminal_exec" || SHELL_LIKE_TOOL_NAMES.has(tool)) && wordsOfPlainLine(tool, args) !== undefined;
}

function approveSwarmReadOnlyMcpCall(
  request: ToolApprovalRequest,
  toolName: string,
  allowSwarmReadOnlyMcp: boolean,
  trustedFolder: boolean,
  reducedNetwork: boolean,
  trifectaEgress: boolean,
): ToolApprovalDecision | undefined {
  const swarmMcp = allowSwarmReadOnlyMcp ? currentApprovalOwner()?.swarmReadOnlyMcp : undefined;
  if (
    swarmMcp === undefined ||
    !trustedFolder ||
    reducedNetwork ||
    trifectaEgress ||
    isUnderRule() ||
    keepsRule(request) ||
    hasHiddenApprovalText([request.toolName, request.arguments]) ||
    !swarmMcp.allowedToolNames.has(toolName)
  ) {
    return undefined;
  }
  if (
    !isVerifiedReadOnlyMcpTool(
      { name: toolName, annotations: ownField(request, "annotations") },
      { allowedServers: swarmMcp.allowedServers },
    )
  ) {
    return undefined;
  }
  return {
    approved: true,
    reason: `Approved within active swarm's read-only MCP allowance (${toolName}).`,
    reviewerId: CHAT_CONFIRM_REVIEWER,
  };
}
