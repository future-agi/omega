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
          fileEditsAutoApproved: () => input.permissionMode!() === "auto-edit"
        }
      : {}),
    ...(input.onRefused !== undefined ? { onRefused: input.onRefused } : {})
  });
}
