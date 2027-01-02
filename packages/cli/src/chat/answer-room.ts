import {
  carryProviderRequestMask,
  estimateRequestTokens,
  modelErrorHttpStatus,
  type ModelProvider,
  type ModelRequest,
  type ModelUsage,
  requestLimitRefusal,
} from "@omega/core";
import { MODEL_WROTE } from "./model-wrote-words.js";
import { contextWindowForModel } from "./tui/context-ledger.js";

/** What a call asks for when Omega does not see how much is left: enough for a short answer. */
const SHORT_ANSWER_TOKENS = 1_024;
/** With less than this a call is not sent again: such an answer would be cut after a few lines, and paid. */
const LEAST_ANSWER_TOKENS = 256;
/** Maximum extra safety padding (in tokens) subtracted after provider usage calibration. */
const MAX_CALIBRATED_SAFETY_MARGIN_TOKENS = 2_048;

/**
 * Most servers count question and answer together and refuse a call whose output limit is more than the window leaves
 * beside the question. A limit that a person sets once, in the shell say, can be that large for one model and right for
 * another, and a long chat outgrows any limit. So such a call asks for what is left, where the window is known.
 *
 * When a server refuses the length all the same, the call goes once more. It asks for the most that the server names, and later
 * calls do so at once. It goes without a limit only when the server names no number but says that so long an answer is not
 * possible: then the answer ends before the person's limit by itself. Where the server speaks of the tokens of a minute or of
 * the credit, it goes with a smaller limit.
 *
 * A service can also refuse the setting itself. Where `takesNoLimit` is given, the chat then goes on without a limit and says so.
 *
 * A refusal of the Future AGI gateway often counts as sent, so a call through it is never sent again. Its limit is what the
 * window leaves for certain, as under a spend budget in core.
 *
 * `leaf` must be a wrapper the chat owns, because its functions are replaced. A request that carries no limit is not touched.
 */
export function keepRoomForQuestion(leaf: ModelProvider, takesNoLimit?: () => void): void {
  const { generate, stream } = leaf;
  const isManaged = leaf.billingSource === "managed";
  /** The last call that was refused with its limit and answered without one, and whether the service's count had set the limit. */
  let refused:
    | {
        readonly opening: string;
        readonly question: number;
        readonly limit: number;
        readonly isCounted: boolean;
      }
    | undefined;
  /** The service answered once without the setting that it had refused. */
  let isRefused = false;
  /** The most that the service lets the model write, once a call that asked for so much was answered. */
  let most = Number.POSITIVE_INFINITY;
  /** How many tokens the service counted for one that Omega estimated, in the conversation it answered last. */
  let counted: { readonly opening: string; readonly ratio: number } | undefined;
  const learn = (sent: ModelRequest, usage: ModelUsage | undefined): void => {
    const tokens = usage?.inputTokens;
    const question = questionTokens(sent, leaf);
    if (tokens === undefined || !(tokens > 0) || question < SHORT_ANSWER_TOKENS) return;
    counted = { opening: openingOf(sent), ratio: tokens / question };
  };

  const fitted = (asked: ModelRequest): ModelRequest => {
    if (asked.maxOutputTokens === undefined || leaf.honorsMaxOutputTokens === false) return asked;
    if (isRefused) return withLimit(asked, undefined);
    const limit = Math.min(asked.maxOutputTokens, most);
    const request = limit < asked.maxOutputTokens ? withLimit(asked, limit) : asked;
    const question = questionTokens(request, leaf);
    const window = leaf.limits?.contextTokens?.value;
    const isCounted = window !== undefined && counted?.opening === openingOf(request);
    // The same conversation has only grown since: what did not fit then does not fit now. A first count tells more.
    if (
      refused !== undefined &&
      (refused.isCounted || !isCounted) &&
      limit >= refused.limit &&
      question >= refused.question &&
      openingOf(request) === refused.opening
    )
      return withLimit(request, undefined);
    if (isManaged) {
      const room = window ?? contextWindowForModel(leaf.requestModel ?? leaf.id, leaf);
      const bytes = Buffer.byteLength(JSON.stringify([request.messages, request.tools]));
      const estimatedTokens = Math.max(question, Math.ceil(bytes / 3));
      return withLimit(request, Math.min(limit, Math.max(room - estimatedTokens - 64, SHORT_ANSWER_TOKENS)));
    }
    if (window === undefined) return request;
    const real = question * (isCounted ? (counted?.ratio ?? 1) : 1);
    if (real + limit <= window) return request;
    // Once calibrated against the provider's own reported input token count (`isCounted`),
    // bound the safety buffer so a near-full 200k window does not throw away 15k+ tokens of
    // real output headroom and starve reasoning/tool-call turns into repeated length stops.
    const margin = isCounted
      ? Math.min(Math.ceil(real * 0.02), MAX_CALIBRATED_SAFETY_MARGIN_TOKENS) + 64
      : Math.ceil(real * 0.1) + 64;
    const left = Math.floor(window - real - margin);
    // An answer cut for a wrong estimate is paid, and a refusal is not. So the first call of a conversation asks.
    if (left < SHORT_ANSWER_TOKENS && !isCounted) return request;
    return withLimit(request, Math.min(limit, Math.max(left, SHORT_ANSWER_TOKENS)));
  };
  /** The call to send in place of the refused one; undefined when its limit was not the reason. */
  const again = (sent: ModelRequest, error: unknown): ModelRequest | undefined => {
    const limit = sent.maxOutputTokens;
    if (limit === undefined || isManaged || sent.signal?.aborted === true) return undefined;
    if (takesNoLimit !== undefined && refusesSetting(error)) return withLimit(sent, undefined);
    const left = answerLeftBy(error, limit);
    if (left === undefined) return undefined;
    if (left === "less than asked") return withLimit(sent, undefined);
    return left >= LEAST_ANSWER_TOKENS && left < limit ? withLimit(sent, left) : undefined;
  };
  const answered = (sent: ModelRequest, next: ModelRequest, error: unknown): void => {
    const { maxOutputTokens: limit } = sent;
    const status = modelErrorHttpStatus(error);
    if (limit === undefined) return;
    if (refusesSetting(error)) {
      if (!isRefused) takesNoLimit?.();
      isRefused = true;
    } else if (next.maxOutputTokens === undefined)
      refused = {
        opening: openingOf(sent),
        question: questionTokens(sent, leaf),
        limit,
        isCounted: counted?.opening === openingOf(sent),
      };
    else if (status === 400 || status === 422) most = next.maxOutputTokens; // the minute and the credit change
  };

  leaf.generate = async (request) => {
    const sent = fitted(request);
    let next: ModelRequest | undefined;
    let refusal: unknown;
    try {
      const response = await generate.call(leaf, sent);
      learn(sent, response.usage);
      return response;
    } catch (error) {
      next = again(sent, error);
      if (next === undefined) throw error;
      refusal = error;
    }
    const response = await generate.call(leaf, next);
    answered(sent, next, refusal);
    learn(next, response.usage);
    return response;
  };
  if (stream === undefined) return;
  leaf.stream = async function* (request) {
    const sent = fitted(request);
    let next: ModelRequest | undefined;
    let refusal: unknown;
    let started = false;
    let begun = false;
    try {
      for await (const event of stream.call(leaf, sent)) {
        if (event.kind === "model.stream.started") started = true;
        else begun = true;
        if (event.kind === "model.stream.completed") learn(sent, event.response?.usage);
        yield event;
      }
      return;
    } catch (error) {
      next = begun ? undefined : again(sent, error);
      if (next === undefined) throw error;
      refusal = error;
    }
    let isAnswered = false;
    for await (const event of stream.call(leaf, next)) {
      if (event.kind !== "model.stream.started") {
        if (!isAnswered) answered(sent, next, refusal);
        isAnswered = true;
        if (event.kind === "model.stream.completed") learn(next, event.response?.usage);
      } else if (started) continue;
      yield event;
    }
  };
}

/** Four characters a token, images by their size: the chat's usual estimate. */
function questionTokens(request: ModelRequest, leaf: ModelProvider): number {
  return estimateFor(request.messages, 0, request.tools, leaf.requestModel ?? leaf.id).inputTokens;
}
const estimateFor: (
  ...input: [...Required<Parameters<typeof estimateRequestTokens>>, model: string]
) => ReturnType<typeof estimateRequestTokens> = estimateRequestTokens; // the last one says how an image is counted

/** The first message of the person: it tells one conversation from another. */
function openingOf(request: ModelRequest): string {
  return JSON.stringify(request.messages.find(({ role }) => role === "user")?.content ?? "");
}

function withLimit(request: ModelRequest, limit: number | undefined): ModelRequest {
  const { maxOutputTokens: _asked, ...rest } = request;
  return carryProviderRequestMask(
    request,
    limit === undefined ? rest : { ...rest, maxOutputTokens: limit },
  );
}

/** The names that providers give the output a call asks for. */
const ASKED_OUTPUT =
  /max_(?:completion_|output_|new_)?tokens|maxOutputTokens|maximum tokens you requested/iu;
/** How a service says that it does not know the setting. */
const NOT_KNOWN =
  /\b(?:unsupported|unrecognized|unknown|unexpected|extra) (?:\w+ )?(?:parameters?|arguments?|fields?|keys?|inputs?|names?)\b|not (?:supported|permitted|allowed|recognized)|does not support/iu;
/** How a provider says that a number is too large. Only these words count: others can come after the model has written. */
const TOO_LARGE =
  /too (?:large|big|high|long)|at most|up to \d|no more than|less than|smaller than|larger than the|(?:must|should|can) ?not exceed|(?<!output )exceeds the|(?:above|beyond) [\d,]+ (?:is|are) not|maximum (?:allowed|value|context|output|number|of)|<=|≤/iu;
/** The most tokens of an answer that a refusal names: "at most 8192", "<= 8192", "[1, 8192]", "in the range 1 to 8192", and as Gemini and Bedrock say it. */
const LONGEST_ANSWER =
  /max_(?:completion_|output_|new_)?tokens\b.*(?:\bat most |\b(?:above|beyond) (?=[\d,]+ (?:is|are) not)|<= ?|≤ ?|\[\d+, ?|\brange (?:from )?\d+ (?:to|and|-) )(\d{1,3}(?:,\d{3})+|\d+)|\bmodel limit of (\d+)|\bto (\d+) \(exclusive\)/isu;
/** Words of a sum of question and answer: its number is no end of an answer. */
const OF_BOTH = /\+|\binputs?\b|\bprompt\b|\bcontext\b|\btotal\b/iu;

/** The most that the service lets the model write, by its refusal. A smaller number counts something else, "at most 20 images" say. */
function mostNamed(error: unknown): number | undefined {
  const words = wordsOf(error);
  const [, end, bedrock, gemini] = LONGEST_ANSWER.exec(words) ?? [];
  const named = Number((end ?? bedrock ?? gemini)?.replaceAll(",", ""));
  if (!(named >= SHORT_ANSWER_TOKENS) || OF_BOTH.test(words)) return undefined;
  return gemini === undefined ? named : named - 1;
}

/** Whether the service refused the setting itself, before the model wrote. */
function refusesSetting(error: unknown): boolean {
  const status = modelErrorHttpStatus(error);
  const words = wordsOf(error);
  return (
    (status === 400 || status === 422) &&
    ASKED_OUTPUT.test(words) &&
    NOT_KNOWN.test(words) &&
    !TOO_LARGE.test(words) &&
    !MODEL_WROTE.test(words)
  );
}

/** Anthropic's words for question and limit together, also where another service passes them on. */
const CONTEXT_LIMIT = /exceed context limit/iu;

/**
 * How long an answer the refusal of a call leaves room for; undefined when its limit was not the reason, or when the model
 * may have written already. "less than asked": question and answer are more than the window, or the limit is more than the
 * model writes. A number where the refusal names that end, or where a minute (413) or the credit (402) is too small.
 */
function answerLeftBy(error: unknown, limit: number): number | "less than asked" | undefined {
  const words = wordsOf(error);
  if (MODEL_WROTE.test(words)) return undefined;
  if (requestLimitRefusal(error)?.cause === "context_length" || CONTEXT_LIMIT.test(words))
    return "less than asked";
  switch (modelErrorHttpStatus(error)) {
    case 400:
    case 422: {
      const most = mostNamed(error);
      if (most !== undefined) return most < limit ? most : undefined;
      return ASKED_OUTPUT.test(words) && TOO_LARGE.test(words) ? "less than asked" : undefined;
    }
    case 402: {
      if (!ASKED_OUTPUT.test(words)) return undefined;
      const pays = /\bafford (\d+)/iu.exec(words);
      return pays === null ? SHORT_ANSWER_TOKENS : Number(pays[1]);
    }
    case 413: {
      if (!/\btokens?\b/iu.test(words)) return undefined;
      const minute = /\blimit:? (\d+)\D+requested:? (\d+)/iu.exec(words);
      return minute === null
        ? SHORT_ANSWER_TOKENS
        : limit - (Number(minute[2]) - Number(minute[1]));
    }
    default:
      return undefined;
  }
}

/** The messages of an error and of what caused it. */
function wordsOf(error: unknown): string {
  const words: string[] = [];
  for (let at = error, depth = 0; at instanceof Error && depth < 8; at = at.cause, depth += 1)
    words.push(at.message);
  return words.join("\n");
}
