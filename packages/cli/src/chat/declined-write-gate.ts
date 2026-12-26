import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import {
  createDeclinedWriteLedger,
  DECLINED_WRITE_REVIEWER,
  liftDeclinedWritesForNewUserTurn,
  withDeclinedWriteEnforcement,
  type ToolApprovalDecision,
  type ToolApprovalRequest
} from "@omega/core";
import { ownField } from "../own-fields.js";
import type { ChatPermissionMode } from "./operator-state.js";
import { isUnderRule } from "./rule-places.js";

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
  const enforced = withDeclinedWriteEnforcement<TContext>({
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
  });
  return async (request, context) => {
    const decision = await enforced(request, context);
    const metadata = ownField(decision, "metadata");
    const refused = metadata?.["declinedWritePaths"];
    if (decision.reviewerId !== DECLINED_WRITE_REVIEWER || !Array.isArray(refused)) return decision;
    const paths = refused.filter((one): one is string => typeof one === "string");
    if (metadata?.["mayChangeThem"] === true) {
      const about: RefusedFiles = { files: paths.map((file) => shownFile(file, input.workspaceRoot)), asked: false };
      const answer = await refusedFiles.run(about, () => input.approveTool(request, context));
      // Without a card the earlier no stands: nobody has said yes to this command.
      if (about.asked && ownField(answer, "metadata")?.["declineCause"] !== "no_interactive_channel") return answer;
    }
    input.onRefused?.({ toolName: String(request.toolName), paths });
    return decision;
  };
}

/** A command that may change a file as well, of which nobody can say it. The person said no to a change of these files before. */
interface RefusedFiles {
  readonly files: readonly string[];
  asked: boolean;
}
const refusedFiles = new AsyncLocalStorage<RefusedFiles>();

const shownFile = (file: string, root: string): string => {
  const inside = path.relative(root, file);
  return inside === "" || inside.startsWith("..") ? file : inside;
};

/** Whether the call that is asked about now is such a command. */
export const isAboutRefusedFiles = (): boolean => refusedFiles.getStore() !== undefined;

/** Whether the line has one of these files among its words: a script can make the refused change itself then. */
export const namesRefusedFile = (line: string | undefined): boolean =>
  (refusedFiles.getStore()?.files ?? []).some((file) => line?.includes(path.basename(file)) === true);

/** For such a command, and for a call in a place that a rule of the person names, no earlier answer counts: every one is asked about, as after a refused change of a team. */
export function heldAfterARefusedWrite(trust: TrustOrRefusal | undefined): TrustOrRefusal {
  const isHeld = (): boolean => isAboutRefusedFiles() || isUnderRule();
  return Object.assign(() => !isHeld() && trust?.() === true, {
    heldBack: () => isHeld() || trust?.heldBack?.() === true,
    refused: () => isHeld() || trust?.refused?.() === true,
  });
}

/** Its card names the files, and a yes is for this one time. */
export function aboutRefusedFiles(request: ChatConfirmRequest): ChatConfirmRequest {
  const about = refusedFiles.getStore();
  if (about === undefined) return request;
  about.asked = true;
  const [first = "a file", ...more] = about.files;
  const files = more.length === 0 ? first : `${first} and ${more.length} more`;
  return { ...request, grants: [], yes: { ...request.yes, because: `it may change ${files} too, and you said no to that` } };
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

/**
 * @param personAnswers False where the surface itself denies every card (a gateway's headless turn): its "no" is nobody's.
 * @param inFolder What of a level holds in the chat's folder (`levelInFolder`).
 */
export function createRefusedTeamChanges(personAnswers = true, inFolder: (mode: ChatPermissionMode) => ChatPermissionMode = (mode) => mode): RefusedTeamChanges {
  let refused = false, editsAllowed = false;
  const watch: RefusedTeamChanges["watch"] = (confirm) => async (request) => {
    let cause: ChatConfirmDeclineCause | undefined;
    const approved = await confirm({ ...request, reportDecline: (reported, words) => { cause = reported; request.reportDecline?.(reported, words); } });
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
    permissionMode: (mode) => inFolder(!refused || mode === "plan" ? mode : editsAllowed ? "auto-edit" : "default"),
    trust: (allowed) => Object.assign(() => !refused && allowed(), { heldBack: () => refused && allowed(), refused: () => refused }),
    allowEdits: () => { editsAllowed = refused; },
    lift: () => { refused = false; editsAllowed = false; },
  };
}

// Imported at the end so the lines above keep their numbers.
import type { SocietyChatTurnInput } from "../society/society-turn.js";
import type { ChatConfirmDeclineCause, ChatConfirmRequest } from "./types.js";
