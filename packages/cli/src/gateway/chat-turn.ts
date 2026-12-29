/**
 * Wires the gateway's `runTurn` to the REAL Omega chat backend (G2b) by driving a live controller headlessly:
 * each inbound message is `submit()`-ed; the accepted assistant message replaces accumulated stream text,
 * and the reply is returned on turn-end. This reuses the controller's full assembly (provider, tools,
 * memory, sandbox) rather than rebuilding it.
 *
 * G3 governance — a DM has no interactive prompt, so any tool that needs approval is **auto-denied** (the
 * approval handler answers "deny"); risky actions never run unattended in a message context.
 *
 * One runner drives ONE chat session; `gateway-sessions.ts` builds one runner per conversation and runs
 * their turns one at a time, so each runner's single accumulator is safe. The caller names the session
 * (`sessionId`), so a restart resumes the conversation.
 *
 * A failed turn's decorated error can carry the provider's raw message (an endpoint URL, say): the chat
 * gets only the fixed headline, and `onFailedTurn` receives the full text for the terminal.
 */
import { createLiveTuiController } from "../chat/tui/live-controller.js"; import { chatBegins } from "../chat/far-start.js";
import type { ChatCommandIo } from "../chat/types.js";
import type { TuiEventHandlers } from "../chat/tui/types.js";
import { tuiTurnQueueOf } from "../chat/tui/turn-queue.js";
import type { MessageSource } from "@omega/gateway";
import { chatReplyForFailedTurn, GATEWAY_NOT_STARTED, gatewayControllerArgs } from "./gateway-turn-policy.js";

/** Runs one agent turn for a session and returns the reply text (the local-brain shape). */
export type RunTurn = (input: { readonly sessionKey: string; readonly text: string; readonly source: MessageSource }) => Promise<string>;

export interface ChatTurnRunner {
  readonly runTurn: RunTurn;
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
  /** The fresh session id used by `--new-session`; it remains stable when the gateway rebuilds a runner. */
  readonly freshSessionId?: string;
  /** Receives the full text of a failed turn, which the chat does not get. */
  readonly onFailedTurn?: (text: string) => void;
  /** Receives the line that names the provider which answered in the place of a busy one. */
  readonly onOtherProvider?: (text: string) => void;
}): Promise<ChatTurnRunner> {
  let acc = "";
  let lastSystem = "";
  let paused = "";
  let model = "";
  let notStarted: string | undefined;
  let resolveTurn: ((reply: string) => void) | undefined; chatBegins(opts.io.env);

  // The full completion audit, never the interactive `proportional` one: nobody watches a DM turn,
  // and the reply below returns answer text, not separate system caveats. A refutation keeps its
  // repair round and a red→green turn keeps its critic.
  const controller = createLiveTuiController({
    io: opts.io,
    args: opts.sessionId !== undefined ? gatewayControllerArgs(opts.args, opts.sessionId, opts.freshSessionId) : opts.args,
    workspaceRoot: opts.workspaceRoot,
    completionAudit: "full", headless: true, // nobody can answer a card here: a team tool's tests are refused, not asked
  });

  // A message that comes while the chat sums itself up is held in the chat's queue. The full screen sends it when the chat says that it is
  // free again; here nobody else does, and the person would never get an answer. Only the message of this turn: what an earlier start left
  // in the queue stays there.
  const queue = tuiTurnQueueOf(controller);
  const lastHeld = (): number | undefined => queue?.snapshot().items.at(-1)?.id;
  let held: number | undefined;
  const sendHeld = (): void => {
    const item = queue?.snapshot().items.find(({ id }) => id === held);
    held = undefined;
    if (item === undefined || queue?.remove(item.id).status !== "removed") return;
    acc = lastSystem = paused = "";
    controller.submit(item.input);
  };

  const handlers: TuiEventHandlers = {
    onMessage: (m) => {
      // Match the controller's message contract: accepted assistant text replaces the live draft.
      // Held/non-streamed answers may arrive ONLY here; a terminal refusal can discard the draft.
      if (m.role === "assistant") acc = m.text;
      if (m.liveStream === "discard") acc = "";
      if (m.role === "system") lastSystem = m.text;
      // A chat that could not start (local-only mode with a remote model, say) sends nothing, and its turn has no end to wait for.
      if (m.id.startsWith("sys-start-fix-") && resolveTurn !== undefined) { notStarted = m.text; const r = resolveTurn; resolveTurn = undefined; r(m.text); }
      const steps = /^tool-call-cap-/u.test(m.id) ? /\((\d+) call/u.exec(m.text)?.[1] : undefined;
      if (steps !== undefined) paused = `\n\nI stopped after ${steps} steps, the most for one message here. Write "go on" and I go on.`;
      if (/^failover-\d/u.test(m.id)) opts.onOtherProvider?.(m.text);
    },
    onStreamDelta: (d) => { acc += d; },
    onStreamEnd: () => { const r = resolveTurn; resolveTurn = undefined; r?.(acc.length > 0 ? acc : lastSystem); },
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => {
      if (s.model !== undefined) { model = s.model; }
      if (s.settledTurn === true && held !== undefined) queueMicrotask(sendHeld); // after what the chat still does with this frame
    },
    onApproval: (req) => { controller.resolveApproval(req.id, "deny"); }, // G3: no interactive prompt in a DM
    onModelOptions: () => {},
    onExit: () => {}
  };

  await controller.start(handlers);

  const runTurn: RunTurn = async ({ text }) => {
    acc = "";
    lastSystem = "";
    paused = "";
    notStarted = undefined;
    const reply = await new Promise<string>((resolve) => {
      resolveTurn = resolve;
      const before = lastHeld();
      controller.submit(text);
      const now = lastHeld();
      held = now === before ? undefined : now;
    });
    if (notStarted !== undefined) { opts.onFailedTurn?.(notStarted); return GATEWAY_NOT_STARTED; }
    if (reply.length === 0) return "(no response)";
    const { chat, log } = chatReplyForFailedTurn(reply);
    if (log !== undefined) opts.onFailedTurn?.(log);
    return chat + paused;
  };

  return { runTurn, model, stop: () => controller.stop() };
}
