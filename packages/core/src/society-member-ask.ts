/**
 * Society member ask (`omega-society-member-ask/v0`): the tools a society member calls to talk to another
 * member DURING its own subtask.
 *
 * - `ask_member(memberId, question, context)`: the question goes to the other member through the society's
 *   agent room as a `clarify` message, the addressee runs once with the question and the asker's context
 *   (and its own finished work in this society), and its reply comes back as the tool result.
 * - `delegate_to_member(memberId, task, context)`, offered only when the society allows it
 *   (`askMember.delegate`): the same exchange, but the addressee is handed a piece of the work and returns
 *   the result.
 *
 * The runtime gives the tools to members it runs from a `workerProvider`; a `workerExecutor` member gets the
 * same ask as `context.askMember`, which its executor offers as these tools (none in a debate). Every exchange is bounded: at most `maxAsksPerSubtask`
 * per member and subtask run, the reply wait is `replyTimeoutMs` capped by the asker's remaining subtask
 * time, both messages count against `termination.maxMessages`, and both are recorded in the trace as
 * `agent.message.sent` events (asker -> addressee, then addressee -> asker) linked by `askId`. The addressee
 * has no tools of its own, so an ask cannot fan out. The tools are low risk; a host that gates them does
 * so through the member approval settings (`SocietyRuntimeOptions.memberApproval`).
 *
 * This module holds the tool definitions, the prompts and the channel (budget, wait, trace). The runtime
 * supplies the room send, the message budget and the addressee's model turn.
 */

import { createAgentInteractionEvent, createAgentMessage } from "./agent-communication.js";
import { ownField } from "./own-fields.js";
import type { AgentInteractionEvent, AgentMessageIntent } from "./agent-communication.js";
import type { JsonObject, JsonValue, RuntimeContext, ToolApprovalDecision, ToolApprovalRequest, ToolCall, ToolDefinition } from "./types.js";

// Invoke caller-owned functions without reading their .call property.
const capturedApply = Reflect.apply;

/** Protocol id of the member-ask channel; it is on every ask message's metadata. */
export const OMEGA_SOCIETY_MEMBER_ASK_PROTOCOL = "omega-society-member-ask/v0" as const;
/** Name of the tool a member calls to ask another member a question. */
export const SOCIETY_ASK_MEMBER_TOOL = "ask_member" as const;
/** Name of the tool a member calls to hand another member a piece of its work (only with `delegate`). */
export const SOCIETY_DELEGATE_TO_MEMBER_TOOL = "delegate_to_member" as const;

/** Default most asks one member may make in one subtask run. */
export const DEFAULT_SOCIETY_MAX_ASKS_PER_SUBTASK = 2;
/** Default longest wait for one reply, in milliseconds (capped by the asker's remaining subtask time). */
export const DEFAULT_SOCIETY_ASK_REPLY_TIMEOUT_MS = 60_000;

/**
 * `SocietyRuntimeOptions.askMember`: how society members may ask each other questions while they work.
 * `true` or an object turns it on (an object sets these; unset fields take the defaults); `false` or
 * unset leaves it off.
 */
export interface SocietyAskMemberOptions {
  /** Most asks (`ask_member` and `delegate_to_member` together) one member may make in one subtask run. Default 2. */
  readonly maxAsksPerSubtask?: number;
  /** Longest wait for one reply, in milliseconds; capped by the asker's remaining subtask time. Default 60,000. */
  readonly replyTimeoutMs?: number;
  /** Also offer `delegate_to_member`, which hands the addressee a piece of the asker's work. Default false. */
  readonly delegate?: boolean;
}

/** The resolved `askMember` settings the runtime uses. */
export interface ResolvedSocietyAskMemberOptions {
  readonly enabled: boolean;
  readonly maxAsksPerSubtask: number;
  readonly replyTimeoutMs: number;
  readonly delegate: boolean;
}

/**
 * Resolves `SocietyRuntimeOptions.askMember`.
 *
 * @throws RangeError - When `maxAsksPerSubtask` or `replyTimeoutMs` is not a positive whole number.
 */
export function resolveSocietyAskMemberOptions(value: boolean | SocietyAskMemberOptions | undefined): ResolvedSocietyAskMemberOptions {
  const options = typeof value === "object" && value !== null ? value : {};
  const maxAsksPerSubtask = options.maxAsksPerSubtask ?? DEFAULT_SOCIETY_MAX_ASKS_PER_SUBTASK;
  const replyTimeoutMs = options.replyTimeoutMs ?? DEFAULT_SOCIETY_ASK_REPLY_TIMEOUT_MS;
  for (const [name, n] of [["maxAsksPerSubtask", maxAsksPerSubtask], ["replyTimeoutMs", replyTimeoutMs]] as const) {
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new RangeError(`askMember.${name} must be a positive whole number, got ${String(n)}.`);
    }
  }
  return { enabled: value !== false, maxAsksPerSubtask, replyTimeoutMs, delegate: options.delegate === true };
}

/** `"ask"` for `ask_member`, `"delegate"` for `delegate_to_member`. */
export type SocietyMemberAskKind = "ask" | "delegate";

/** A seated member another member may address. */
export interface SocietyMemberAskPeer {
  readonly id: string;
  readonly role: string;
}

/** What the addressee's turn is given. */
export interface SocietyMemberAskAddresseeInput {
  readonly kind: SocietyMemberAskKind;
  readonly askId: string;
  readonly askerId: string;
  readonly memberId: string;
  readonly role: string;
  readonly subtaskId: string;
  readonly objective: string;
  readonly question: string;
  readonly context: string;
  readonly signal: AbortSignal;
}

/** What the runtime gives the channel. */
export interface SocietyMemberAskChannelDeps {
  readonly societyId: string;
  /** Sends the question through the society's agent room (fires the room's delivery to `to`). */
  readonly send: (from: string, to: string, payload: JsonObject, intent: AgentMessageIntent) => void;
  /** The messages the society has used so far and its `termination.maxMessages`; an ask needs 2 left. */
  readonly messageBudget: () => { readonly messagesUsed: number; readonly maxMessages: number };
  /** Records an ask refused before it was sent (no message budget, or its approval refused it), so it is never silent. */
  readonly onRefused?: (refusal: SocietyMemberAskRefusal) => void;
  /** The society's `memberApproval`, applied to an ask with `applyMemberApproval` (one made from executor code). */
  readonly memberApproval?: SocietyMemberApproval | undefined;
  /** The members `askerId` may address, for the tool definition its approval sees. */
  readonly peersOf?: (askerId: string) => readonly SocietyMemberAskPeer[];
  /** Counts one sent message against `termination.maxMessages`. */
  readonly countMessage: () => void;
  /** Records one trace event (and, when the runtime projects messages, the durable ledger entry). */
  readonly recordMessage: (event: AgentInteractionEvent, from: string, to: string, summary: string) => void;
  /** Runs the addressee once and returns its reply text. */
  readonly answer: (input: SocietyMemberAskAddresseeInput) => Promise<string>;
  readonly idGen: () => string;
  readonly nowIso: () => string;
  readonly clock: () => number;
}

/** One ask a member makes from its subtask. */
export interface SocietyMemberAskRequest {
  readonly kind: SocietyMemberAskKind;
  readonly askerId: string;
  readonly memberId: string;
  readonly role: string;
  readonly subtaskId: string;
  readonly objective: string;
  readonly question: string;
  readonly context: string;
  /** The asker's subtask signal: aborting it stops the wait and the addressee's turn. */
  readonly signal?: AbortSignal;
  /** Longest wait for this reply, in milliseconds. */
  readonly waitMs: number;
  /**
   * An ask made from executor code (`context.askMember`): it waits for the society's `memberApproval` before
   * anything is sent, and the time that takes comes off `waitMs`. A model member's `ask_member` call is approved by
   * its own run, so it leaves this unset.
   */
  readonly applyMemberApproval?: boolean;
}

/** The channel the runtime opens per run: `ask` from a member's tool, `deliver` from the room. */
export interface SocietyMemberAskChannel {
  ask(request: SocietyMemberAskRequest): Promise<string>;
  /** Handles a room delivery; returns false when the payload is not an ask. */
  deliver(payload: Record<string, JsonValue>, fromId: string, toId: string): boolean;
}

/** The room payload of an ask: on it, `askId` marks the delivery as a member ask. */
const ASK_INTENT = "clarify";

/** Opens the member-ask channel for one society run. */
export function createSocietyMemberAskChannel(deps: SocietyMemberAskChannelDeps): SocietyMemberAskChannel {
  const pending = new Map<string, {
    readonly request: SocietyMemberAskRequest;
    readonly controller: AbortController;
    readonly questionMessageId: string;
    settle: (outcome: { readonly reply: string } | { readonly error: string }) => void;
  }>();

  return {
    async ask(asked) {
      // An ask from executor code waits for the asker's memberApproval before anything is sent; the approver may edit it.
      const request = asked.applyMemberApproval === true ? await approveSocietyExecutorAsk(deps, asked) : asked;
      const { messagesUsed, maxMessages } = deps.messageBudget();
      if (maxMessages - messagesUsed < 2) {
        deps.onRefused?.({ reason: "messageBudget", tool: askToolName(request.kind), askerId: request.askerId, memberId: request.memberId, subtaskId: request.subtaskId, messagesUsed, maxMessages, needed: 2 });
        throw new Error(`No message budget left for ${request.memberId}'s reply: the society has used ${messagesUsed} of its termination.maxMessages (${maxMessages}), and an ask is 2 messages.`);
      }
      if (request.signal?.aborted === true) throw new Error("The subtask was stopped before the ask was sent.");
      const askId = `ask-${deps.idGen()}`;
      const controller = new AbortController();
      const onAbort = (): void => controller.abort(request.signal?.reason);
      request.signal?.addEventListener("abort", onAbort, { once: true });
      const question = createAgentMessage({
        from: { id: request.askerId },
        to: { id: request.memberId },
        intent: request.kind === "delegate" ? "delegation" : "request",
        content: request.context.length > 0 ? `${request.question}\n\nContext: ${request.context}` : request.question,
        metadata: askMetadata(deps.societyId, askId, request) as JsonObject,
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = new Promise<{ readonly reply: string } | { readonly error: string }>((resolve) => {
        pending.set(askId, { request, controller, questionMessageId: question.id, settle: resolve });
        timer = setTimeout(() => resolve({ error: `${request.memberId} did not reply within ${request.waitMs} ms.` }), request.waitMs);
        controller.signal.addEventListener("abort", () => resolve({ error: "The subtask was stopped while waiting for the reply." }), { once: true });
      });
      deps.recordMessage(createAgentInteractionEvent("agent.message.sent", { id: deps.idGen(), message: question, timestamp: deps.nowIso() }),
        request.askerId, request.memberId, `${request.kind === "delegate" ? "delegate_to_member" : "ask_member"} from ${request.askerId} in ${request.subtaskId}`);
      deps.countMessage();
      try {
        // Inside the try, so a send that throws still clears the timer and the pending entry.
        deps.send(request.askerId, request.memberId, {
          intent: ASK_INTENT,
          askId,
          kind: request.kind,
          subtaskId: request.subtaskId,
          question: request.question,
          context: request.context,
        }, request.kind === "delegate" ? "delegation" : "request");
        const settled = await outcome;
        if ("error" in settled) throw new Error(settled.error);
        return settled.reply;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        request.signal?.removeEventListener("abort", onAbort);
        controller.abort();
        pending.delete(askId);
      }
    },

    deliver(payload, fromId, toId) {
      const askId = payload["askId"];
      if (typeof askId !== "string" || payload["intent"] !== ASK_INTENT) return false;
      const entry = pending.get(askId);
      if (entry === undefined || entry.request.memberId !== toId || entry.request.askerId !== fromId) return true;
      const { request, controller } = entry;
      void deps.answer({
        kind: request.kind,
        askId,
        askerId: request.askerId,
        memberId: request.memberId,
        role: request.role,
        subtaskId: request.subtaskId,
        objective: request.objective,
        question: request.question,
        context: request.context,
        signal: controller.signal,
      }).then((reply) => {
        // A reply that arrives after the wait ended is not recorded: the asker never saw it.
        if (!pending.has(askId) || controller.signal.aborted) return;
        const message = createAgentMessage({
          from: { id: request.memberId },
          to: { id: request.askerId },
          intent: "response",
          content: reply,
          metadata: { ...askMetadata(deps.societyId, askId, request), inReplyTo: entry.questionMessageId } as JsonObject,
        });
        deps.recordMessage(createAgentInteractionEvent("agent.message.sent", { id: deps.idGen(), message, timestamp: deps.nowIso() }),
          request.memberId, request.askerId, `reply from ${request.memberId} to ${request.askerId} in ${request.subtaskId}`);
        deps.countMessage();
        entry.settle({ reply });
      }, (error: unknown) => {
        entry.settle({ error: `${request.memberId} could not reply: ${error instanceof Error ? error.message : String(error)}` });
      });
      return true;
    },
  };
}

function askMetadata(societyId: string, askId: string, request: SocietyMemberAskRequest): Record<string, JsonValue> {
  return {
    protocol: OMEGA_SOCIETY_MEMBER_ASK_PROTOCOL,
    askId,
    kind: request.kind === "delegate" ? SOCIETY_DELEGATE_TO_MEMBER_TOOL : SOCIETY_ASK_MEMBER_TOOL,
    negotiationMove: "clarify",
    societyId,
    subtaskId: request.subtaskId,
  };
}

/**
 * The member's tools for one subtask run: `ask_member`, and `delegate_to_member` when `delegate` is set.
 * `memberId` is limited to `peers`. A refused or failed ask throws, so the model gets a failed tool result
 * that says why and can carry on.
 */
export function createSocietyMemberAskTools(input: {
  readonly askerId: string;
  readonly peers: readonly SocietyMemberAskPeer[];
  readonly delegate: boolean;
  readonly maxAsks: number;
  readonly ask: (kind: SocietyMemberAskKind, peer: SocietyMemberAskPeer, text: string, context: string) => Promise<string>;
}): ToolDefinition[] {
  if (input.peers.length === 0) return [];
  let asks = 0;
  const roster = input.peers.map((peer) => `${peer.id} (${peer.role})`).join(", ");
  const run = async (kind: SocietyMemberAskKind, args: JsonObject, textKey: "question" | "task"): Promise<JsonValue> => {
    const memberId = typeof args["memberId"] === "string" ? args["memberId"] : "";
    const peer = input.peers.find((p) => p.id === memberId);
    if (peer === undefined) throw new Error(`memberId must be one of: ${input.peers.map((p) => p.id).join(", ")}.`);
    const text = typeof args[textKey] === "string" ? String(args[textKey]).trim() : "";
    if (text.length === 0) throw new Error(`${textKey} must be a non-empty string.`);
    if (asks >= input.maxAsks) throw new Error(`Ask limit reached: ${input.maxAsks} per subtask. Finish with what you have.`);
    asks += 1;
    const context = typeof args["context"] === "string" ? String(args["context"]) : "";
    const reply = await input.ask(kind, peer, text, context);
    return { memberId: peer.id, reply };
  };
  const memberIdSchema = { type: "string", enum: input.peers.map((p) => p.id), description: `The member to address: ${roster}.` };
  const tools: ToolDefinition[] = [{
    name: SOCIETY_ASK_MEMBER_TOOL,
    description: `Ask another member of your society a question while you work, and get their answer back. Members: ${roster}.`,
    inputSchema: {
      type: "object",
      properties: {
        memberId: memberIdSchema,
        question: { type: "string", description: "The question, complete enough to answer on its own." },
        context: { type: "string", description: "What you are doing and what you already know, so they can answer well." },
      },
      required: ["memberId", "question"],
      additionalProperties: false,
    },
    annotations: { risk: "low", idempotent: false },
    execute: (args) => run("ask", args, "question"),
  }];
  if (input.delegate) {
    tools.push({
      name: SOCIETY_DELEGATE_TO_MEMBER_TOOL,
      description: `Hand another member of your society a piece of your work; they do it and return the result. Members: ${roster}.`,
      inputSchema: {
        type: "object",
        properties: {
          memberId: memberIdSchema,
          task: { type: "string", description: "The piece of work, complete enough to do on its own." },
          context: { type: "string", description: "What the work is for and what you already know." },
        },
        required: ["memberId", "task"],
        additionalProperties: false,
      },
      annotations: { risk: "low", idempotent: false },
      execute: (args) => run("delegate", args, "task"),
    });
  }
  return tools;
}

/** The sentence added to a member's instructions when it has the tools. */
export function societyMemberAskInstruction(peers: readonly SocietyMemberAskPeer[], delegate: boolean): string {
  if (peers.length === 0) return "";
  const roster = peers.map((peer) => `${peer.id} (${peer.role})`).join(", ");
  return delegate
    ? `If you need information or a piece of work from another member (${roster}), call ask_member or delegate_to_member; their answer comes back as the tool result.`
    : `If you need information or a check from another member (${roster}), call ask_member; their answer comes back as the tool result.`;
}

/** Instructions of the addressee's turn. */
export function societyMemberAskAddresseeInstructions(input: Pick<SocietyMemberAskAddresseeInput, "kind" | "askerId" | "memberId" | "role" | "subtaskId" | "objective">): string {
  const intro = `You are agent ${input.memberId}, the ${input.role} of this society. Member ${input.askerId} is working on subtask ${input.subtaskId}: ${textStart(input.objective, 200)}.`;
  return input.kind === "delegate"
    ? `${intro} ${input.askerId} hands you a piece of that work. Do it and reply with the result only.`
    : `${intro} ${input.askerId} asks you a question. Answer it directly from your expertise and your work in this society; say plainly what you do not know.`;
}

/** Input of the addressee's turn: the question or task, the asker's context and the addressee's own finished work. */
export function societyMemberAskAddresseeInput(input: Pick<SocietyMemberAskAddresseeInput, "kind" | "askerId" | "question" | "context">, ownWork: string): string {
  return [
    `${input.kind === "delegate" ? "TASK" : "QUESTION"} FROM ${input.askerId}:\n${input.question}`,
    input.context.length > 0 ? `CONTEXT FROM ${input.askerId}:\n${input.context}` : "",
    ownWork.length > 0 ? `YOUR FINISHED WORK IN THIS SOCIETY:\n${ownWork}` : "",
  ].filter((part) => part.length > 0).join("\n\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Asking from a member run by a `workerExecutor` (`SocietyWorkerExecutorContext.askMember`), and the member's note.
// ---------------------------------------------------------------------------------------------------------------

/** What an ask from an executor member resolves with: the addressee and its reply (the `ask_member` tool result). */
export interface SocietyMemberAskReply {
  readonly memberId: string;
  readonly reply: string;
}

/**
 * `SocietyWorkerExecutorContext.askMember` and `delegateToMember`: asks another member while this member works,
 * under the bounds of the `ask_member` tool. It rejects, saying why, when `memberId` is not another member, the
 * question is empty, the ask limit or the message budget is reached, the wait ends or the subtask stops.
 */
export type SocietyExecutorAskMember = (memberId: string, question: string, context?: string) => Promise<SocietyMemberAskReply>;

/**
 * The asking part of what a member's `workerExecutor` receives (`SocietyWorkerExecutorContext`). With `askMember`
 * on and a member it can answer with, `askMember` and `askMemberPeers` are set; otherwise `askMemberUnavailable`
 * says why the member cannot ask.
 */
export interface SocietyExecutorAskContext {
  /**
   * Asks another member a question, as the `ask_member` tool does for a member run from `workerProvider`: the
   * question goes through the society's agent room, the addressee runs once with it (no tools, a `workerProvider`
   * turn that also sees the addressee's finished lanes), and the promise resolves with `{ memberId, reply }`. At
   * most `askMember.maxAsksPerSubtask` asks (with `delegateToMember`) per subtask run; the wait is
   * `askMember.replyTimeoutMs` capped by the subtask's remaining time; each exchange is 2 messages against
   * `termination.maxMessages` and 2 `agent.message.sent` events linked by `askId` (and 2 durable ledger messages
   * with `durableDispatch`). It runs under the asking member's `memberApproval`, as a model member's `ask_member`
   * call does: when those settings require approval for it (`approvalRiskThreshold: "low"`, or `approvalRequired`
   * naming the call), their `approveTool` decides before anything is sent or the addressee runs. A refusal rejects
   * with the decision's `reason` (`Tool approval was rejected.` when it gives none, and `Tool approval is required,
   * but no approval handler is configured.` without an `approveTool`). An `approveTool` that throws or rejects is a
   * refusal too, `Tool approval failed: <message>` with the thrown error's message only, and so is one that returns
   * no decision (anything but an object whose `approved` is `true` or `false`): `Tool approval failed: the approval
   * handler returned no decision.` (On a model member's own `ask_member` call, a throw fails that member's run
   * instead.) A refusal is recorded as an `agent.society.decision` event of type `society-ask-member-refused` with
   * `reason: "approval"`, and does not count toward `maxAsksPerSubtask`. An executor runtime that gates the `ask_member` tool ({@link createSocietyExecutorAskTools})
   * with its own settings asks there too. Set only when `askMember` is on, the run is not a debate, the society
   * has another member and a `workerProvider` to answer with.
   */
  readonly askMember?: SocietyExecutorAskMember;
  /** With `askMember: { delegate: true }`: hands another member a piece of the work, as `delegate_to_member` does. */
  readonly delegateToMember?: SocietyExecutorAskMember;
  /** The members `askMember` may address (every other member, with its role). Set with `askMember`. */
  readonly askMemberPeers?: readonly SocietyMemberAskPeer[];
  /**
   * Why this member cannot ask in this run, when `askMember` is unset, such as `askMember is off`. An executor
   * puts it in its member's instructions with {@link societyExecutorAskNote}.
   */
  readonly askMemberUnavailable?: string;
}

/** The start of the one line a member is given when it cannot ask other members in this run. */
export const SOCIETY_CANNOT_ASK_NOTE_PREFIX = "You cannot ask other members in this run:" as const;

/** `You cannot ask other members in this run: <why>.` */
export function societyCannotAskNote(why: string): string {
  return `${SOCIETY_CANNOT_ASK_NOTE_PREFIX} ${why.replace(/\.+$/u, "")}.`;
}

/** Why the members of a run cannot ask each other, or undefined when they can. */
export function societyAskUnavailableReason(input: {
  readonly enabled: boolean;
  readonly debate: boolean;
  readonly peers: number;
  readonly workerProvider: boolean;
}): string | undefined {
  if (!input.enabled) return "askMember is off";
  if (input.debate) return "members do not ask each other during a debate";
  if (input.peers === 0) return "you are the only member of this society";
  if (!input.workerProvider) return "the society has no workerProvider to answer a question";
  return undefined;
}

/**
 * The executor member's `askMember` and `delegateToMember` over the run's ask channel: one ask limit for both,
 * `memberId` limited to `peers`, a non-empty question.
 */
export function createSocietyExecutorAsk(input: {
  readonly peers: readonly SocietyMemberAskPeer[];
  readonly maxAsks: number;
  readonly ask: (kind: SocietyMemberAskKind, peer: SocietyMemberAskPeer, question: string, context: string) => Promise<string>;
}): { readonly askMember: SocietyExecutorAskMember; readonly delegateToMember: SocietyExecutorAskMember } {
  let asks = 0;
  const run = (kind: SocietyMemberAskKind): SocietyExecutorAskMember => async (memberId, question, context = "") => {
    const peer = input.peers.find((p) => p.id === memberId);
    if (peer === undefined) throw new Error(`memberId must be one of: ${input.peers.map((p) => p.id).join(", ")}.`);
    const text = typeof question === "string" ? question.trim() : "";
    if (text.length === 0) throw new Error(`${kind === "delegate" ? "task" : "question"} must be a non-empty string.`);
    if (asks >= input.maxAsks) throw new Error(`Ask limit reached: ${input.maxAsks} per subtask. Finish with what you have.`);
    asks += 1;
    try {
      return { memberId: peer.id, reply: await input.ask(kind, peer, text, typeof context === "string" ? context : "") };
    } catch (error) {
      if (error instanceof SocietyAskApprovalRefusedError) asks -= 1; // the asker's approval refused it: nothing was sent
      throw error;
    }
  };
  return { askMember: run("ask"), delegateToMember: run("delegate") };
}

/**
 * The ask tools an executor offers its member, built on `context.askMember`: `ask_member` and, with
 * `context.delegateToMember`, `delegate_to_member`, with the names, input schemas and `{ memberId, reply }`
 * results of the tools a model member gets. The bounds are the callback's. Empty when `context.askMember` is unset.
 */
export function createSocietyExecutorAskTools(context: SocietyExecutorAskContext): ToolDefinition[] {
  const { askMember, delegateToMember, askMemberPeers } = context;
  if (askMember === undefined || askMemberPeers === undefined) return [];
  return createSocietyMemberAskTools({
    askerId: "",
    peers: askMemberPeers,
    delegate: delegateToMember !== undefined,
    // The callback counts the asks; the tools do not count them a second time.
    maxAsks: Number.MAX_SAFE_INTEGER,
    ask: async (kind, peer, text, extra) => (await (kind === "delegate" && delegateToMember !== undefined ? delegateToMember : askMember)(peer.id, text, extra)).reply,
  });
}

/**
 * The one line an executor puts in its member's instructions about asking. When the executor offers the member
 * the tools from {@link createSocietyExecutorAskTools} (`offered: true`), it is the instruction a model member
 * gets; otherwise it is `You cannot ask other members in this run: <why>.`, with the runtime's reason
 * (`context.askMemberUnavailable`) or, when the runtime offered `askMember` and the executor does not pass it on,
 * `notOfferedWhy`.
 */
export function societyExecutorAskNote(
  context: SocietyExecutorAskContext,
  offered: boolean,
  notOfferedWhy = "this member's executor does not offer the ask_member tool",
): string {
  if (offered && context.askMember !== undefined && context.askMemberPeers !== undefined && context.askMemberPeers.length > 0) {
    return societyMemberAskInstruction(context.askMemberPeers, context.delegateToMember !== undefined);
  }
  return societyCannotAskNote(context.askMemberUnavailable ?? notOfferedWhy);
}

// ---------------------------------------------------------------------------------------------------------------
// Asks refused before they are sent, and the asker's approval of an ask made from executor code.
// ---------------------------------------------------------------------------------------------------------------

/**
 * An ask refused before anything was sent, as recorded on an `agent.society.decision` event of type
 * `society-ask-member-refused`: `approval` when the asker's `memberApproval` refused an executor's ask (`refusal`
 * is the error the asker got), `messageBudget` when `termination.maxMessages` had no room for the question and
 * the reply.
 */
export type SocietyMemberAskRefusal = {
  readonly tool: typeof SOCIETY_ASK_MEMBER_TOOL | typeof SOCIETY_DELEGATE_TO_MEMBER_TOOL;
  readonly askerId: string;
  readonly memberId: string;
  readonly subtaskId: string;
} & (
  | { readonly reason: "approval"; readonly refusal: string }
  | { readonly reason: "messageBudget"; readonly messagesUsed: number; readonly maxMessages: number; readonly needed: number }
);

function askToolName(kind: SocietyMemberAskKind): typeof SOCIETY_ASK_MEMBER_TOOL | typeof SOCIETY_DELEGATE_TO_MEMBER_TOOL {
  return kind === "delegate" ? SOCIETY_DELEGATE_TO_MEMBER_TOOL : SOCIETY_ASK_MEMBER_TOOL;
}

/** The rejection of an ask its approval refused; such an ask was never sent, so it does not count toward the limit. */
class SocietyAskApprovalRefusedError extends Error {}

/**
 * The asking member's `memberApproval` applied to an ask from executor code (`context.askMember`,
 * `context.delegateToMember`) before anything is sent, the way the runtime applies it to a model member's
 * `ask_member` call. The ask tools are `risk: "low"`, so it asks only at `approvalRiskThreshold: "low"` or when
 * `approvalRequired` names the call; `approveTool` then gets the call as the tool would make it, and the ask waits
 * for the decision (an abort of the subtask ends the wait). An approval that edits `question` (or `task`) or
 * `context` sends the edit. A refusal, no `approveTool`, an `approveTool` that throws or returns no decision
 * ({@link decideSocietyAskApproval}) or an edit that changes `memberId` or empties the question is recorded
 * (`onRefused`, reason `approval`) and rejects with the refusal. With fewer than 2 messages left nobody is asked: the budget check refuses the ask.
 */
async function approveSocietyExecutorAsk(deps: SocietyMemberAskChannelDeps, request: SocietyMemberAskRequest): Promise<SocietyMemberAskRequest> {
  const approval = deps.memberApproval;
  const budget = deps.messageBudget();
  if (approval === undefined || budget.maxMessages - budget.messagesUsed < 2) return request;
  const startedAt = deps.clock();
  const toolName = askToolName(request.kind);
  const textKey = request.kind === "delegate" ? "task" : "question";
  const peers = deps.peersOf?.(request.askerId) ?? [{ id: request.memberId, role: request.role }];
  const tool = createSocietyMemberAskTools({ askerId: request.askerId, peers, delegate: request.kind === "delegate", maxAsks: 1, ask: async () => "" })
    .find((candidate) => candidate.name === toolName);
  const call: ToolCall = { id: `ask-approval-${deps.idGen()}`, name: toolName, arguments: { memberId: request.memberId, [textKey]: request.question, context: request.context } };
  const threshold = ownField(approval, "approvalRiskThreshold");
  const approvalRequired = threshold === "low" ? undefined : ownField(approval, "approvalRequired");
  const reason = (threshold === "low" ? "Tool risk is low; approval threshold is low." : undefined)
    ?? (approvalRequired === undefined || approvalRequired === null ? undefined : capturedApply(approvalRequired, approval, [tool, call]));
  if (reason === undefined) return request;
  const approvalRequest: ToolApprovalRequest = {
    id: `approval-${deps.idGen()}`, toolName, callId: call.id, arguments: structuredClone(call.arguments), reason, risk: "low",
    ...(tool !== undefined && ownField(tool, "annotations") !== undefined ? { annotations: ownField(tool, "annotations")! } : {}),
  };
  const runtimeContext: RuntimeContext = {
    runId: `${deps.societyId}:${request.subtaskId}:${request.askerId}`, traceId: deps.societyId, sessionId: deps.societyId,
    agent: { id: request.askerId, name: request.askerId, instructions: "", model: "" },
    metadata: { societyId: deps.societyId, subtaskId: request.subtaskId, askerId: request.askerId, memberId: request.memberId },
  };
  const approveTool = ownField(approval, "approveTool");
  const { decision, approved } = typeof approveTool !== "function"
    ? { approved: false, decision: { approved: false, reason: "Tool approval is required, but no approval handler is configured." } as ToolApprovalDecision }
    : await untilAborted(decideSocietyAskApproval(approveTool, approvalRequest, runtimeContext, approval), request.signal);
  const edit = ownField(decision, "arguments");
  const validEdit = edit !== null && typeof edit === "object" && !Array.isArray(edit);
  const editedText = validEdit ? ownField(edit, textKey) : undefined;
  const text = edit === undefined ? request.question : typeof editedText === "string" ? editedText.trim() : "";
  if (approved && (edit === undefined || (validEdit && ownField(edit, "memberId") === request.memberId && text.length > 0))) {
    const editedContext = validEdit ? ownField(edit, "context") : undefined;
    const context = typeof editedContext === "string" ? editedContext : request.context;
    return { ...request, question: text, context, waitMs: Math.max(1, request.waitMs - (deps.clock() - startedAt)) };
  }
  const decisionReason = ownField(decision, "reason");
  const refusal = approved ? `The approval changed the ask's memberId or left its ${textKey} empty.` : typeof decisionReason === "string" ? decisionReason : "Tool approval was rejected.";
  deps.onRefused?.({ reason: "approval", tool: toolName, askerId: request.askerId, memberId: request.memberId, subtaskId: request.subtaskId, refusal });
  throw new SocietyAskApprovalRefusedError(refusal);
}

/**
 * Calls the asker's `approveTool` for an executor's ask. One that throws or rejects refuses the ask, as a denial does:
 * the refusal is `Tool approval failed: <message>`, with the thrown error's message only, never
 * its stack, the error itself or any other value it carries. One that returns no decision, anything but an object whose
 * `approved` is `true` or `false` (`ToolApprovalDecision`), refuses it too, with
 * `Tool approval failed: the approval handler returned no decision.`
 */
async function decideSocietyAskApproval(
  approveTool: NonNullable<SocietyMemberApproval["approveTool"]>, request: ToolApprovalRequest, context: RuntimeContext,
  approval: SocietyMemberApproval,
): Promise<{ readonly decision: ToolApprovalDecision; readonly approved: boolean }> {
  try {
    const decision: unknown = await capturedApply(approveTool, approval, [request, context]);
    // Snapshot the own approval once: validating then re-reading a class getter could change the decision.
    const approved = typeof decision === "object" && decision !== null && !Array.isArray(decision)
      ? ownField(decision, "approved") : undefined;
    if (isToolApprovalDecision(decision, approved)) return { decision, approved: approved === true };
  } catch (error) {
    const message = error instanceof Error && typeof error.message === "string" ? error.message : "";
    return { approved: false, decision: { approved: false, reason: `Tool approval failed: ${message.length > 0 ? message : "the approval handler threw without an error message."}` } };
  }
  return { approved: false, decision: { approved: false, reason: "Tool approval failed: the approval handler returned no decision." } };
}

/** An allow or a deny, using the already captured own `approved` rather than reading it a second time. */
function isToolApprovalDecision(value: unknown, approved: unknown): value is ToolApprovalDecision {
  return typeof value === "object" && value !== null && !Array.isArray(value) && (approved === true || approved === false);
}

/** Waits for `decision`; an abort of `signal` ends the wait with the error an aborted ask gives. */
function untilAborted<T>(decision: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return decision;
  if (signal.aborted) return Promise.reject(new Error("The subtask was stopped before the ask was sent."));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error("The subtask was stopped before the ask was sent."));
    signal.addEventListener("abort", onAbort, { once: true });
    decision.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

// Type-only: society-runtime.ts imports this module's values, and this module needs only its approval type.
import type { SocietyMemberApproval } from "./society-runtime.js";

// Imported here, after the cited declarations above, so their line numbers stay put.
import { NO_TOOLS_MEMBER_INSTRUCTION } from "./society-goal-planner.js";

/**
 * The tools `askMember` adds (`ask_member`, `delegate_to_member`). They ask another member, which runs nothing, so a
 * successful call is not evidence that the asker ran something: the execution-claim check leaves them out.
 */
export const SOCIETY_MEMBER_ASK_TOOL_NAMES: ReadonlySet<string> = new Set([SOCIETY_ASK_MEMBER_TOOL, SOCIETY_DELEGATE_TO_MEMBER_TOOL]);

/** What a member that is a model with no tools of its own is told when it is offered the ask tools. */
export const SOCIETY_ASK_ONLY_MEMBER_INSTRUCTION =
  "You can ask other members, but you have no tools that act: you cannot run code, commands, queries or benchmarks, " +
  "and cannot open files or the web. Never report a result as if you had run or measured something; give estimates as estimates.";

/**
 * A member's instructions when it is offered the ask tools: the no-tools sentence becomes
 * {@link SOCIETY_ASK_ONLY_MEMBER_INSTRUCTION}, since the member does hold tools, just none that act.
 */
export function societyAskingMemberSeatInstruction(instructions: string): string {
  return instructions.replace(NO_TOOLS_MEMBER_INSTRUCTION, SOCIETY_ASK_ONLY_MEMBER_INSTRUCTION);
}
import { textStart } from "./society-text-cut.js";
