/**
 * A model that takes no tools (many local ones) refuses every request that offers some, and a run must not end on
 * that: `omega society run` offers its members tools to read the workspace, which they did not have before. So:
 *
 * - A model known to take none is offered none.
 * - A refused call is sent again without tools, and the member is told that it has none. A refusal is read from its
 *   words, or, on a model that has not yet answered a call with tools, from what happens: a bad-request answer whose
 *   call then succeeds without tools was about the tools, whatever it said.
 * - The Future AGI gateway may already have charged for a call it refused, so there no call is sent twice. A member that
 *   would be offered the read tools and nothing else gets none there until a call with tools has gone out, so its answer
 *   never hangs on them; after a refused call the later ones go without tools.
 */
import {
  isOneKeyFailoverForbidden,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { societyProviderRefusal } from "./member-output-check.js";
import { wrapModelCalls } from "./model-call-wrapper.js";
import { SOCIETY_RUN_READ_TOOL_NAMES } from "./run-read-tool-names.js";

/** What the run's report says when its members worked without tools because the model takes none. */
export const SOCIETY_RUN_NO_TOOLS_NOTE =
  "the model takes no tools, so members could not read this directory; check what the answer says about its files";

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

/** The answers of a server that read a request and did not take it. Not a refused key, a limit or an unknown model. */
const BAD_REQUEST: ReadonlySet<number> = new Set([400, 415, 422, 501]);

const instruction = (why: string): string =>
  `${why}, so you have none in this run: you cannot read files, search, run anything or ask another member, whatever is said above. When the task needs something only a file holds, say that you could not read it; never guess it.`;
const TAKES_NO_TOOLS = instruction("This model takes no tools");
const NO_TOOLS_OFFERED = instruction("No tools could be offered to you here");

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
  const none = inner.capabilities?.toolCalling?.value === "no";
  let refused = none;
  let stripped = false;
  let held = false;
  let offeredOthers = false;
  /** A request with tools was answered, so the model takes them: a later bad request is about something else. */
  let answered = false;
  /** The last request with tools was a bad one, and nobody knows yet whether the tools were why. */
  let suspected = false;

  /** The request to send first, and what its outcome says about the model. */
  const first = (request: ModelRequest) => {
    if ((request.tools?.length ?? 0) === 0) return { request };
    if (refused || suspected) {
      stripped = true;
      return { request: withoutTools(request, TAKES_NO_TOOLS), probing: !refused };
    }
    if (holdReads && !offeredOthers && !answered && onlyReads(request)) {
      held = true;
      return { request: withoutTools(request, NO_TOOLS_OFFERED) };
    }
    offeredOthers ||= !onlyReads(request);
    return { request, tools: true };
  };
  /** What to send after `error`, or undefined when the error stands. */
  const again = (request: ModelRequest, error: unknown): ModelRequest | undefined => {
    const said = refusesTools(error);
    if (!said && (answered || !isBadRequest(error))) return undefined;
    if (said) refused = true;
    else suspected = true;
    if (sendOnce || isOneKeyFailoverForbidden(error)) return undefined;
    stripped = true;
    return withoutTools(request, TAKES_NO_TOOLS);
  };
  /** A call without tools was answered after a suspicion: the tools were the reason. */
  const confirmed = (): void => {
    refused ||= suspected;
  };
  /** It failed too, so they were not, and the first error is the one to report. */
  const cleared = (own: unknown, original: unknown): unknown => {
    if (refused) return own;
    suspected = false;
    return original;
  };

  const generate: ModelProvider["generate"] = async (request) => {
    const sent = first(request);
    if (sent.tools !== true) {
      try {
        const response = await inner.generate(sent.request);
        if (sent.probing === true) confirmed();
        return response;
      } catch (error) {
        throw sent.probing === true ? cleared(error, error) : error;
      }
    }
    try {
      const response = await inner.generate(request);
      answered = true;
      return response;
    } catch (error) {
      const retry = again(request, error);
      if (retry === undefined) throw error;
      try {
        const response = await inner.generate(retry);
        confirmed();
        return response;
      } catch (second) {
        throw cleared(second, error);
      }
    }
  };
  const stream = async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const sent = first(request);
    if (sent.tools !== true) {
      try {
        yield* inner.stream!(sent.request);
        if (sent.probing === true) confirmed();
      } catch (error) {
        throw sent.probing === true ? cleared(error, error) : error;
      }
      return;
    }
    let begun = false;
    try {
      for await (const event of inner.stream!(request)) {
        begun ||= event.kind !== "model.stream.started";
        if (event.kind === "model.stream.completed") answered = true;
        yield event;
      }
    } catch (error) {
      const retry = begun ? undefined : again(request, error);
      if (retry === undefined) throw error;
      try {
        yield* inner.stream!(retry);
        confirmed();
      } catch (second) {
        throw cleared(second, error);
      }
    }
  };
  return {
    provider: wrapModelCalls(inner, { generate, stream }),
    refused: () => refused,
    note: () =>
      refused && stripped
        ? SOCIETY_RUN_NO_TOOLS_NOTE
        : held
          ? SOCIETY_RUN_TOOLS_NOT_OFFERED_NOTE
          : undefined,
  };
}

function onlyReads(request: ModelRequest): boolean {
  return request.tools.every((tool) => SOCIETY_RUN_READ_TOOL_NAMES.includes(tool.name));
}

function refusesTools(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TOOLS_REFUSED.test(message) && !ONE_TOOL.test(message);
}

/** A bad request that may be about its tools: not one the provider refused for its content, which is never sent again. */
function isBadRequest(error: unknown): boolean {
  const status =
    typeof error === "object" && error !== null && Object.hasOwn(error, "status")
      ? (error as { readonly status?: unknown }).status
      : undefined;
  return (
    typeof status === "number" &&
    BAD_REQUEST.has(status) &&
    societyProviderRefusal(error) === undefined
  );
}

function withoutTools(request: ModelRequest, why: string): ModelRequest {
  const {
    toolChoice: _toolChoice,
    parallelToolCalls: _parallel,
    toolSearch: _search,
    ...rest
  } = request;
  const [first, ...others] = request.messages;
  const messages =
    first?.role === "system" && typeof first.content === "string"
      ? [{ ...first, content: `${first.content}\n\n${why}` }, ...others]
      : [{ role: "system" as const, content: why }, ...request.messages];
  return { ...rest, tools: [], messages };
}
