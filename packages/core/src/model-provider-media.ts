import { withoutRefusedRunCap } from "./model-chain-output-cap.js";
import { composeProviderText, carryProviderRequestMask } from "./provider-secret-mask.js"; import type {
  ContentPart,
  JsonObject,
  Message,
  Modality,
  ModelProvider,
  ModelRequest
} from "./types.js";

/**
 * A tool-result media contract is satisfied only by the intersection of the model's input
 * modalities and the transport's tool-role preservation capability. Both declarations are
 * required so wrappers and custom providers fail closed when the latter is absent.
 */
export function providerSupportsToolResultMedia(
  provider: ModelProvider,
  required: readonly Modality[]
): boolean {
  if (required.length === 0) return true;
  const supported = new Set(provider.supports);
  const toolResultMedia = new Set(provider.toolResultMedia ?? []);
  // A `search_result` is text with a source: the transport's declaration is enough, with no input modality to match.
  return required.every((modality) => (modality === "search_result" || supported.has(modality)) && toolResultMedia.has(modality));
}

/**
 * Project a request immediately before provider egress. Unsupported binary tool results become
 * explicit text placeholders while assistant tool calls and tool-result ids remain untouched.
 * The persistent runtime transcript and caller-owned request are never mutated, so switching back
 * to a capable provider can still replay the original pixels.
 */
export function projectModelRequestForProviderToolResultMedia(
  provider: ModelProvider,
  request: ModelRequest
): ModelRequest {
  request = withoutRefusedRunCap(provider, request);
  let messagesChanged = false;
  const messages = request.messages.map((message) => {
    if (message.role !== "tool" || typeof message.content === "string") return message;

    const unsupported = message.content.some(
      (part) => part.type !== "text" && !providerSupportsToolResultMedia(provider, [part.type])
    );
    if (!unsupported) return message;

    messagesChanged = true;
    const hasSupportedStructuredPart = message.content.some(
      (part) => part.type !== "text" && providerSupportsToolResultMedia(provider, [part.type])
    );
    if (!hasSupportedStructuredPart) {
      return {
        ...message,
        content: composeProviderText(message, message.content
          .map((part) => part.type === "text" ? part.text : toolResultPartText(part))
          , "\n")
      };
    }

    return {
      ...message,
      content: message.content.map((part): ContentPart =>
        part.type === "text" || providerSupportsToolResultMedia(provider, [part.type])
          ? part
          : { type: "text", text: toolResultPartText(part) }
      )
    };
  });

  let toolsChanged = false;
  const requestTools = request.tools ?? [];
  const tools = requestTools.filter((tool) => {
    const required = toolResultMediaRequirementFromSchema(tool.metadata);
    const admitted = providerSupportsToolResultMedia(provider, required);
    if (!admitted) toolsChanged = true;
    return admitted;
  });

  return messagesChanged || toolsChanged
    ? carryProviderRequestMask(request, { ...request, messages, ...(toolsChanged ? { tools } : {}) })
    : request;
}

/**
 * What a provider that cannot carry a tool-result part receives in its place: a `search_result` is text, so it goes
 * as its text blocks; any other part goes as the media placeholder.
 */
function toolResultPartText(part: Exclude<ContentPart, { readonly type: "text" }>): string {
  return part.type === "search_result"
    ? composeProviderText(part, [part.content.map((block) => block.text).join("\n")])
    : toolResultMediaPlaceholder(part);
}

export function toolResultMediaPlaceholder(part: Exclude<ContentPart, { readonly type: "text" }>, why = "unsupported transport"): string {
  // Never preserve `url`: it may itself be a multi-megabyte data URL and would defeat projection.
  // Runtime callers can also be untyped JavaScript, so neither the discriminant nor MIME label is
  // trusted. Canonicalize both to a bounded vocabulary instead of turning a malicious metadata
  // field into a text-channel exfiltration path.
  const rawType = (part as { readonly type?: unknown }).type;
  const type = rawType === "image" || rawType === "audio" || rawType === "video" ||
    rawType === "file" || rawType === "event"
    ? rawType
    : "media";
  const rawMimeType = (part as { readonly mimeType?: unknown }).mimeType;
  const mimeType = typeof rawMimeType === "string" &&
    rawMimeType.length <= 127 &&
    /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,62}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,94}$/.test(rawMimeType)
    ? rawMimeType
    : "unknown";
  return composeProviderText(part, [`[${type}:${mimeType} omitted: ${why}]`]);
}

/** Why a tool-result media block was replaced after a provider refused the request that carried it. */
export const TOOL_RESULT_MEDIA_REFUSED = "the model provider refused media in tool results";

/**
 * HTTP statuses that read as "this request's content was refused" (400 bad request, 402 payment required, which some
 * relays return for media they will not carry, 413 too large, 415 unsupported media, 422 a form it does not take).
 */
const REFUSES_CONTENT: readonly number[] = [400, 402, 413, 415, 422];
/** With these a server may mean the content too. 502 and above come from what stands between, or say "later". */
const MAY_MEAN_CONTENT: readonly number[] = [404, 500, 501];
/** The error text holds the body as it came. A page of HTML is from a proxy, and its style and links name images too. */
const IS_A_PAGE = /<html|<!doctype/iu;
/** The word by itself, not a part of a model's name (`gemini-3-flash-image`), of a style or of a path. */
const NAMES_IMAGES =
  /(?<![\w./-])(?:images?|image_url|input_image|multi-?modal|mmproj)(?![\w-])/iu;
/** A no, or what it supports. The bare word also stands in "please retry, or contact support", and that fault passes. */
const SAYS_NO =
  /(?:\bnot|n't|\bcannot|\bcan not)\s+(?:be\s+)?(?:support|accept|allow)|\bunsupported\b|\bsupports?\s+(?:image|multi-?modal)|\bmmproj\b|\bnot an? multi-?modal|\bmissing data required\b/iu;
/** Structural tool-call pairing errors are protocol defects, never tool-result media rejections. */
const STRUCTURAL_TOOL_PAIRING_ERROR =
  /no tool call found for function call output|unexpected `tool_use_id`|tool_use ids were found without `tool_result`|tool_call_id.*not found|call_id.*not found/iu;

/**
 * Whether a request that carried media in its tool results was refused for that media. 401, 403 and 429 are about the
 * caller or the rate, so stripping media would not change the answer. A 404, 500 or 501 is about the route or the server,
 * unless it says in words that images are not taken: OpenRouter says with 404 that no endpoint supports image input, and
 * llama.cpp says it with 500. Left alone, the image would go along with every later request of the conversation, and each
 * would fail. A yes here is necessary, not sufficient: the runtime still honours the one-key gateway's replay veto, so on
 * that gateway only a generic (no-code) 400 it marks undispatched degrades, and any other gateway refusal fails the run.
 */
export function refusesToolResultMedia(status: number | undefined, error: unknown): boolean {
  if (status === undefined) return false;
  try {
    const words = error instanceof Error ? error.message : "";
    if (STRUCTURAL_TOOL_PAIRING_ERROR.test(words)) return false;
    if (REFUSES_CONTENT.includes(status)) return true;
    if (!MAY_MEAN_CONTENT.includes(status)) return false;
    return !IS_A_PAGE.test(words) && NAMES_IMAGES.test(words) && SAYS_NO.test(words);
  } catch {
    return false;
  }
}

/**
 * Replace every image, audio, video or file part inside a tool message with a short text note. Other messages,
 * text and event parts, tool-call ids and message order stay as they are; an unchanged message keeps its identity.
 */
export function stripToolResultMedia(
  messages: readonly Message[],
  why = TOOL_RESULT_MEDIA_REFUSED
): { readonly messages: Message[]; readonly replaced: number } {
  let replaced = 0;
  const out = messages.map((message) => {
    if (message.role !== "tool" || typeof message.content === "string") return message;
    if (!message.content.some(isToolResultMediaPart)) return message;
    return {
      ...message,
      content: message.content.map((part): ContentPart => {
        if (!isToolResultMediaPart(part)) return part;
        replaced += 1;
        return { type: "text", text: toolResultMediaPlaceholder(part, why) };
      })
    };
  });
  return { messages: out, replaced };
}

function isToolResultMediaPart(part: ContentPart): part is Exclude<ContentPart, { readonly type: "text" | "event" }> {
  return part.type === "image" || part.type === "audio" || part.type === "video" || part.type === "file";
}

/** Safe text-only rendering for direct provider serializers that cannot carry tool-result media. */
export function toolResultMessageToSafeText(message: Message): string {
  if (typeof message.content === "string") return composeProviderText(message, [message.content]);
  return composeProviderText(message, message.content
    .map((part) => part.type === "text" ? part.text : toolResultPartText(part))
    , "\n");
}

function toolResultMediaRequirementFromSchema(metadata: JsonObject | undefined): Modality[] {
  const annotations = metadata?.annotations;
  if (!isJsonObject(annotations)) return [];
  const resultMedia = annotations.resultMedia;
  if (!Array.isArray(resultMedia)) return [];
  return resultMedia.filter((value): value is Modality =>
    value === "text" || value === "image" || value === "audio" || value === "video" || value === "file" || value === "event"
  );
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
