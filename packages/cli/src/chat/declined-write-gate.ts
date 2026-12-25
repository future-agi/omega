import {
  createDeclinedWriteLedger,
  liftDeclinedWritesForNewUserTurn,
  withDeclinedWriteEnforcement,
  type ToolApprovalDecision,
  type ToolApprovalRequest
} from "@omega/core";
import type { ChatPermissionMode } from "./operator-state.js";

/**
 * GATE-CT-018 — the ONE line every chat assembly adds to make a decline stick.
 *
 * `makeChatApproveTool` answers "may this tool call run?". That question is asked fresh for every
 * call, which is why declining `file_write hello.txt` did nothing to stop `echo "hi" > hello.txt`
 * from auto-running one call later: the shell's answer was about a command line, and the operator's
 * answer had been about a file. The core wrapper carries the answer between them.
 *
 * This module exists so the three places that build a chat approval handler (line mode, the TUI live
 * controller, the background lane) adopt it identically instead of each growing its own copy — and
 * so a fourth assembly adopts it by calling one function.
 *
 * A decline binds the rest of the TURN it was given in. Each surface calls
 * {@link liftDeclinedWritesForNewUserTurn} when the operator sends a new message, so "ask again"
 * really asks again (the next attempt prompts) while the model still cannot route around a "no"
 * inside the turn.
 */
export { liftDeclinedWritesForNewUserTurn };

/** A chat approval handler, as `makeChatApproveTool` returns one. */
type ChatApproveTool<TContext> = (request: ToolApprovalRequest, context: TContext) => ToolApprovalDecision | Promise<ToolApprovalDecision>;

export interface EnforceDeclinedWritesInput<TContext> {
  /** The handler to wrap — normally `makeChatApproveTool(...)`. */
  readonly approveTool: ChatApproveTool<TContext>;
  /**
   * This turn's declined paths. Owned by the SESSION (`ChatOperatorState.declinedWritePaths`), not by
   * this wrapper, so rebuilding the handler mid-conversation cannot forget a decline; the surface
   * empties it at the operator's next message ({@link liftDeclinedWritesForNewUserTurn}).
   */
  readonly declinedWritePaths: string[];
  /** The root relative write targets resolve against — this assembly's sandbox root. */
  readonly workspaceRoot: string;
  /**
   * The live permission posture. `full-access` is the operator loudly taking the brakes off, and it
   * already short-circuits every other gate; enforcement is withheld there for the same reason and
   * by the same rule, read fresh per call so `/mode` applies immediately.
   */
  readonly permissionMode?: () => ChatPermissionMode;
  /** The person allowed edits for this chat on a card, so an edit may run without being asked about, as in auto-edit. */
  readonly editsAllowed?: () => boolean;
  /** Called when a carried-forward decline refuses a call, so the surface can say so out loud. */
  readonly onRefused?: (event: { readonly toolName: string; readonly paths: readonly string[] }) => void;
}

/** Wrap a chat approval handler so an operator's decline binds every tool for the rest of the turn. */
export function enforceDeclinedWrites<TContext>(
  input: EnforceDeclinedWritesInput<TContext>
): (request: ToolApprovalRequest, context: TContext) => Promise<ToolApprovalDecision> {
  return withDeclinedWriteEnforcement<TContext>({
    inner: input.approveTool,
    ledger: createDeclinedWriteLedger(input.declinedWritePaths, input.workspaceRoot),
    root: input.workspaceRoot,
    ...(input.permissionMode !== undefined
      ? {
          shouldEnforce: () => input.permissionMode!() !== "full-access",
          // auto-edit runs file edits unasked, so an edit cannot be how the operator changes their mind
          // about a path they declined in this turn: it is refused like the shell route.
          fileEditsAutoApproved: () => input.permissionMode!() === "auto-edit" || input.editsAllowed?.() === true
        }
      : {}),
    ...(input.onRefused !== undefined ? { onRefused: input.onRefused } : {})
  });
}

/**
 * A person's "no" at a team's change card (`--society-member-copies`), carried through the rest of the turn.
 *
 * The card answers for all files of the team at once, so there is no list of paths to hold: the same work can come
 * back under another file name or through a shell line. From the refusal to the person's next message the approval gate
 * therefore works as in default mode in a directory without remembered approvals: every edit and every command asks,
 * in full access and auto-edit too. Plan mode stays plan mode.
 */
export interface RefusedTeamChanges {
  /** The confirmation that shows the card: a "no" from a person is noted, a card nobody could answer is not. */
  watch(confirm: (request: ChatConfirmRequest) => Promise<boolean>): (request: ChatConfirmRequest) => Promise<boolean>;
  /** The society options of a team that runs as a tool call, so the turn goes on after the card; `say` shows a line. */
  card(confirm: (request: ChatConfirmRequest) => Promise<boolean>, say: (line: string) => void): Pick<SocietyChatTurnInput, "confirmMemberCopies" | "onMemberCopiesSettled">;
  /** Whether the person refused a team's changes since their last message. */
  refused(): boolean;
  /** The mode the gate works in now. */
  permissionMode(mode: ChatPermissionMode): ChatPermissionMode;
  /** The directory-trust gate (`directoryTrustAutoApprovalGate`), which remembered approvals go through. */
  trust(allowed: () => boolean): TrustOrRefusal;
  /** The person chose "allow edits this session" on a later edit card: edits stop asking, commands do not. */
  allowEdits(): void;
  /** The person sent a new message, or chose a mode. */
  lift(): void;
}

/** Whether remembered approvals count; `heldBack` says that only a refused team change card stands in the way, not the folder. */
export interface TrustOrRefusal {
  (): boolean;
  readonly heldBack?: () => boolean;
  /** The person refused a team's changes since their last message, in any folder. */
  readonly refused?: () => boolean;
}

/** @param personAnswers False where the surface itself denies every card (a gateway's headless turn): its "no" is nobody's. */
export function createRefusedTeamChanges(personAnswers = true): RefusedTeamChanges {
  let refused = false, editsAllowed = false;
  const watch: RefusedTeamChanges["watch"] = (confirm) => async (request) => {
    let cause: ChatConfirmDeclineCause | undefined;
    const approved = await confirm({ ...request, reportDecline: (reported) => { cause = reported; request.reportDecline?.(reported); } });
    if (personAnswers && !approved && (cause === undefined || cause === "denied")) { refused = true; editsAllowed = false; }
    return approved;
  };
  return {
    watch,
    card: (confirm, say) => ({
      confirmMemberCopies: watch(confirm),
      onMemberCopiesSettled: ({ asked, approved, stagingRoot }) => {
        if (refused && asked && !approved && stagingRoot !== undefined) {
          say(`You refused the team's changes: nothing was written, and its files stay at ${stagingRoot}. Until your next message, every edit and command in your folder asks you first.`);
        }
      },
    }),
    refused: () => refused,
    permissionMode: (mode) => (!refused || mode === "plan" ? mode : editsAllowed ? "auto-edit" : "default"),
    trust: (allowed) => Object.assign(() => !refused && allowed(), { heldBack: () => refused && allowed(), refused: () => refused }),
    allowEdits: () => { editsAllowed = refused; },
    lift: () => { refused = false; editsAllowed = false; },
  };
}

// Imported at the end so the lines above keep their numbers.
import type { SocietyChatTurnInput } from "../society/society-turn.js";
import type { ChatConfirmDeclineCause, ChatConfirmRequest } from "./types.js";
