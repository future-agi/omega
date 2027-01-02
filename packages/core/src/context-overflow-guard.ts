import { approvalFollowUpsOf } from "./approval-follow-up.js";
import { replayedReasoningChars, withoutChatCompletionsReasoning } from "./chat-completions-reasoning.js";
import { viewCommandOutput } from "./command-output-view.js";
import { estimateContextTokens, estimateMessageTokens, estimatePromptOverheadTokens } from "./context-budget.js";
import { answeredCall, beginningOf, describeToolAction, droppedActionsDigest, recordedResult, workedThrough } from "./context-dropped-digest.js";
import { carriesFinishedCalls, onlyReads } from "./context-dropped-digest.js";
import { contextOverflowRejection } from "./context-overflow-rejection.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import type { ModelLimits } from "./model-registry/capabilities.js";
import { OMEGA_STABLE_CACHE_BREAKPOINT_KEY, sendableMessage } from "./prompt-cache.js";
import type { Message, ToolCall } from "./types.js";
import { estimateRequestBodyBytes, messageBodyBytes, ModelRequestTooLargeError, requestLimitRefusal, type RequestLimitCause } from "./request-size-limit.js";

/**
 * Keeps each model request of a run inside the model's context window.
 *
 * Without a context manager nothing else does: the lean harness profile sends every message of the run on every turn.
 * On a LAB rollout (2026-10-19) a lean GLM-5 audit phase re-read eight source documents and a 127,057-character
 * document.xml, reached 202,687 input tokens, and its next request was refused for its length ("The input (202767
 * tokens) is longer than the model's context length (202752 tokens)."). The phase failed after 604 s, and its seven
 * edits to the deliverable were never rendered.
 *
 * The guard acts only on a window it knows: the route's declared `limits` (`inputTokens`, else `contextTokens`), or the
 * window a provider stated when it refused a request of this run (context-overflow-rejection.ts). With neither it
 * changes nothing, and until it first cuts, a request that fits is sent exactly as built, so the provider's prefix
 * cache is untouched.
 *
 * A request over the budget (the window, less room for the answer when the window counts output too) is cut to
 * REFILL_FRACTION of the budget, oldest first, in two steps:
 *   1. tool results become one-line receipts that name the call, its outcome and its size;
 *   2. if that is not enough, whole turns are dropped and a digest of their actions takes their place
 *      (context-dropped-digest.ts, built from the messages as they were).
 * Only the run's own work is cut: the messages the run added to its transcript after its input, which the runtime
 * names with each request (`run`). The system prompt, the history and the input are never cut, nor anything from the
 * newest assistant turn on, whose results the model has not read yet: nothing is cut until a request holds two of the
 * run's turns, so a fresh run's first two requests go as built. Only where that newest turn cannot fit by itself, one
 * long file or many results at once, its results keep just their beginning and their end. What a cut removed stays removed on later turns, as the
 * same messages, so the request's prefix changes only when the guard cuts again. The guard knows the run's messages by
 * the transcript's own message objects and their order, never by tool call id: a route that omits call ids gets the
 * same id for every call.
 *
 * Token counts are chars/4 estimates (context-budget.ts) scaled by what the provider counted for the last request,
 * never by less than 1: on that GLM-5 run the provider counted about 10% more tokens than chars/4.
 * The tools of a request count in full until the provider counts a request below its estimate. A route can leave tools
 * out (a chat names most of its tools only when they are searched for), so from then on they count as what its count
 * left for them beside the messages.
 */
export class ContextOverflowGuard {
  /** Windows providers stated when they refused a request of this run, by provider id. */
  private readonly learned = new Map<string, number>();
  /** Provider-counted tokens per estimated token, from the last request the provider counted. */
  private factor = 1;
  /** The share of the tools' estimate that the provider counted, from the last request it counted: less than 1 when the route left tools out. */
  private toolShare = 1;
  /** The estimate of the request `fit` returned last, the one sent: its messages, and all its tools. */
  private lastEstimate: SentEstimate | undefined;
  /** The run's own messages, numbered in transcript order the first time a request names them. */
  private readonly ordinals = new WeakMap<Message, number>();
  private nextOrdinal = 0;
  /** The receipt sent in place of each cut tool result, by the result's number: every later request sends the same one. */
  private readonly receipts = new Map<number, Message>();
  /** Older assistant messages whose replayed Chat Completions reasoning was stripped to fit the window. */
  private readonly strippedReasoning = new Map<number, Message>();
  /** The results of a turn that was too long for the window by itself, with their beginning and their end, by the result's number. */
  private readonly shortened = new Map<number, Message>();
  /** The number of the last message the drop step removed, and the digest that stands in for the dropped turns. */
  private dropThrough: number | undefined;
  private dropDigest: Message | undefined;
  /** The numbers of the messages that stay although the turns around them were dropped: results that the run still works through, with their calls. */
  private readonly kept = new Set<number>();
  /** Set while a request is cut that is sent once more only when it is within the budget. */
  private mustFit = false;
  /** What the finished steps in the digest may take, in tokens. */
  private dropRoom = 0;
  private droppedTotal = 0;
  /** Request-body limits learned from a 413 of this run, and windows learned from a context-length refusal that states none, by provider id. */
  private readonly learnedBytes = new Map<string, number>();
  private readonly learnedUnstated = new Map<string, number>();
  /** The estimated body bytes of the request `fit` returned last, when the guard measured it. */
  private lastBytes: number | undefined;
  /** The last size refusal that stated no limit, and what the guard knew of the refused request. */
  private lastRefusal: (ReturnType<typeof requestLimitRefusal> & {
    readonly providerId: string; readonly bytes: number; readonly tokens: number; readonly declaredBytes?: number; readonly limits: ModelLimits | undefined;
  }) | undefined;

  /** Cache-safe cuts: receipts go newest-eligible-first and the last message before the first one cut is named stable. */
  private readonly cacheSafe: boolean;
  /** The share of the budget a cut takes the request down to. */
  private readonly refillFraction: number;
  /** Proactive wire-size cap in JSON bytes (prevents HTTP 413 on reverse proxies and container OOM on long runs). */
  private readonly maxRequestBytes: number | undefined;
  /** Default byte cap applied only when the provider declares no context window or byte limit. */
  private readonly defaultUndeclaredWindowBytes: number | undefined;

  /**
   * `cacheSafe`: cut newest-eligible-first and name the stable message (see {@link ContextOverflowFit.stableMessage}).
   * `refillFraction`: a cut refills to this share of the budget; default 0.75, validated to (0, 0.95].
   * `maxRequestBytes`: proactive serialized payload ceiling in bytes (default 5 MiB; pass `0` or `Infinity` to disable).
   * `defaultUndeclaredWindowBytes`: fallback wire byte budget for long runs on providers with no declared window.
   */
  constructor(options: {
    readonly cacheSafe?: boolean;
    readonly refillFraction?: number;
    readonly maxRequestBytes?: number;
    readonly defaultUndeclaredWindowBytes?: number;
  } = {}) {
    this.cacheSafe = options.cacheSafe === true;
    this.refillFraction = options.refillFraction === undefined ? REFILL_FRACTION : checkRefillFraction(options.refillFraction);
    this.maxRequestBytes = options.maxRequestBytes === undefined
      ? DEFAULT_MAX_REQUEST_BYTES
      : normalizeMaxRequestBytes(options.maxRequestBytes);
    this.defaultUndeclaredWindowBytes = options.defaultUndeclaredWindowBytes === undefined
      ? undefined
      : normalizeMaxRequestBytes(options.defaultUndeclaredWindowBytes);
  }

  /** The messages to send for `request`: its own array when nothing needs cutting. */
  fit(request: ContextOverflowRequest): ContextOverflowFit {
    try {
      return this.cut(request);
    } catch { try { this.register(request.run); return this.cut({ ...request, messages: request.messages.flatMap((message) => { const sent = sendableMessage(message); if (sent !== undefined) this.carry(message, sent); return sent ?? []; }) }); } catch { /* A tool that does not serialize: see below. */ }
      // A content part that does not serialize: what can be read of it was measured, cut and sent. Still not to be measured: sent as built.
      this.lastEstimate = undefined;
      this.lastBytes = undefined;
      return { messages: request.messages };
    }
  }

  private cut(request: ContextOverflowRequest): ContextOverflowFit {
    const whole = request.messages;
    const window = this.window(request.providerId, request.limits, request.minOutputHeadroomTokens);
    const limitBytes = this.byteLimit(request.providerId, request.limitBytes);
    const undeclaredByteLimit = window === undefined && limitBytes === undefined ? this.defaultUndeclaredWindowBytes : undefined;
    const baseByteLimit = limitBytes !== undefined && this.maxRequestBytes !== undefined
      ? Math.min(limitBytes, this.maxRequestBytes)
      : limitBytes ?? this.maxRequestBytes;
    const undeclaredMaxMessages = window === undefined && limitBytes === undefined && undeclaredByteLimit !== undefined
      ? DEFAULT_UNDECLARED_MAX_MESSAGES
      : undefined;
    const effectiveByteLimit = baseByteLimit !== undefined && undeclaredByteLimit !== undefined
      ? Math.min(baseByteLimit, undeclaredByteLimit)
      : baseByteLimit ?? undeclaredByteLimit;
    const hasPriorCuts = this.receipts.size > 0 || this.shortened.size > 0 || this.strippedReasoning.size > 0 || this.dropThrough !== undefined;
    if (window === undefined && limitBytes === undefined && !hasPriorCuts) {
      const fitsMessages = undeclaredMaxMessages === undefined || whole.length <= undeclaredMaxMessages;
      if (fitsMessages && (effectiveByteLimit === undefined || estimateWireBytes(whole, request.tools) <= effectiveByteLimit)) {
        // No window or body limit is known, message count & wire payload fit, and nothing was cut: the request goes as built.
        // It is measured all the same: when a later one is refused, the count of this one says what the tools take.
        this.lastEstimate = sentEstimate(whole, request.tools);
        this.lastBytes = undefined;
        return { messages: whole };
      }
    }
    this.register(request.run);
    const allTools = estimatePromptOverheadTokens({ tools: request.tools });
    const overhead = this.countedTools(allTools);
    const short = this.shortResults(whole, overhead, window);
    const original = short.messages;
    const span = this.span(original);
    // What earlier turns cut is cut again, as the same messages.
    const receipts = new Map<number, Message>();
    const stripped = new Map<number, Message>();
    for (let i = span.start; i < span.end; i += 1) {
      const ordinal = this.ordinals.get(original[i]!) ?? -1;
      const receipt = this.receipts.get(ordinal);
      if (receipt !== undefined) receipts.set(i, receipt);
      const strippedMsg = this.strippedReasoning.get(ordinal);
      if (strippedMsg !== undefined) stripped.set(i, strippedMsg);
    }
    let dropEnd = this.dropEnd(original, span);
    let messages = this.assemble(original, span, dropEnd, receipts, stripped);
    let raw = estimateContextTokens(messages) + overhead;
    let wireBytes = effectiveByteLimit === undefined ? 0 : (limitBytes !== undefined ? estimateRequestBodyBytes(messages, request.tools) : estimateWireBytes(messages, request.tools));
    const overTokens = window !== undefined && this.tokens(raw) > window.budget;
    const overBytes = effectiveByteLimit !== undefined && wireBytes > effectiveByteLimit;
    const overMessages = undeclaredMaxMessages !== undefined && messages.length > undeclaredMaxMessages;
    if (!overTokens && !overBytes && !overMessages) {
      this.lastEstimate = { messages: raw - overhead, tools: allTools };
      this.lastBytes = limitBytes !== undefined ? wireBytes : estimateRequestBodyBytes(messages, request.tools);
      if (short.count === 0 || window === undefined) return { messages };
      return {
        messages,
        removedToolCallIds: short.reads,
        trim: {
          limitTokens: window.tokens,
          limitSource: window.source,
          budgetTokens: window.budget,
          estimatedTokens: this.tokens(raw + short.saved),
          estimatedTokensAfter: this.tokens(raw),
          receipted: short.count,
          receiptedTotal: this.receipts.size + this.shortened.size,
          dropped: 0,
          droppedTotal: this.droppedTotal,
          fits: true,
          ...(window.source === "provider_refusal" ? { cause: "context_length" as const } : {})
        }
      };
    }

    const before = this.tokens(raw + short.saved);
    const bytesBefore = wireBytes;
    let remainingMessages = messages.length;
    // What no cut touches, the system prompt, the conversation, the tools and the newest step, can be more than that share
    // by itself in a small window: then every step would go each time. So the steps keep a third of the room beside it.
    // Not after a refusal without a number: how much is too much is not known then, and there is one try.
    const untouchedTokens = this.tokens(overhead + estimateContextTokens([...original.slice(0, span.start), ...original.slice(span.end)]));
    const least = !overTokens || window!.source === "provider_refusal" ? 0 : untouchedTokens + (window!.budget - untouchedTokens) / 3;
    const tokenTarget = overTokens ? Math.floor(Math.max(window!.budget * this.refillFraction, least)) : undefined;
    const byteTarget = overBytes ? Math.floor(effectiveByteLimit! * this.refillFraction) : undefined;
    const messageTarget = overMessages ? Math.floor(undeclaredMaxMessages! * this.refillFraction) : undefined;
    const budget = Math.min(window === undefined ? Infinity : window.budget / this.factor, (effectiveByteLimit ?? Infinity) / 4);
    const stepsRoom = Math.max(0, budget - untouchedTokens / this.factor);
    // The finished steps take an eighth of it in the note, or what about forty names need, and only what the cut leaves free.
    const share = Math.max(stepsRoom / 8, Math.min(stepsRoom / 3, NAMES_TOKENS));
    // After a refusal nobody knows how much is too much: there the note counts before it is written.
    const noted = this.mustFit ? share : 0;
    const needsSizeTrim = (): boolean =>
      (tokenTarget !== undefined && this.tokens(raw + noted) > tokenTarget) ||
      (byteTarget !== undefined && wireBytes + noted * 4 > byteTarget);
    const needsTrim = (): boolean =>
      needsSizeTrim() ||
      (messageTarget !== undefined && remainingMessages > messageTarget);
    const removed: string[] = [...short.reads];
    let strippedCount = 0;
    let receipted = short.count;
    const msgBytes = (m: Message): number => limitBytes !== undefined ? messageBodyBytes(m) : messageWireBytes(m);
    let firstCut: number | undefined;
    // What the run still works through goes last: a list of customers is worth more than the letters that were written from it.
    const sources = this.sources(whole, span, stepsRoom / 4);
    const leave = (i: number): void => {
      const message = original[i]!;
      const sent = stripped.get(i) ?? message;
      raw -= estimateMessageTokens(sent);
      if (byteTarget !== undefined) wireBytes -= msgBytes(sent);
      if (message.role === "tool" && message.toolCallId !== undefined) removed.push(message.toolCallId);
      this.kept.delete(this.ordinals.get(message) ?? -1);
      remainingMessages -= 1;
    };
    let dropped = 0;
    for (let i = span.start; i < dropEnd; i += 1) if (this.stays(original[i]!) && !sources.has(i)) { leave(i); dropped += 1; }
    for (let i = dropEnd; i < span.end && needsSizeTrim(); i += 1) {
      const message = original[i]!;
      const ordinal = this.ordinals.get(message);
      if (ordinal === undefined || stripped.has(i) || replayedReasoningChars(message) <= 0) continue;
      const cleaned = withoutChatCompletionsReasoning(message);
      if (cleaned === message) continue;
      raw -= estimateMessageTokens(message) - estimateMessageTokens(cleaned);
      if (byteTarget !== undefined) wireBytes -= msgBytes(message) - msgBytes(cleaned);
      stripped.set(i, cleaned);
      this.strippedReasoning.set(ordinal, cleaned);
      strippedCount += 1;
      firstCut = firstCut === undefined ? i : Math.min(firstCut, i);
    }
    const receiptAt = (i: number): void => {
      const message = original[i]!;
      const ordinal = this.ordinals.get(message);
      if (ordinal === undefined || receipts.has(i) || sources.has(i) || !receiptable(message)) return;
      const receipt = receiptFor(whole[i]!, answeredCall(whole, i));
      raw -= estimateMessageTokens(message) - estimateMessageTokens(receipt);
      if (byteTarget !== undefined) wireBytes -= msgBytes(message) - msgBytes(receipt);
      receipts.set(i, receipt);
      this.receipts.set(ordinal, receipt);
      removed.push(message.toolCallId!);
      receipted += 1;
      firstCut = firstCut === undefined ? i : Math.min(firstCut, i);
    };
    if (this.cacheSafe) for (let i = span.end - 1; i >= dropEnd && needsSizeTrim(); i -= 1) receiptAt(i);
    else for (let i = dropEnd; i < span.end && needsSizeTrim(); i += 1) receiptAt(i);
    const replaced = dropEnd > span.start ? this.dropDigest : undefined;
    // With nothing left to drop, the names in the note give way before the run does.
    const shorten = this.mustFit && replaced !== undefined && dropEnd === span.end && dropped === 0 && needsTrim();
    if (dropped > 0 || shorten || (needsTrim() && dropEnd < span.end)) {
      let end = dropEnd;
      while (end < span.end && needsTrim()) {
        const next = nextTurn(original, end, span.end);
        if (sources.has(end)) {
          for (; end < next; end += 1) this.kept.add(this.ordinals.get(original[end]!) ?? -1);
          continue;
        }
        for (let i = end; i < next; i += 1) {
          const message = original[i]!;
          const effective = receipts.get(i) ?? stripped.get(i) ?? message;
          raw -= estimateMessageTokens(effective);
          if (byteTarget !== undefined) wireBytes -= msgBytes(effective);
          if (message.role === "tool" && message.toolCallId !== undefined && !receipts.has(i)) removed.push(message.toolCallId);
        }
        remainingMessages -= next - end;
        dropped += next - end;
        end = next;
      }
      // Nothing else is left to drop: the oldest of them goes too when it does not fit beside the names, and after a refusal, when nobody knows what fits.
      const tooFull = (): boolean =>
        (window !== undefined && this.tokens(raw + share - (replaced === undefined ? 0 : estimateMessageTokens(replaced))) > window.budget) ||
        (byteTarget !== undefined && wireBytes + share * 4 - (replaced === undefined ? 0 : msgBytes(replaced)) > effectiveByteLimit!) ||
        (messageTarget !== undefined && remainingMessages > messageTarget);
      for (let i = span.start; i < end && (this.mustFit ? needsTrim() : tooFull()); i = nextTurn(original, i, end)) {
        if (!this.stays(original[i]!)) continue;
        for (let k = i; k < nextTurn(original, i, end); k += 1) leave(k);
        dropped += nextTurn(original, i, end) - i;
      }
      dropEnd = end;
      this.dropThrough = this.newestOrdinal(original, span.start, end);
      const left = whole.slice(span.start, end).filter((message) => !this.stays(message));
      // The note takes room before it names a step.
      const smallest = droppedActionsDigest(left, 0, whole);
      const more = (size: (message: Message) => number): number => (smallest === undefined ? 0 : size(smallest)) - (replaced === undefined ? 0 : size(replaced));
      const taken = raw + more(estimateMessageTokens);
      this.dropRoom = Math.max(0, Math.min(share, budget - Math.max(taken, byteTarget === undefined ? 0 : (wireBytes + more(msgBytes)) / 4)));
      // Little is free where the tools and the newest turn fill the budget (a chat in a small window). An eighth of what is kept for the answer still names the newest steps.
      if (window !== undefined && !this.mustFit) this.dropRoom = Math.max(this.dropRoom, Math.min((window.tokens - window.budget) / 8, window.tokens - this.tokens(taken)) / this.factor);
      this.dropDigest = droppedActionsDigest(left, this.dropRoom, whole);
      this.droppedTotal += dropped;
      if (this.dropThrough !== undefined) {
        for (const key of this.receipts.keys()) {
          if (key <= this.dropThrough) this.receipts.delete(key);
        }
        for (const key of this.strippedReasoning.keys()) {
          if (key <= this.dropThrough && !this.kept.has(key)) this.strippedReasoning.delete(key);
        }
        for (const key of this.shortened.keys()) {
          if (key <= this.dropThrough && !this.kept.has(key)) this.shortened.delete(key);
        }
      }
    }
    messages = this.assemble(original, span, dropEnd, receipts, stripped);
    this.lastEstimate = { messages: estimateContextTokens(messages), tools: allTools };
    const after = this.sentTokens(this.lastEstimate);
    const bytesAfter = estimateRequestBodyBytes(messages, request.tools);
    this.lastBytes = bytesAfter;
    const tooLarge = limitBytes !== undefined && bytesAfter > limitBytes
      ? new ModelRequestTooLargeError({ providerId: request.providerId, reason: "body_too_large", bytes: bytesAfter, limitBytes, tokens: after, ...(window !== undefined ? { limitTokens: window.tokens } : {}) })
      : undefined;
    if (strippedCount === 0 && receipted === 0 && dropped === 0 && !shorten) return { messages, ...(tooLarge !== undefined ? { tooLarge } : {}) };
    const wireBytesAfter = effectiveByteLimit === undefined ? 0 : (limitBytes !== undefined ? bytesAfter : estimateWireBytes(messages, request.tools));
    const fitsTokens = window === undefined || after <= window.budget;
    const fitsBytes = effectiveByteLimit === undefined || wireBytesAfter <= effectiveByteLimit;
    const stableAt = this.cacheSafe && dropped === 0 && firstCut !== undefined && firstCut > 0 ? firstCut - 1 : undefined;
    const stableMessage = stableAt === undefined ? undefined : receipts.get(stableAt) ?? stripped.get(stableAt) ?? original[stableAt];
    const cause: RequestLimitCause | undefined = (limitBytes !== undefined && overBytes) ? "body_too_large" : window?.source === "provider_refusal" ? "context_length" : undefined;
    const limitSource: ContextWindowSource = overTokens ? window!.source : "payload_bytes";
    const limitTokens = overTokens ? window!.tokens : (window?.tokens ?? (effectiveByteLimit !== undefined ? Math.ceil(effectiveByteLimit / 4) : 0));
    const budgetTokens = overTokens ? window!.budget : (window?.budget ?? (effectiveByteLimit !== undefined ? Math.ceil(effectiveByteLimit / 4) : 0));
    return {
      messages,
      ...(stableMessage !== undefined && messages.includes(stableMessage) ? { stableMessage } : {}),
      removedToolCallIds: removed,
      ...(tooLarge !== undefined ? { tooLarge } : {}),
      trim: {
        ...(window !== undefined || cause === undefined ? { limitTokens, limitSource, budgetTokens } : {}),
        estimatedTokens: before,
        estimatedTokensAfter: after,
        receipted,
        receiptedTotal: this.receipts.size + this.shortened.size,
        dropped,
        droppedTotal: this.droppedTotal,
        ...(strippedCount > 0 ? { reasoningStripped: strippedCount } : {}),
        fits: fitsTokens && fitsBytes,
        ...(cause !== undefined ? { cause } : {}),
        ...(limitBytes !== undefined ? { limitBytes, bytes: bytesBefore, bytesAfter } : {})
      }
    };
  }

  /**
   * The transcript replaced `from` with `to` in place (the same message, rewritten: a tool result whose media became a
   * note). `to` keeps `from`'s number, so its receipt, the dropped turns' end and the run's order stay as they were; a
   * fresh number would make it the run's newest message, end the dropped part early at it, and could send a tool
   * result whose call was dropped. A message the guard never numbered (history, or not yet registered) stays unnumbered
   * and is judged when a request first names it. Replace a message that recurs in the transcript with one object for
   * all its places, so the history check in `register` still sees it there.
   */
  carry(from: Message, to: Message): void {
    const ordinal = this.ordinals.get(from);
    if (ordinal !== undefined && from !== to) this.ordinals.set(to, ordinal);
  }

  /** Calibrates later estimates with the input tokens the provider counted for the request `fit` returned last. */
  observeUsage(inputTokens: number | undefined): void {
    if (inputTokens !== undefined && this.lastEstimate !== undefined) this.calibrate(inputTokens, this.lastEstimate);
  }

  /**
   * After a provider refused the request `fit` returned last. When the refusal states the model's window, the guard
   * keeps it for the provider and returns `request` (the messages as built, before `fit`) cut to fit it. Undefined when
   * the refusal states no window, nothing more can be cut, or the cut request still would not fit: the refusal stands.
   */
  refitAfterRejection(error: unknown, request: ContextOverflowRequest): ContextOverflowFit | undefined {
    const rejection = contextOverflowRejection(error);
    if (rejection === undefined) {
      const byLimit = this.refitAfterLimitRefusal(error, request);
      if (byLimit !== undefined) return byLimit;
      if (!isPayloadTooLargeOverflowError(error)) return undefined;
      let sent: number;
      try {
        sent = this.sentTokens(this.lastEstimate ?? sentEstimate(request.messages, request.tools));
      } catch {
        return undefined;
      }
      const targetLimit = Math.max(MIN_WINDOW_TOKENS, Math.floor(sent * 0.6));
      const known = this.learned.get(request.providerId);
      this.learned.set(request.providerId, known === undefined ? targetLimit : Math.min(known, targetLimit));
      const fitted = this.fit(request);
      // The cause goes along: when this one is refused too, the run ends with what was too large and not with the provider's page.
      return fitted.trim !== undefined && fitted.trim.estimatedTokensAfter < sent ? { ...fitted, trim: { ...fitted.trim, cause: "body_too_large" } } : undefined;
    }
    const known = this.learned.get(request.providerId);
    this.learned.set(request.providerId, known === undefined ? rejection.limitTokens : Math.min(known, rejection.limitTokens));
    if (rejection.inputTokens !== undefined) {
      try {
        // The refused request is the one `fit` measured last or, when it went unmeasured, the request as built.
        this.calibrate(rejection.inputTokens, this.lastEstimate ?? sentEstimate(request.messages, request.tools));
      } catch {
        // Unmeasurable: the cut below is made without calibration.
      }
    }
    const fitted = this.fit(request);
    return fitted.trim !== undefined && fitted.trim.estimatedTokensAfter <= rejection.limitTokens ? fitted : undefined;
  }

  private refitAfterLimitRefusal(error: unknown, request: ContextOverflowRequest): ContextOverflowFit | undefined {
    const refusal = requestLimitRefusal(error);
    if (refusal === undefined) return undefined;
    let bytes: number;
    let tokens: number;
    try {
      bytes = this.lastBytes ?? estimateRequestBodyBytes(request.messages, request.tools);
      tokens = this.sentTokens(this.lastEstimate ?? sentEstimate(request.messages, request.tools));
    } catch {
      return undefined;
    }
    const learned = refusal.cause === "body_too_large" ? this.learnedBytes : this.learnedUnstated;
    const limit = Math.floor((refusal.cause === "body_too_large" ? bytes : tokens) * REFUSED_SIZE_FRACTION);
    const known = learned.get(request.providerId);
    learned.set(request.providerId, known === undefined ? limit : Math.min(known, limit));
    this.lastRefusal = { ...refusal, providerId: request.providerId, bytes, tokens, ...(request.limitBytes !== undefined ? { declaredBytes: request.limitBytes } : {}), limits: request.limits };
    this.mustFit = true;
    const fitted = this.fit(request);
    this.mustFit = false;
    if (fitted.trim === undefined || fitted.tooLarge !== undefined || !fitted.trim.fits) return undefined;
    return {
      ...fitted,
      trim: { ...fitted.trim, cause: refusal.cause, bytes, bytesAfter: this.lastBytes ?? bytes, estimatedTokens: tokens, ...(refusal.status !== undefined ? { status: refusal.status } : {}) }
    };
  }

  requestTooLarge(error: unknown): ModelRequestTooLargeError | undefined {
    if (contextOverflowRejection(error) !== undefined) return undefined;
    const refusal = requestLimitRefusal(error);
    const last = this.lastRefusal;
    if (refusal === undefined || last === undefined) return undefined;
    const limitBytes = this.byteLimit(last.providerId, last.declaredBytes);
    const window = this.window(last.providerId, last.limits);
    return new ModelRequestTooLargeError({
      providerId: last.providerId,
      reason: refusal.cause,
      bytes: this.lastBytes ?? last.bytes,
      ...(limitBytes !== undefined ? { limitBytes } : {}),
      tokens: this.lastEstimate !== undefined ? this.sentTokens(this.lastEstimate) : last.tokens,
      ...(window !== undefined ? { limitTokens: window.tokens } : {}),
      ...(refusal.status !== undefined ? { status: refusal.status } : {})
    }, { cause: error });
  }

  private byteLimit(providerId: string, declared: number | undefined): number | undefined {
    const learned = this.learnedBytes.get(providerId);
    if (declared === undefined) return learned;
    return learned === undefined ? declared : Math.min(declared, learned);
  }

  private calibrate(counted: number, sent: SentEstimate): void {
    const estimated = sent.messages + sent.tools;
    if (!Number.isFinite(counted) || counted <= 0 || estimated <= 0) return;
    this.factor = Math.min(MAX_TOKEN_FACTOR, Math.max(1, counted / estimated));
    // A count at or below the messages alone says nothing about the tools: what was known of them stays.
    if (sent.tools > 0 && counted > sent.messages) this.toolShare = Math.min(1, (counted - sent.messages) / sent.tools);
  }

  /** The estimated tokens `tools` take in a request of this run: all of them, until the provider counted fewer. */
  toolTokens(tools: readonly unknown[]): number {
    return this.countedTools(estimatePromptOverheadTokens({ tools }));
  }

  /** What tools estimated at `all` tokens count as. */
  private countedTools(all: number): number {
    return Math.ceil(all * this.toolShare);
  }

  private sentTokens(sent: SentEstimate): number {
    return this.tokens(sent.messages + this.countedTools(sent.tools));
  }

  private tokens(estimate: number): number {
    return Math.ceil(estimate * this.factor);
  }

  /** The narrowest window known for the route: a refusal can narrow a declared window, never widen it. */
  /** The window this guard keeps the requests to a provider in; undefined while it knows none, and then it cuts nothing. */
  windowTokens(providerId: string, limits: ModelLimits | undefined): number | undefined {
    return this.window(providerId, limits)?.tokens;
  }

  private window(
    providerId: string,
    limits: ModelLimits | undefined,
    minOutputHeadroomTokens?: number
  ): ContextWindow | undefined {
    const reserve = (tokens: number): number => {
      const base = Math.min(limits?.outputTokens?.value ?? MAX_OUTPUT_RESERVE_TOKENS, MAX_OUTPUT_RESERVE_TOKENS, Math.floor(tokens / 4));
      if (minOutputHeadroomTokens === undefined || !Number.isFinite(minOutputHeadroomTokens) || minOutputHeadroomTokens <= base) return base;
      return Math.min(Math.floor(minOutputHeadroomTokens), Math.floor(tokens * 0.35));
    };
    const windows: ContextWindow[] = [];
    const input = declaredWindow(limits?.inputTokens);
    const context = declaredWindow(limits?.contextTokens);
    if (usableWindow(input)) {
      const inputBudget = minOutputHeadroomTokens !== undefined
        ? Math.max(MIN_WINDOW_TOKENS, input - Math.floor(minOutputHeadroomTokens / 2))
        : input;
      windows.push({ tokens: input, budget: inputBudget, source: "inputTokens" });
    }
    else if (usableWindow(context)) windows.push({ tokens: context, budget: context - reserve(context), source: "contextTokens" });
    const learned = this.learned.get(providerId);
    if (learned !== undefined && usableWindow(learned)) {
      windows.push({ tokens: learned, budget: learned - reserve(learned), source: "provider_rejection" });
    }
    const unstated = this.learnedUnstated.get(providerId);
    if (unstated !== undefined && usableWindow(unstated)) {
      windows.push({ tokens: unstated, budget: unstated - reserve(unstated), source: "provider_refusal" });
    }
    return windows.reduce<ContextWindow | undefined>((narrowest, w) => (narrowest === undefined || w.budget < narrowest.budget ? w : narrowest), undefined);
  }

  /**
   * Numbers the run's own messages not seen before. The transcript only grows between rewrites, so the order holds (a
   * message rewritten in place keeps its number through `carry`). An
   * object the transcript also holds before `start` (a history message a host hook returns again) is never the run's.
   */
  private register(run: ContextOverflowRun): void {
    const start = Math.max(0, run.start);
    let before: ReadonlySet<Message> | undefined;
    for (let i = start; i < run.transcript.length; i += 1) {
      const message = run.transcript[i]!;
      if (this.ordinals.has(message)) continue;
      before ??= new Set(run.transcript.slice(0, start));
      if (!before.has(message)) this.ordinals.set(message, this.nextOrdinal++);
    }
  }

  /** From the run's first message in `messages` up to its newest assistant turn: empty until it holds two of the run's turns. */
  private span(messages: readonly Message[]): RunSpan {
    let start = -1;
    let end = -1;
    for (let i = 0; i < messages.length; i += 1) {
      if (!this.ordinals.has(messages[i]!)) continue;
      if (start < 0) start = i;
      if (messages[i]!.role === "assistant") end = i;
    }
    return start < 0 || end < 0 ? { start: 0, end: 0 } : { start, end };
  }

  /**
   * Where the dropped turns end in `messages`: at the first of the run's messages newer than the last one dropped. The
   * dropped part is the front of the span, so a message object that recurs later (a constant a host hook returns every
   * turn) cannot stretch it.
   */
  private dropEnd(messages: readonly Message[], span: RunSpan): number {
    if (this.dropThrough === undefined) return span.start;
    let end = span.start;
    while (end < span.end && !((this.ordinals.get(messages[end]!) ?? -1) > this.dropThrough)) end += 1;
    // Never stop mid-turn on a tool result whose owning assistant turn was already dropped:
    // a rewritten tool message that lost its ordinal must not be emitted without its tool call.
    if (end > span.start) {
      while (end < span.end && messages[end]!.role === "tool") {
        end += 1;
      }
    }
    if (end > span.start) return end;
    // The request no longer holds what was dropped (the transcript was rewritten, or a context manager left it out):
    // nothing is dropped until the guard cuts again.
    this.dropThrough = undefined;
    this.dropDigest = undefined;
    this.kept.clear();
    return span.start;
  }

  /** Whether the model gets a note or a part in place of this result. */
  private isCut(message: Message): boolean {
    const ordinal = this.ordinals.get(message) ?? -1;
    return this.receipts.has(ordinal) || this.shortened.has(ordinal);
  }

  /**
   * The messages with the results of the newest turn cut where they are too long for the window by themselves. No other
   * cut touches that turn, so the run would end there. What a call that did something answered gives way before a text
   * that was read, and of those the longest first; each keeps its beginning and its end. A result that was cut once is
   * sent like that from then on.
   */
  private shortResults(
    whole: readonly Message[],
    overhead: number,
    window: ContextWindow | undefined
  ): { readonly messages: readonly Message[]; readonly count: number; readonly saved: number; readonly reads: readonly string[] } {
    const messages = this.shortened.size === 0 ? whole : whole.map((message) => this.shortened.get(this.ordinals.get(message) ?? -1) ?? message);
    const none = { messages, count: 0, saved: 0, reads: [] };
    if (window === undefined) return none;
    const { start, end } = this.span(messages);
    const untouched = overhead + estimateContextTokens([...messages.slice(0, start), ...messages.slice(end)]);
    const budget = window.budget / this.factor;
    if (untouched <= budget) return none;
    const sizes = messages.map((message, index) => (index > end && this.ordinals.has(message) && resultText(message) !== undefined ? estimateMessageTokens(message) : 0));
    const results = sizes.flatMap((size, index) => (size > 0 ? [index] : [])).sort((a, b) => sizes[a]! - sizes[b]!);
    const sum = (of: readonly number[], most = Infinity): number => of.reduce((total, index) => total + Math.min(sizes[index]!, most), 0);
    // The steps before it keep a third of the room, as after any other cut.
    const room = ((budget - untouched + sum(results)) * 2) / 3;
    const read = results.filter((index) => onlyReads(whole[index]!));
    const done = results.filter((index) => !onlyReads(whole[index]!));
    // Of many mails in one step it is enough to know how each ended. Without that the run would end here, with all of them sent.
    const beside = room - done.length * MIN_END_TOKENS;
    if (beside < read.length * MIN_SHORT_RESULT_TOKENS) return none;
    const isTight = room < results.length * MIN_SHORT_RESULT_TOKENS;
    const forRead = Math.min(sum(read), isTight ? beside : room - sum(done, MIN_RECEIPT_TOKENS));
    const groups: readonly (readonly [readonly number[], number])[] =
      forRead < read.length * MIN_SHORT_RESULT_TOKENS && !isTight ? [[results, room]] : [[done, room - forRead], [read, forRead]];
    const cut = new Map<number, Message>();
    for (const [group, ofGroup] of groups) {
      let left = ofGroup;
      for (const [place, index] of group.entries()) {
        const share = left / (group.length - place);
        left -= Math.min(sizes[index]!, share);
        const result = sizes[index]! <= share ? undefined : shortResult(whole[index]!, share);
        if (result !== undefined && estimateMessageTokens(result) < sizes[index]!) cut.set(index, result);
      }
    }
    let saved = 0;
    for (const [index, result] of cut) {
      const ordinal = this.ordinals.get(whole[index]!)!;
      this.ordinals.set(result, ordinal);
      this.shortened.set(ordinal, result);
      saved += sizes[index]! - estimateMessageTokens(result);
    }
    return {
      messages: cut.size === 0 ? messages : messages.map((message, index) => cut.get(index) ?? message),
      count: cut.size,
      saved,
      reads: [...cut.keys()].map((index) => whole[index]!).flatMap((message) => (onlyReads(message) && message.toolCallId !== undefined ? [message.toolCallId] : []))
    };
  }

  /** Whether a message stays although the turns around it were dropped. */
  private stays(message: Message): boolean {
    return this.kept.has(this.ordinals.get(message) ?? -1);
  }

  /** Where the turns in `span` stand whose results the run still works through: the newest ones first, as many as `room` tokens hold. */
  private sources(messages: readonly Message[], span: RunSpan, room: number): ReadonlySet<number> {
    const used = workedThrough(messages, span.start, span.end);
    const found = new Set<number>();
    if (used.size === 0) return found;
    const turns: number[][] = [];
    for (let i = span.start; i < span.end; i = nextTurn(messages, i, span.end)) turns.push(Array.from({ length: nextTurn(messages, i, span.end) - i }, (_, k) => i + k));
    let left = room;
    for (const turn of turns.reverse()) {
      if (messages[turn[0]!]!.role !== "assistant" || !turn.some((i) => used.has(messages[i]!)) || turn.some((i) => this.isCut(messages[i]!))) continue; // one that a note replaced is gone, one that was cut is not the whole
      const cost = turn.reduce((sum, i) => sum + estimateMessageTokens(messages[i]!), 0);
      if (cost > left) continue;
      left -= cost;
      for (const i of turn) found.add(i);
    }
    return found;
  }

  private newestOrdinal(messages: readonly Message[], start: number, end: number): number | undefined {
    let newest: number | undefined;
    for (let i = start; i < end; i += 1) {
      const ordinal = this.ordinals.get(messages[i]!);
      if (ordinal !== undefined && (newest === undefined || ordinal > newest)) newest = ordinal;
    }
    return newest;
  }

  private assemble(
    messages: readonly Message[],
    span: RunSpan,
    dropEnd: number,
    receipts: ReadonlyMap<number, Message>,
    stripped: ReadonlyMap<number, Message>
  ): readonly Message[] {
    if (receipts.size === 0 && stripped.size === 0 && dropEnd === span.start) return messages;
    const out = messages.slice(0, span.start);
    if (dropEnd > span.start && this.dropDigest !== undefined) out.push(this.dropDigest);
    for (let i = span.start; i < dropEnd; i += 1) if (this.stays(messages[i]!)) out.push(stripped.get(i) ?? messages[i]!);
    for (let i = dropEnd; i < messages.length; i += 1) out.push(receipts.get(i) ?? stripped.get(i) ?? messages[i]!);
    return out;
  }

  /**
   * Compact the live run transcript in place after turns were dropped, releasing old message objects
   * from heap on multi-thousand-step runs. Returns the number of dropped messages removed.
   */
  compactDroppedTranscript(transcript: Message[], runStart: number): number {
    if (this.dropThrough === undefined) return 0;
    const start = Math.max(0, runStart);
    let dropEnd = start;
    while (dropEnd < transcript.length) {
      const ord = this.ordinals.get(transcript[dropEnd]!);
      if (ord === undefined || ord > this.dropThrough) break;
      dropEnd += 1;
    }
    const droppedCount = dropEnd - start;
    if (droppedCount <= 0) return 0;
    const whole = [...transcript];
    const front = transcript.splice(start, droppedCount);
    const stay = front.filter((message) => this.stays(message));
    const dropped = front.filter((message) => !this.stays(message));
    transcript.splice(start, 0, ...stay);
    if (this.dropDigest === undefined) return dropped.length;
    // The digest stays in the transcript in their place, as the newest dropped message: later cuts and rewrites read the finished steps from it.
    if (!carriesFinishedCalls(this.dropDigest)) {
      const carrying = droppedActionsDigest(dropped, this.dropRoom, whole, true);
      if (carrying !== undefined && carriesFinishedCalls(carrying)) this.dropDigest = carrying;
    }
    transcript.splice(start, 0, this.dropDigest);
    // A number of its own, just below: the newest message of that part can be a result that stays, and would leave with the note.
    this.ordinals.set(this.dropDigest, this.dropThrough - 0.5);
    return dropped.length;
  }
}

/** Where the guard's window came from. */
export type ContextWindowSource = "inputTokens" | "contextTokens" | "provider_rejection" | "provider_refusal" | "payload_bytes";

/**
 * The run's own messages: `transcript` from `start` on, everything the run added after its input. A message a request
 * named this way stays the run's own while the transcript holds it, also after the transcript is rewritten.
 */
export interface ContextOverflowRun {
  readonly transcript: readonly Message[];
  readonly start: number;
}

/** A request to fit: the route it goes to, the messages and tools it carries, and which messages are the run's. */
export interface ContextOverflowRequest {
  readonly providerId: string;
  readonly limits: ModelLimits | undefined;
  readonly messages: readonly Message[];
  readonly tools: readonly unknown[];
  readonly run: ContextOverflowRun;
  readonly limitBytes?: number;
  /** Optional elevated output-token reserve requested after an output-limit truncation to reclaim headroom. */
  readonly minOutputHeadroomTokens?: number;
}

export interface ContextOverflowFit {
  /** The messages to send: the request's own array when nothing is cut. */
  readonly messages: readonly Message[];
  /** Present when this request was cut further than the one before it. */
  readonly trim?: ContextOverflowTrim;
  /** With `cacheSafe`: the last message, in `messages`, before the first one this cut changed. The caller marks it as a stable cache breakpoint. */
  readonly stableMessage?: Message;
  /**
   * The call ids of the tool results this cut took out of the request (as receipts or in dropped turns). The model can
   * no longer read them, so a repeat of such a call must run again rather than be answered with "already done".
   */
  readonly removedToolCallIds?: readonly string[];
  readonly tooLarge?: ModelRequestTooLargeError;
}

/** What one cut did: the data of a `model.context_overflow.trimmed` trace event. */
export interface ContextOverflowTrim {
  readonly limitTokens?: number;
  readonly limitSource?: ContextWindowSource;
  /** The window less the room kept for the answer: a request estimated above it is cut. */
  readonly budgetTokens?: number;
  /** The request's estimated input tokens before and after the cut. */
  readonly estimatedTokens: number;
  readonly estimatedTokensAfter: number;
  /** Tool results this cut replaced with receipts or shortened, and all in the run so far. */
  readonly receipted: number;
  readonly receiptedTotal: number;
  /** Messages this cut dropped for the digest, and all dropped in the run so far. */
  readonly dropped: number;
  readonly droppedTotal: number;
  /** Older assistant messages whose replayed Chat Completions reasoning was stripped during this cut. */
  readonly reasoningStripped?: number;
  /** Whether the cut request is within the budget. */
  readonly fits: boolean;
  readonly cause?: RequestLimitCause;
  readonly limitBytes?: number;
  readonly bytes?: number;
  readonly bytesAfter?: number;
  readonly status?: number;
}

/**
 * Where the own messages of a restored transcript start (a run resumed from a pending tool turn carries its whole
 * transcript): after the last user message the runtime did not add; a person's answer to an approval came during the run
 * and does not count. Messages restored without their metadata move it
 * later, never earlier, so the history is never taken for the run's own work.
 */
export function restoredRunStart(transcript: readonly Message[]): number {
  const followUps = approvalFollowUpsOf(transcript);
  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    const message = transcript[i]!;
    if (message.role === "user" && message.metadata?.runtimeContinuation === undefined && !followUps.has(message)) return i + 1;
  }
  return transcript.length;
}

const REFUSED_SIZE_FRACTION = 0.9;
/** A cut takes a request down to this share of the budget, so the next cut is many turns away. */
const REFILL_FRACTION = 0.75;
/** The refill fractions a run may ask for: more than 0 and at most 0.95, so a cut leaves room to grow. */
export function checkRefillFraction(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 0.95) {
    throw new RangeError(`contextOverflowRefillFraction must be a number above 0 and at most 0.95, got ${String(value)}.`);
  }
  return value;
}
/** The most room kept for the answer when a window counts input and output together. */
const MAX_OUTPUT_RESERVE_TOKENS = 32_000;
/** What the names of about forty finished steps take. */
const NAMES_TOKENS = 600;
/** A tool result estimated below this many tokens is kept: its receipt would save little. */
const MIN_RECEIPT_TOKENS = 250;
/** Less than this of a result is not worth sending: then the request goes as it is. */
const MIN_SHORT_RESULT_TOKENS = 100;
/** Of a call that did something so much always finds room: how it ended. */
const MIN_END_TOKENS = 30;
/** The most characters of such an answer. Fewer stand there when these need more room. */
const BEGINNING = 60;
/** The most provider tokens per estimated token the guard believes (about one character per token). */
const MAX_TOKEN_FACTOR = 4;
/** A smaller number is not a context window the guard can budget in. */
const MIN_WINDOW_TOKENS = 1_024;
/**
 * Default proactive serialized wire-payload ceiling (5 MiB), safely below common 6–8 MiB
 * gateway/proxy request limits while leaving normal turns untouched for KV-cache stability.
 */
const DEFAULT_MAX_REQUEST_BYTES = 5 * 1024 * 1024;
/**
 * Opt-in long-run bounding for providers that declare no context window, when no custom context
 * manager is attached: OFF unless `OMEGA_DEFAULT_CONTEXT_WINDOW_TOKENS` is set to a positive token
 * count, which becomes a wire byte cap of 4 bytes per token (and a 128-message cap). When on, the
 * runtime also drops trimmed turns from the run transcript and compacts tool results older than the
 * newest 64; when off, a run keeps every message and tool result.
 */
const DEFAULT_UNDECLARED_MAX_MESSAGES = 128;

export function resolveDefaultUndeclaredWindowBytes(env: Readonly<Record<string, string | undefined>> = typeof process !== "undefined" && process.env ? process.env : {}): number | undefined {
  const raw = env["OMEGA_DEFAULT_CONTEXT_WINDOW_TOKENS"]?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (/^(?:0|off|false|none|unlimited|infinity)$/i.test(raw)) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.max(MIN_MAX_REQUEST_BYTES, Math.floor(parsed * 4));
}

/** Minimum configurable proactive wire-payload ceiling in bytes. */
const MIN_MAX_REQUEST_BYTES = 4_096;
/** Per-message JSON envelope overhead in bytes. */
const MESSAGE_WIRE_OVERHEAD_BYTES = 48;
/** Marks a receipt, so a message that already is one is never receipted again. */
const RECEIPT_METADATA_KEY = "omegaContextOverflowReceipt";

/** The estimated tokens of a request, its tools apart. */
interface SentEstimate {
  readonly messages: number;
  readonly tools: number;
}

function sentEstimate(messages: readonly Message[], tools: readonly unknown[]): SentEstimate {
  return { messages: estimateContextTokens(messages), tools: estimatePromptOverheadTokens({ tools }) };
}

interface ContextWindow {
  readonly tokens: number;
  readonly budget: number;
  readonly source: ContextWindowSource;
}

/** The part of a request a cut may touch: from `start`, the run's first message, up to `end`, its newest assistant turn. */
interface RunSpan {
  readonly start: number;
  readonly end: number;
}

/** Where the turn after the one starting at `from` begins: its assistant message, or `end`. */
function nextTurn(messages: readonly Message[], from: number, end: number): number {
  let i = from + 1;
  while (i < end && messages[i]!.role !== "assistant") i += 1;
  return i;
}

function receiptable(message: Message): boolean {
  return (
    message.role === "tool" &&
    message.toolCallId !== undefined &&
    message.metadata?.[RECEIPT_METADATA_KEY] !== true &&
    estimateMessageTokens(message) >= MIN_RECEIPT_TOKENS
  );
}

function receiptFor(message: Message, call: ToolCall | undefined): Message {
  const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
  const action = call !== undefined ? describeToolAction(call, message.content) : `${message.name ?? "tool"} result`;
  return {
    ...message,
    content: `[Result removed to fit the context window: ${action}, ${text.length} characters. ${onlyReads(message) ? "Its output is gone: call it again before you use it or say that all is done." : "The call already ran; repeat it only if you need its output and it is safe to run again."}]`,
    metadata: { ...(message.metadata ?? {}), [RECEIPT_METADATA_KEY]: true }
  };
}

/** The text of a tool result; undefined for one that holds a picture or another part that cannot be cut. */
function resultText(message: Message): string | undefined {
  if (message.role !== "tool") return undefined;
  if (typeof message.content === "string") return message.content;
  const texts = message.content.map((part) => (part.type === "text" ? part.text : undefined));
  return texts.includes(undefined) ? undefined : texts.join("\n");
}

/**
 * How the call ended, where there is no room for more. A tool can say "permission denied" or "status: failed" without a field that Omega
 * knows. So the line never says that all went well: it gives the beginning of the answer, and the model reads it there.
 */
function onlyItsEnd(message: Message, length: number, tokens: number): Message {
  const { outcome } = recordedResult(message.content, message.name);
  if (outcome !== "ok") return { ...message, content: `[${outcome}] The answer, ${length} characters, is left out here.` };
  for (let most = BEGINNING; ; most -= 15) {
    const short = { ...message, content: `[ran] ${beginningOf(message.content, most)} (${length} characters, the rest is left out)` };
    if (most <= 15 || estimateMessageTokens(short) <= tokens) return short;
  }
}

/** `message` with the beginning and the end of its result, in about `tokens`; undefined when that is hardly shorter. */
function shortResult(message: Message, tokens: number): Message | undefined {
  const text = resultText(message) ?? "";
  if (tokens < MIN_SHORT_RESULT_TOKENS && !onlyReads(message)) return onlyItsEnd(message, text.length, Math.max(tokens, MIN_END_TOKENS));
  const said = (left: number): string =>
    `\n[${left} characters are left out here, the whole is too long for the model's context window${onlyReads(message) ? ": read it in smaller parts before you go on or say that all is done." : ". The call ran: do not run it again to see them."}]\n`;
  const view = viewCommandOutput(text, (text.length * tokens) / estimateMessageTokens(message) - said(text.length).length);
  // A cut between the two halves of a character leaves none of them.
  const head = view?.head.replace(/[\uD800-\uDBFF]$/, "");
  const tail = view?.tail.replace(/^[\uDC00-\uDFFF]/, "");
  return head === undefined || tail === undefined ? undefined : { ...message, content: `${head}${said(text.length - head.length - tail.length)}${tail}` };
}

function isPayloadTooLargeOverflowError(error: unknown): boolean {
  if (error instanceof ModelProviderHttpError && error.status === 413) return true;
  const status = typeof error === "object" && error !== null && Object.hasOwn(error, "status")
    ? (error as { readonly status?: unknown }).status
    : undefined;
  if (status === 413) return true;
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /\b413\b.*(?:payload too large|body[- ]too[- ]large|request entity too large)|(?:payload too large|body[- ]too[- ]large|request entity too large)/iu.test(text);
}

function normalizeMaxRequestBytes(value: number): number | undefined {
  if (value === Infinity || value <= 0) return undefined;
  if (!Number.isFinite(value) || value < MIN_MAX_REQUEST_BYTES) {
    throw new RangeError(`maxRequestBytes must be 0, Infinity, or a finite number >= ${MIN_MAX_REQUEST_BYTES}, got ${String(value)}.`);
  }
  return Math.floor(value);
}

function messageWireBytes(message: Message): number {
  let bytes = MESSAGE_WIRE_OVERHEAD_BYTES + message.role.length;
  if (typeof message.name === "string") bytes += message.name.length + 12;
  if (typeof message.toolCallId === "string") bytes += message.toolCallId.length + 20;
  bytes += JSON.stringify(message.content).length;
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    bytes += JSON.stringify(message.toolCalls).length;
  }
  return bytes;
}

function estimateWireBytes(messages: readonly Message[], tools: readonly unknown[]): number {
  let bytes = 64;
  for (const message of messages) bytes += messageWireBytes(message);
  for (const tool of tools) {
    try {
      bytes += JSON.stringify(tool)?.length ?? 256;
    } catch {
      bytes += 256;
    }
  }
  return bytes;
}

function usableWindow(tokens: number | undefined): tokens is number {
  return tokens !== undefined && Number.isSafeInteger(tokens) && tokens >= MIN_WINDOW_TOKENS;
}

/** Marks `stable` in `messages` (the array one request is sent with) as a stable cache breakpoint: a copy, so the transcript's own message is untouched. */
export function markStableMessage(messages: Message[], stable: Message): void {
  const at = messages.indexOf(stable);
  if (at >= 0) messages[at] = { ...stable, metadata: { ...(stable.metadata ?? {}), [OMEGA_STABLE_CACHE_BREAKPOINT_KEY]: true } };
}

/** A window that ships with Omega may be older than the model's own, so it trims nothing: such a route waits for the provider's refusal. */
function declaredWindow(limit: LimitValue | undefined): number | undefined {
  return limit?.source === "inferred" ? undefined : limit?.value;
}
import type { LimitValue } from "./model-registry/capabilities.js";
