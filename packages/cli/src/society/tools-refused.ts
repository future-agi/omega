/**
 * A model that takes no tools (many local ones) refuses every request that offers some, and a run must not end on
 * that: `omega society run` offers its members tools to read the workspace, which they did not have before. So:
 *
 * - A model known to take none is offered none.
 * - A refused call is sent again without tools, and the member is told that it has none. A refusal is read from its
 *   words, or, on a model that has not yet answered a call with tools, from what happens: when any failure but a refused
 *   key, a limit, a time-out, a server that was not reached, refused content or a cancel is followed by an answer
 *   without tools, the tools were the reason, whatever it said. Only one HTTP 500 is no proof, since no layer below
 *   sends that call again: two are.
 * - Some servers call a tool and then refuse its result, since their chat template knows no such message. A request that
 *   holds results is judged in the same way, apart from the offers. When it is refused, the member does its part again
 *   from its first message, without tools: the calls and their results leave the request too, or it is refused again.
 * - The Future AGI gateway may already have charged for a call it refused, so there no call is sent twice. A member that
 *   would be offered the read tools and nothing else gets none there until a call with tools has gone out, so its answer
 *   never hangs on them; after a refused call the later ones go without tools. A part done again after an answer that
 *   refused its results is another request, not that one sent twice, and is made there too.
 */
import {
  isOneKeyFailoverForbidden,
  modelErrorHttpStatus,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { societyProviderRefusal } from "./member-output-check.js";
import { wrapModelCalls } from "./model-call-wrapper.js";
import { SOCIETY_RUN_READ_TOOL_NAMES } from "./run-read-tool-names.js";

/** What the run's report says when its members worked without tools because the model says that it takes none. */
export const SOCIETY_RUN_NO_TOOLS_NOTE =
  "the model takes no tools, so members could not read this directory; check what the answer says about its files";

/** What it says when nobody said so: requests with tools failed, and the ones without were answered. */
export const SOCIETY_RUN_TOOLS_FAILED_NOTE =
  "a request with tools failed and was answered without them, so a member could not read this directory; check what the answer says about its files";

/** What it says when a member was offered none, since the gateway does not say whether the model takes them. */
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

/** Answers that are never about the tools: a refused key (401, 407) and a limit (402, 429, 529). */
const NOT_THE_TOOLS: ReadonlySet<number> = new Set([401, 402, 407, 429, 529]);
/** The network codes of a server that was never reached. */
const NOT_REACHED: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);
/** An HTTP 500 can be a stray fault, and no layer below sends that call again, so it takes this many to be sure. */
const SURE_AFTER = 2;

const NO_TOOLS =
  "No tools could be offered to you here, so you have none in this run: you cannot read files, search, run anything or ask another member, whatever is said above. When the task needs something only a file holds, say that you could not read it; never guess it.";

export interface ToolsFallbackModel {
  readonly provider: ModelProvider;
  /** Whether the model refused tools, or is known to take none, and is called without them. */
  refused(): boolean;
  /** What the report says when a member worked without the tools it would have had; undefined when none did. */
  note(): string | undefined;
}

/**
 * Whether the CLI's `gateway` backend calls the Future AGI gateway here (`omega login` or `AGENTCC_API_KEY`) and not the
 * server of `OMEGA_MODEL_BASE_URL`. That backend's errors do not carry what core's shared rule reads.
 */
export function callsFutureAgiGateway(provider: ModelProvider, env: NodeJS.ProcessEnv): boolean {
  if (provider.billingSource === "managed") return true;
  if (provider.route?.providerId !== "gateway") return false;
  const ownServer = (env.OMEGA_MODEL_BASE_URL?.trim() ?? "") !== "";
  return !ownServer || env.OMEGA_MODEL_API_KEY?.trim().startsWith("sk-agentcc-") === true;
}

/**
 * `inner`, called without tools once it is known to take none (see the module comment). With `sendOnce` a refused call
 * is never sent again, only the calls after it go without tools. With `holdReads` a request that offers the read tools
 * and nothing else goes without them, until a request with other tools has gone out.
 */
export function withoutRefusedTools(
  inner: ModelProvider,
  sendOnce = false,
  holdReads = false,
): ToolsFallbackModel {
  /** The model said, or is known, to take none. */
  let said = inner.capabilities?.toolCalling?.value === "no";
  let refused = said;
  let stripped = false;
  let held = false;
  let offeredOthers = false;
  const offers = question();
  const results = question();
  const about = (request: ModelRequest) => (holdsResults(request) ? results : offers);

  /** The request to send first, and what its outcome says about the model. */
  const first = (request: ModelRequest) => {
    if (request.tools.length === 0 && !holdsResults(request)) return { request };
    if (refused || offers.suspected || results.suspected)
      return { request: withoutTools(request), stripped: true };
    if (holdReads && !offeredOthers && !offers.answered && onlyReads(request)) {
      held = true;
      return { request: withoutTools(request) };
    }
    offeredOthers ||= !onlyReads(request);
    return { request, tools: true };
  };
  /** The model answered a request with tools; one that takes their results takes the tools as well. */
  const took = (request: ModelRequest): void => {
    for (const asked of new Set([offers, about(request)])) {
      asked.answered = true;
      asked.suspected = false;
    }
  };
  /** What to send after `error`, or undefined when the error stands. */
  const again = (request: ModelRequest, error: unknown): ModelRequest | undefined => {
    const asked = about(request);
    const status = modelErrorHttpStatus(error);
    if (refusesTools(error)) {
      said = refused = true;
    } else {
      if (asked.answered || !mayBeTheTools(request, error)) return undefined;
      asked.suspected = true;
      asked.doubts += status === 500 ? 1 : SURE_AFTER;
    }
    // Without the results it is another request. A refusal the gateway gave a code is not about them.
    const startsOver =
      asked === results && status !== undefined && ownField(error, "gatewayCode") === undefined;
    if (!startsOver && (sendOnce || isOneKeyFailoverForbidden(error))) return undefined;
    return withoutTools(request);
  };
  /** The call was answered without its tools: after a suspicion, they were the reason. */
  const confirmed = (): void => {
    stripped = true;
    for (const asked of [offers, results]) {
      refused ||= asked.suspected && asked.doubts >= SURE_AFTER;
      asked.suspected = false;
    }
  };
  /** It failed too, so they were not, and the first error is the one to report. */
  const cleared = (request: ModelRequest, own: unknown, original: unknown): unknown => {
    if (refused || request.signal?.aborted === true) return own;
    for (const asked of [offers, results]) {
      asked.suspected = false;
      asked.doubts = 0;
    }
    return original;
  };

  const generate: ModelProvider["generate"] = async (request) => {
    const sent = first(request);
    if (sent.tools !== true) {
      try {
        const response = await inner.generate(sent.request);
        if (sent.stripped === true) confirmed();
        return response;
      } catch (error) {
        throw sent.stripped === true ? cleared(request, error, error) : error;
      }
    }
    try {
      const response = await inner.generate(request);
      took(request);
      return response;
    } catch (error) {
      const retry = again(request, error);
      if (retry === undefined) throw error;
      try {
        const response = await inner.generate(retry);
        confirmed();
        return response;
      } catch (second) {
        throw cleared(request, second, error);
      }
    }
  };
  /** Settled at the last event, not after it: a caller that has the answer reads no further. */
  const streamWithout = async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    for await (const event of inner.stream!(request)) {
      if (event.kind === "model.stream.completed") confirmed();
      yield event;
    }
  };
  const stream = async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const sent = first(request);
    if (sent.tools !== true) {
      try {
        yield* sent.stripped === true ? streamWithout(sent.request) : inner.stream!(sent.request);
      } catch (error) {
        throw sent.stripped === true ? cleared(request, error, error) : error;
      }
      return;
    }
    let begun = false;
    try {
      for await (const event of inner.stream!(request)) {
        begun ||= event.kind !== "model.stream.started";
        if (event.kind === "model.stream.completed") took(request);
        yield event;
      }
    } catch (error) {
      const retry = begun ? undefined : again(request, error);
      if (retry === undefined) throw error;
      try {
        yield* streamWithout(retry);
      } catch (second) {
        throw cleared(request, second, error);
      }
    }
  };
  return {
    provider: wrapModelCalls(inner, { generate, stream }),
    refused: () => refused,
    note: () =>
      stripped
        ? said
          ? SOCIETY_RUN_NO_TOOLS_NOTE
          : SOCIETY_RUN_TOOLS_FAILED_NOTE
        : held
          ? SOCIETY_RUN_TOOLS_NOT_OFFERED_NOTE
          : undefined,
  };
}

/** What the run has seen of one kind of request: one that offers tools, or one that holds what they returned. */
const question = () => ({
  /** One was answered, so the model takes them: a later failure is about something else. */
  answered: false,
  /** The last one failed, and nobody knows yet whether the tools were why. */
  suspected: false,
  doubts: 0,
});

const isToolExchange = (message: Message): boolean =>
  message.role === "tool" || (message.toolCalls?.length ?? 0) > 0;

const holdsResults = (request: ModelRequest): boolean => request.messages.some(isToolExchange);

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
  if (status !== undefined) return !NOT_THE_TOOLS.has(status);
  return !neverAnswered(error);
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
