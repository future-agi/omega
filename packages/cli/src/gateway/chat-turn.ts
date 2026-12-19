/**
 * Wires the gateway's `runTurn` to the REAL Omega chat backend (G2b) by driving a live controller headlessly:
 * each inbound message is `submit()`-ed; the accepted assistant message replaces accumulated stream text,
 * and the reply is returned on turn-end. This reuses the controller's full assembly (provider, tools,
 * memory, sandbox) rather than rebuilding it.
 *
 * A gateway turn has no terminal overlay, but it can still be answered from the messaging channel. When a
 * tool needs approval the runner publishes a short prompt through the gateway progress stream and keeps the
 * turn parked. `gateway-sessions.ts` routes `/approve` and `/deny` messages directly to this runner instead
 * of queueing them behind the parked turn.
 *
 * One runner drives ONE chat session; `gateway-sessions.ts` builds one runner per conversation and runs
 * their turns one at a time, so each runner's single accumulator is safe. The caller names the session
 * (`sessionId`), so a restart resumes the conversation.
 *
 * A failed turn's decorated error can carry the provider's raw message (an endpoint URL, say): the chat
 * gets only the fixed headline, and `onFailedTurn` receives the full text for the terminal.
 */
import { createLiveTuiController } from "../chat/tui/live-controller.js";
import type { ChatCommandIo } from "../chat/types.js";
import type { TuiApprovalDecision, TuiApprovalRequest, TuiEventHandlers } from "../chat/tui/types.js";
import type { MessageSource } from "@omega/gateway";
import { chatReplyForFailedTurn, gatewayControllerArgs } from "./gateway-turn-policy.js";

/** Parse the small approval vocabulary accepted while a gateway turn is paused. */
export function gatewayApprovalDecision(text: string): TuiApprovalDecision | undefined {
  const command = text.trim().toLowerCase().replace(/^\/+/, "");
  if (command === "approve" || command === "approve once") return "once";
  if (command === "approve session") return "session";
  if (command === "approve always") return "always";
  if (command === "deny") return "deny";
  return undefined;
}

export function isGatewayControlText(text: string): boolean {
  return gatewayApprovalDecision(text) !== undefined;
}

function approvalChoices(request: TuiApprovalRequest): string[] {
  if (request.allowedDecisions !== undefined) return [...request.allowedDecisions];
  return ["deny", "once", "session", ...(request.allowPermanent === true ? ["always"] : [])];
}

function approvalPrompt(request: TuiApprovalRequest): string {
  const subject = request.command.replace(/\s+/gu, " ").trim();
  const choices = approvalChoices(request).filter((choice) => choice !== "deny").map((choice) => `/${choice === "once" ? "approve" : `approve ${choice}`}`);
  return `Approval needed: ${subject}\nReply ${choices.join(", ")}, or /deny.`;
}

/** Runs one agent turn for a session and returns the reply text (the local-brain shape). */
export type RunTurn = (input: {
  readonly sessionKey: string;
  readonly text: string;
  readonly source: MessageSource;
  readonly onProgress?: (partial: string) => void;
}) => Promise<string>;

export interface ChatTurnRunner {
  readonly runTurn: RunTurn;
  /** Resolve a messaging-channel approval without queueing behind the parked agent turn. */
  readonly respondToControl?: (text: string) => Promise<string | undefined>;
  /** Resolved model id (for the "live on Telegram as <model>" line). */
  readonly model: string;
  stop(): void;
}

export async function createChatTurnRunner(opts: {
  readonly args: readonly string[];
  readonly io: ChatCommandIo;
  readonly workspaceRoot: string;
  /** The chat session to resume or create, unless `args` name one or ask for `--new-session`. */
  readonly sessionId?: string;
  /** Receives the full text of a failed turn, which the chat does not get. */
  readonly onFailedTurn?: (text: string) => void;
}): Promise<ChatTurnRunner> {
  let acc = "";
  let lastSystem = "";
  let model = "";
  let resolveTurn: ((reply: string) => void) | undefined;
  let pendingApproval: TuiApprovalRequest | undefined;
  let activeProgress: ((partial: string) => void) | undefined;

  // The full completion audit, never the interactive `proportional` one: a gateway turn keeps its
  // approval prompt in the messaging channel and returns only the final answer to the caller,
  // and the reply below returns answer text, not separate system caveats. A refutation keeps its
  // repair round and a red→green turn keeps its critic.
  const controller = createLiveTuiController({
    io: opts.io,
    args: opts.sessionId !== undefined ? gatewayControllerArgs(opts.args, opts.sessionId) : opts.args,
    workspaceRoot: opts.workspaceRoot,
    completionAudit: "full", headless: true, // approvals are relayed through the messaging channel; team-tool tests remain refused
  });

  const handlers: TuiEventHandlers = {
    onMessage: (m) => {
      // Match the controller's message contract: accepted assistant text replaces the live draft.
      // Held/non-streamed answers may arrive ONLY here; a terminal refusal can discard the draft.
      if (m.role === "assistant") acc = m.text;
      if (m.liveStream === "discard") acc = "";
      if (m.role === "system") lastSystem = m.text;
    },
    onStreamDelta: (d) => { acc += d; },
    onStreamEnd: () => { const r = resolveTurn; resolveTurn = undefined; r?.(acc.length > 0 ? acc : lastSystem); },
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => { if (s.model !== undefined) { model = s.model; } },
    onApproval: (req) => {
      pendingApproval = req;
      try { activeProgress?.(approvalPrompt(req)); } catch { /* progress is best-effort */ }
    },
    onApprovalResolved: (id) => {
      if (pendingApproval?.id === id) pendingApproval = undefined;
    },
    onModelOptions: () => {},
    onExit: () => {}
  };

  await controller.start(handlers);

  const runTurn: RunTurn = async ({ text, onProgress }) => {
    acc = "";
    lastSystem = "";
    activeProgress = onProgress;
    try {
      const reply = await new Promise<string>((resolve) => {
        resolveTurn = resolve;
        controller.submit(text);
      });
      if (reply.length === 0) return "(no response)";
      const { chat, log } = chatReplyForFailedTurn(reply);
      if (log !== undefined) opts.onFailedTurn?.(log);
      return chat;
    } finally {
      activeProgress = undefined;
      pendingApproval = undefined;
    }
  };

  const respondToControl = async (text: string): Promise<string | undefined> => {
    const request = pendingApproval;
    const decision = gatewayApprovalDecision(text);
    if (decision === undefined) return undefined;
    if (request === undefined) return "There is no pending approval.";
    if (decision !== "deny" && !approvalChoices(request).includes(decision)) {
      return "That approval option is not available for this action. Reply with one of the choices in the approval prompt, or /deny.";
    }
    pendingApproval = undefined;
    await controller.resolveApproval(request.id, decision);
    return decision === "deny" ? "Denied. The action was not run." : "Approved. Continuing the turn.";
  };

  return { runTurn, respondToControl, model, stop: () => controller.stop() };
}
