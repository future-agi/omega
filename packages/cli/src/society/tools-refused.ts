/**
 * A model that takes no tools (many local ones) refuses every request that offers some, and a run must not end on
 * that: `omega society run` offers its members tools to read the workspace, which they did not have before. So:
 *
 * - A model known to take none is offered none.
 * - A refused call is sent again without tools, and the member is told that it has none. A refusal is read from its
 *   words, or, on a model that has not yet answered a call with tools, from what happens: when any failure but a refused
 *   key, a limit, a time-out, a server that was not reached, a gateway that failed (HTTP 502 and up), refused content
 *   or a cancel is followed by an answer without tools, the tools were the reason, whatever it said.
 * - A call whose connection was cut is not sent again either: the model may have read it, and the layers below have
 *   sent it several times by then. A server of one's own may also have crashed on the tools, so the member has none when
 *   the route tries it again.
 * - One HTTP 500 is no refusal, and no layer below sends that call again: the same request goes once more, with its
 *   tools. Only a second one of the same member speaks against them; two members that each got one do not.
 * - Some servers call a tool and then refuse its result, since their chat template knows no such message. A request that
 *   holds results is judged in the same way, apart from the offers. When it is refused, the member does its part again
 *   from its first message, without tools: the calls and their results leave the request too, or it is refused again.
 * - A request that is too long for the model says nothing about tools, so nobody else loses them: that member alone does
 *   its part without them, as in the point above.
 * - The Future AGI gateway may already have charged for a call it refused, so there no call is sent twice: the first
 *   HTTP 500 stands, and the member has its tools in the elastic route's next try. On the other routes, which make no
 *   such try, a member that would be offered the read tools and nothing else gets none there until a call with tools has
 *   gone out, so its answer never hangs on them, and after a refused call the later ones go without tools. A part done
 *   again after an answer that refused its results is another request, not that one sent twice, and is made there too,
 *   once for each member: after that its results are not sent again.
 */
import {
  isOneKeyFailoverForbidden,
  modelErrorHttpStatus,
  requestLimitRefusal,
  transientModelErrorClass,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type TransientModelErrorClass,
} from "@omega/core";
import { isContextWindowFullError } from "../chat/context-window-full.js";
import { cutForDisplay, maskForDisplay } from "../display-cut.js";
import { ownField } from "../own-fields.js";
import { societyProviderRefusal } from "./member-output-check.js";
import { wrapModelCalls } from "./model-call-wrapper.js";
import { memberOfCall } from "./run-failure.js";
import { SOCIETY_RUN_READ_TOOL_NAMES } from "./run-read-tool-names.js";

/** What the run's report says when its members worked without tools because the model says that it takes none. */
export const SOCIETY_RUN_NO_TOOLS_NOTE =
  "the model takes no tools, so members could not read this directory; check what the answer says about its files";

/** What it says when nobody said so: requests with tools failed, and the ones without were answered. */
export const SOCIETY_RUN_TOOLS_FAILED_NOTE =
  "a request with tools failed and was answered without them, so a member could not read this directory; check what the answer says about its files";

/** What it says when the request with tools, or with what they returned, was longer than the model can read. */
export const SOCIETY_RUN_TOO_LONG_NOTE =
  "a member's request with tools was too long for the model and was answered without them, so that member could not read this directory; check what the answer says about its files";

/** What it adds when a member did its part again through the gateway. */
const STARTED_OVER =
  "through the Future AGI gateway such a member starts its part over once, which is one more request";

/**
 * What the run says on stderr when a member was offered none, since the gateway does not say whether the model takes
 * them. Nothing failed there, so the report says nothing about it: it is the one that such a run always had.
 */
export const SOCIETY_RUN_TOOLS_NOT_OFFERED_NOTE =
  "a member working alone through the Future AGI gateway is offered no tools, so it could not read this directory; check what the answer says about its files (--route elastic lets members read it)";

/** What a message calls the tools: "tools", "tool use", "function calling", "`tool_calls`"; never `tool_choice`. */
const TOOLS = String.raw`['"\x60]?\b(?:tools?(?:[ _-](?:use|usage|calls?|calling))?|functions?[ _-](?:calls?|calling))\b(?![ _.-]?(?:choice|\d))['"\x60]?`;
const WITHIN = String.raw`[^.\n{}]{0,48}?`;
/** Words that refuse tools: "does not support tools", "unsupported parameter: 'tools'", "tool use is not enabled". */
const TOOLS_REFUSED = new RegExp(
  [
    String.raw`(?:\b(?:not|cannot|without|no)|n['’]t)\b${WITHIN}\b(?:support|accept|allow|take|handle|implement)(?:s|ed|ing)?\b${WITHIN}${TOOLS}`,
    String.raw`\bno endpoints\b${WITHIN}\bsupport\b${WITHIN}${TOOLS}`,
    String.raw`\b(?:unsupported|unrecognized|unknown|unexpected|disallowed)\b${WITHIN}${TOOLS}`,
    String.raw`${TOOLS}${WITHIN}(?:\bnot|n['’]t)\b${WITHIN}\b(?:support|enabl|allow|accept|availabl|permit|implement|recogni[sz])`,
    String.raw`${TOOLS}${WITHIN}\b(?:unsupported|unavailable|disabled)\b`,
    // A server that was started without them: vLLM's and llama.cpp's flags.
    String.raw`--enable-auto-tool-choice|--tool-call-parser|\btools param requires --jinja`,
  ].join("|"),
  "iu",
);
/** Words about one tool's schema: the model takes tools, and this one was wrong. */
const ONE_TOOL = /\binput_schema\b/iu;

/** Answers that are never about the tools: a refused key (401, 407), a limit (402, 429), and a gateway's own (502 and up). */
const NOT_THE_TOOLS: ReadonlySet<number> = new Set([401, 402, 407, 429]);
const FIRST_GATEWAY_STATUS = 502;
/** How a request that was sent can end without an answer. */
const CUT: ReadonlySet<string | undefined> = new Set<TransientModelErrorClass>([
  "connection_reset",
  "socket_hang_up",
  "stream_interrupted",
  "upstream_stalled",
]);
/** The network codes of a server that was never reached. */
const NOT_REACHED: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);
/** An HTTP 500 can be a stray fault, so it takes this many of one member to be sure. */
const SURE_AFTER = 2;

const NO_TOOLS =
  "No tools could be offered to you here, so you have none in this run: you cannot read files, search, run anything or ask another member, whatever is said above. When the task needs something only a file holds, say that you could not read it; never guess it.";

/** The errors of calls that were not sent again, whose member is asked without tools in its next try. */
const nextTryHasNoTools = new WeakSet<object>();

/** Whether the member that failed with `error` goes without tools when it is tried again: that is another request. */
export function triedNextWithoutTools(error: unknown): boolean {
  let at = error;
  for (let depth = 0; at instanceof Error && depth < 8; depth += 1) {
    if (nextTryHasNoTools.has(at)) return true;
    at = at.cause;
  }
  return false;
}

export interface ToolsFallbackModel {
  readonly provider: ModelProvider;
  /** Whether the model refused tools, or is known to take none, and is called without them. */
  refused(): boolean;
  /** What the report says when a request of a member was answered without the tools it had; undefined when none was. */
  note(): string | undefined;
  /** What to say outside the report when members were only not offered tools; undefined when {@link note} has more. */
  notOffered(): string | undefined;
}

/** The routes known to go to the Future AGI gateway from where they were made. */
const futureAgiRoutes = new WeakSet<object>();

/** Notes that `route` goes to the Future AGI gateway, whatever the settings say. */
export function declareFutureAgiRoute(route: object): void {
  futureAgiRoutes.add(route);
}

/**
 * Whether the CLI's `gateway` backend calls the Future AGI gateway here (`omega login` or `AGENTCC_API_KEY`) and not the
 * server of `OMEGA_MODEL_BASE_URL`. That backend's errors do not carry what core's shared rule reads.
 */
export function callsFutureAgiGateway(provider: ModelProvider, env: NodeJS.ProcessEnv): boolean {
  if (provider.billingSource === "managed") return true;
  const { route } = provider;
  if (route?.providerId !== "gateway") return false;
  if (futureAgiRoutes.has(route)) return true;
  const ownServer = (env.OMEGA_MODEL_BASE_URL?.trim() ?? "") !== "";
  return !ownServer || env.OMEGA_MODEL_API_KEY?.trim().startsWith("sk-agentcc-") === true;
}

/**
 * `inner`, called without tools once it is known to take none (see the module comment). With `sendOnce` a refused call
 * is never sent again, only the calls after it go without tools. With `oneTry` the route gives a failed part no other
 * try (all but elastic): a request that offers the read tools and nothing else goes without them, until a request with
 * other tools has gone out, and with `sendOnce` the first HTTP 500 counts, since the member has no second one.
 */
export function withoutRefusedTools(
  inner: ModelProvider,
  sendOnce = false,
  oneTry = false,
): ToolsFallbackModel {
  /** The model said, or is known, to take none. */
  let modelSays = inner.capabilities?.toolCalling?.value === "no";
  let refused = modelSays;
  let stripped = false;
  let held = false;
  let startedOver = false;
  let offeredOthers = false;
  /** Whether the model has answered a request of each kind with its tools: a later failure is about something else. */
  const answered = { offers: false, results: false };
  /** Why the first request that was then answered without tools had failed. */
  let reason: { readonly error: unknown; readonly tooLong: boolean } | undefined;
  const members = new Map<string, MemberDoubts>();
  const memberFor = (key: string): MemberDoubts => {
    const known = members.get(key) ?? { offers: doubt(), results: doubt() };
    members.set(key, known);
    return known;
  };
  /** One member's own record, and the one its failures count in: the run's, where no member has a second try. */
  const of = (request: ModelRequest) => {
    const own = memberFor(`member ${memberOfCall(request) ?? ""}`);
    return { own, counted: sendOnce && oneTry ? memberFor("run") : own };
  };
  const doubted = (member: MemberDoubts): boolean =>
    KINDS.some(
      (kind) =>
        member[kind].suspect === "length" || (member[kind].suspect === "tools" && !answered[kind]),
    );

  /** The request to send first, and what its outcome says about the model. */
  const first = (request: ModelRequest) => {
    const holds = holdsResults(request);
    if (request.tools.length === 0 && !holds) return { request };
    const { own, counted } = of(request);
    if (refused || doubted(own) || doubted(counted) || (holds && own.startedOver === true))
      return { request: withoutTools(request), stripped: true };
    if (sendOnce && oneTry && !offeredOthers && !answered.offers && onlyReads(request)) {
      held = true;
      return { request: withoutTools(request) };
    }
    offeredOthers ||= !onlyReads(request);
    return { request, tools: true };
  };
  /** The model answered a request with tools; one that takes their results takes the tools as well. */
  const took = (request: ModelRequest): void => {
    const { own, counted } = of(request);
    for (const kind of new Set<Kind>(["offers", kindOf(request)])) {
      answered[kind] = true;
      own[kind] = doubt();
      counted[kind] = doubt();
    }
    delete own.reason;
    delete counted.reason;
  };
  /** What to send after `error`: the request without its tools, the `request` itself once more, or nothing: it stands. */
  const again = (
    request: ModelRequest,
    error: unknown,
    resent: boolean,
  ): ModelRequest | undefined => {
    const kind = kindOf(request);
    const { own, counted } = of(request);
    const status = modelErrorHttpStatus(error);
    const cut = status === undefined && CUT.has(transientModelErrorClass(error));
    const once = sendOnce || cut || isOneKeyFailoverForbidden(error);
    const said = refusesTools(error);
    const tooLong = !said && isTooLong(error);
    if (said) {
      modelSays = refused = true;
      reason ??= { error, tooLong };
    } else if (!mayBeTheTools(request, error)) {
      return undefined;
    } else if (tooLong) {
      own.reason ??= { error, tooLong };
      own[kind].suspect = "length";
    } else {
      const stray = status === 500;
      if (answered[kind]) return stray && !once && !resent ? request : undefined;
      counted.reason ??= { error, tooLong };
      counted[kind].count += stray ? 1 : SURE_AFTER;
      if (counted[kind].count < SURE_AFTER && !(once && oneTry))
        return once || resent ? undefined : request;
      counted[kind].suspect = "tools";
    }
    // Without the results it is another request. A refusal the gateway gave a code is not about them, unless it names
    // the length.
    const startsOver =
      kind === "results" &&
      status !== undefined &&
      (tooLong || ownField(error, "gatewayCode") === undefined);
    if (once && !startsOver) {
      if (error instanceof Error) nextTryHasNoTools.add(error);
      return undefined;
    }
    if (startsOver && (once || tooLong)) own.startedOver = true;
    startedOver ||= startsOver && once;
    return withoutTools(request);
  };
  /** The call was answered without its tools: after a suspicion, they were the reason. */
  const confirmed = (request: ModelRequest): void => {
    stripped = true;
    const { own, counted } = of(request);
    for (const member of new Set([own, counted]))
      for (const kind of KINDS) {
        const { suspect, count } = member[kind];
        refused ||= suspect === "tools" && !answered[kind] && count >= SURE_AFTER;
        member[kind] = { count };
      }
    reason ??= own.reason ?? counted.reason;
  };
  /** It failed too, so they were not: what to throw, the first error when the call began with tools. */
  const cleared = (request: ModelRequest, latest: unknown, withTools?: unknown): unknown => {
    if (refused || request.signal?.aborted === true) return latest;
    const { own, counted } = of(request);
    const first = own.reason ?? counted.reason;
    for (const member of [own, counted]) {
      for (const kind of KINDS) member[kind] = doubt();
      delete member.reason;
    }
    return withTools === undefined ? latest : (first?.error ?? withTools);
  };

  const generate: ModelProvider["generate"] = async (request) => {
    const sent = first(request);
    if (sent.tools !== true) {
      try {
        const response = await inner.generate(sent.request);
        if (sent.stripped === true) confirmed(request);
        return response;
      } catch (error) {
        throw sent.stripped === true ? cleared(request, error) : error;
      }
    }
    const withTools = async (resent: boolean): Promise<ModelResponse> => {
      try {
        const response = await inner.generate(request);
        took(request);
        return response;
      } catch (error) {
        const retry = again(request, error, resent);
        if (retry === undefined) throw error;
        if (retry === request) return withTools(true);
        try {
          const response = await inner.generate(retry);
          confirmed(request);
          return response;
        } catch (second) {
          throw cleared(request, second, error);
        }
      }
    };
    return withTools(false);
  };
  /** Settled at the last event, not after it: a caller that has the answer reads no further. */
  const streamWithout = async function* (
    request: ModelRequest,
    asked: ModelRequest,
  ): AsyncIterable<ModelStreamEvent> {
    for await (const event of inner.stream!(request)) {
      if (event.kind === "model.stream.completed") confirmed(asked);
      yield event;
    }
  };
  const streamWithTools = async function* (
    request: ModelRequest,
    resent: boolean,
  ): AsyncIterable<ModelStreamEvent> {
    let begun = false;
    try {
      for await (const event of inner.stream!(request)) {
        begun ||= event.kind !== "model.stream.started";
        if (event.kind === "model.stream.completed") took(request);
        yield event;
      }
    } catch (error) {
      const retry = begun ? undefined : again(request, error, resent);
      if (retry === undefined) throw error;
      if (retry === request) {
        yield* streamWithTools(request, true);
        return;
      }
      try {
        yield* streamWithout(retry, request);
      } catch (second) {
        throw cleared(request, second, error);
      }
    }
  };
  const stream = async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const sent = first(request);
    if (sent.tools === true) {
      yield* streamWithTools(request, false);
      return;
    }
    try {
      yield* sent.stripped === true
        ? streamWithout(sent.request, request)
        : inner.stream!(sent.request);
    } catch (error) {
      throw sent.stripped === true ? cleared(request, error) : error;
    }
  };
  const note = (): string | undefined => {
    if (!stripped) return undefined;
    const over = startedOver ? `; ${STARTED_OVER}` : "";
    const what = modelSays
      ? SOCIETY_RUN_NO_TOOLS_NOTE
      : reason?.tooLong === true
        ? SOCIETY_RUN_TOO_LONG_NOTE
        : SOCIETY_RUN_TOOLS_FAILED_NOTE;
    return `${what}${over}${reason === undefined ? "" : `. The first error: ${errorLine(reason.error)}`}`;
  };
  return {
    provider: wrapModelCalls(inner, { generate, stream }),
    refused: () => refused,
    note,
    notOffered: () => (held && !stripped ? SOCIETY_RUN_TOOLS_NOT_OFFERED_NOTE : undefined),
  };
}

/** The two kinds of request that are judged: one that offers tools, and one that holds what they returned. */
type Kind = "offers" | "results";
const KINDS: readonly Kind[] = ["offers", "results"];

/** What is known of one member's failures of one kind. */
interface Doubt {
  /** The last one failed: maybe for its tools, or because it was too long with them. */
  suspect?: "tools" | "length";
  /** How much speaks against the tools (see {@link SURE_AFTER}). */
  count: number;
}
interface MemberDoubts extends Record<Kind, Doubt> {
  /** The first failure since a request of it was answered with tools. */
  reason?: { readonly error: unknown; readonly tooLong: boolean };
  /** It did its part again without tools, so what they returned is not sent again. */
  startedOver?: boolean;
}

const doubt = (): Doubt => ({ count: 0 });

const isToolExchange = (message: Message): boolean =>
  message.role === "tool" || (message.toolCalls?.length ?? 0) > 0;

const holdsResults = (request: ModelRequest): boolean => request.messages.some(isToolExchange);
const kindOf = (request: ModelRequest): Kind => (holdsResults(request) ? "results" : "offers");

/** Whether the request, or what tools put into it, is longer than the model or the server takes. */
function isTooLong(error: unknown): boolean {
  return (
    requestLimitRefusal(error) !== undefined ||
    (error instanceof Error && isContextWindowFullError(error.message))
  );
}

/** An error in one line, for a note. */
function errorLine(error: unknown): string {
  const text = maskForDisplay(error instanceof Error ? error.message : String(error));
  return cutForDisplay(text.replace(/[\s\p{Cc}]+/gu, " ").trim(), 200, "…");
}

function onlyReads(request: ModelRequest): boolean {
  return request.tools.every((tool) => SOCIETY_RUN_READ_TOOL_NAMES.includes(tool.name));
}

function refusesTools(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TOOLS_REFUSED.test(message) && !ONE_TOOL.test(message);
}

/** Whether a failure that names no tools may still be about them (see the module comment). Refused content is never sent again. */
function mayBeTheTools(request: ModelRequest, error: unknown): boolean {
  if (request.signal?.aborted === true || societyProviderRefusal(error) !== undefined) return false;
  const status = modelErrorHttpStatus(error);
  if (status !== undefined) return status < FIRST_GATEWAY_STATUS && !NOT_THE_TOOLS.has(status);
  return !neverAnswered(error) && transientModelErrorClass(error) !== "socket_timeout";
}

/** Whether the call ended with no answer that could be about its tools: it timed out, was cancelled or reached no server. */
function neverAnswered(error: unknown): boolean {
  let at = error;
  for (let depth = 0; at instanceof Error && depth < 8; depth += 1) {
    if (at.name === "TimeoutError" || at.name === "AbortError") return true;
    if (NOT_REACHED.has(String(ownField(at, "code")))) return true;
    at = at.cause;
  }
  return false;
}

function withoutTools(request: ModelRequest): ModelRequest {
  const {
    toolChoice: _toolChoice,
    parallelToolCalls: _parallel,
    toolSearch: _search,
    responsesChain,
    ...rest
  } = request;
  const kept = withoutToolExchanges(request.messages);
  const [first, ...others] = kept;
  const messages =
    first?.role === "system" && typeof first.content === "string"
      ? [{ ...first, content: `${first.content}\n\n${NO_TOOLS}` }, ...others]
      : [{ role: "system" as const, content: NO_TOOLS }, ...kept];
  // A stored response holds the messages that were just taken out.
  const chain = responsesChain !== undefined && kept.length === request.messages.length;
  return { ...rest, ...(chain ? { responsesChain } : {}), tools: [], messages };
}

/** The conversation without its tool calls and their results; user messages that then meet are one, as roles must alternate. */
function withoutToolExchanges(messages: readonly Message[]): readonly Message[] {
  const kept: Message[] = [];
  let cut = false;
  for (const message of messages) {
    if (isToolExchange(message)) {
      cut = true;
      continue;
    }
    const last = kept.at(-1);
    if (
      cut &&
      last?.role === "user" &&
      message.role === "user" &&
      typeof last.content === "string" &&
      typeof message.content === "string"
    )
      kept[kept.length - 1] = { ...last, content: `${last.content}\n\n${message.content}` };
    else kept.push(message);
    cut = false;
  }
  return kept;
}
