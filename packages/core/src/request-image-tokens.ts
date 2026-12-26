/**
 * Takes the images out of a request and says what they cost: a vendor counts an image by its size in pixels, never by
 * the length of its base64 text (see `image-token-bound.ts`). What is left is text and counts as text.
 *
 * Only an image whose size can be read leaves the request. The text of any other one stays in it and still counts, with
 * as much on top as the model's largest image needs. A PDF or a video in an image's place stays as it is.
 *
 * What a provider reports for a request teaches the count for the next one ({@link learnImageCosts}).
 */
import {
  hasImageTokenRule,
  type ImageDimensions,
  imageContextTokens,
  imageDimensionsFromBase64,
  imageTokenUpperBound,
} from "./image-token-bound.js";
import { ownField } from "./own-fields.js";
import type { ContentPart, JsonObject, JsonValue, Message } from "./types.js";

/**
 * The ids of the models that may answer a request. An `undefined` one is always the same model, but its name says
 * nothing (an Azure deployment). An empty list: any model may answer, and another one the next time.
 */
export type AnsweringModels = readonly (string | undefined)[];

/** What the answers to one provider object taught about its images. It lives as long as that object: in a chat, for the chat. */
interface ImageCosts {
  /**
   * What an image counts by: the `rule` known for the model; what the `answers` proved, for a model without a rule or whose
   * rule an answer refuted; the `dearest` rule known, once not always the same model answers. It only goes that way.
   */
  by: "rule" | "answers" | "dearest";
  /** The model that the last answer names, and whether another one was named before. */
  answeredBy?: string;
  severalAnswer: boolean;
  /**
   * By size and detail: what one image can have cost at the most in a request with that many images. With more images in a
   * request some models make each one smaller, so a proof holds for requests with as many or more.
   */
  readonly proofs: Map<string, readonly { readonly images: number; readonly tokens: number }[]>;
  /** What a request with images had beyond its count where the images cannot be the cause. It never goes down. */
  beside: number;
  /** The most image tokens of a request that taught `beside`: a surplus with more of them is the images'. */
  besideWith: number;
  readonly tallies: WeakMap<object, ImageTally>;
}

/** What the images of one request count, and how many there are of each size and detail that can be learned. */
interface ImageTally {
  /** Without `beside`. */
  readonly tokens: number;
  /** The same, had the images counted by the proofs there are. */
  readonly proven: number;
  readonly beside: number;
  /** Every image counts as the dearest rule has it: none can cost more. */
  readonly atMost: boolean;
  readonly images: number;
  /** One model answers every request, so its images can be learned. */
  readonly learns: boolean;
  readonly kinds: ReadonlyMap<string, { readonly images: number; readonly size: ImageDimensions }>;
}

/** By a provider's `hardBudget` object, which every wrapper of the provider hands on. */
const costsOf = new WeakMap<object, ImageCosts>();
const MAX_KINDS = 500;
/** No proof counts less: what Grok charges for a large image, and more than most models for a screenshot. */
const LEAST_PROVEN = 1_792;

function imageCosts(owner: object): ImageCosts {
  const known = costsOf.get(owner);
  if (known !== undefined) return known;
  const costs: ImageCosts = {
    by: "rule",
    severalAnswer: false,
    proofs: new Map(),
    beside: 0,
    besideWith: Number.POSITIVE_INFINITY,
    tallies: new WeakMap(),
  };
  costsOf.set(owner, costs);
  return costs;
}

/** `outer`, the `hardBudget` of a provider that sends through another one, learns together with that one's. */
export function shareImageCosts(outer: object, inner: object): void {
  costsOf.set(outer, imageCosts(inner));
}

/**
 * Counts the images of one request that `owner`, a provider's `hardBudget`, estimates: by the rule known for the model, or
 * by what its answers proved ({@link learnImageCosts}). Without either, an image counts as the dearest rule known has it.
 */
export function imageCounter(
  models: AnsweringModels,
  owner?: object,
  request?: object,
): {
  /** `inBody`: the length of its text, for an image that stays in the request and counts there already. */
  readonly count: (size: ImageDimensions | undefined, detail?: unknown, inBody?: number) => void;
  /** The tokens of all images counted, asked for once, after the last one. */
  readonly tokens: () => number;
} {
  const costs = owner === undefined || request === undefined ? undefined : imageCosts(owner);
  const counted: {
    readonly size: ImageDimensions | undefined;
    readonly kind: string;
    readonly inBody: number;
  }[] = [];
  const kinds = new Map<string, { images: number; readonly size: ImageDimensions }>();
  const ruled = models.length > 0 && models.every((model) => hasImageTokenRule(model));
  const learns = models.length === 1;
  return {
    count: (size, detail, inBody = 0) => {
      const kind =
        size === undefined
          ? ""
          : `${size.width}x${size.height} ${typeof detail === "string" ? detail : ""}`;
      counted.push({ size, kind, inBody });
      if (size !== undefined) kinds.set(kind, { images: (kinds.get(kind)?.images ?? 0) + 1, size });
    },
    tokens: () => {
      if (counted.length === 0) return 0;
      const images = counted.length;
      const byRule = ruled && (costs === undefined || costs.by === "rule");
      let tokens = 0;
      let proven = 0;
      let dearest = 0;
      for (const { size, kind, inBody } of counted) {
        const most = imageTokenUpperBound(undefined, size);
        const rule = ruled
          ? Math.max(...models.map((model) => imageTokenUpperBound(model, size)))
          : 0;
        const proofs =
          learns && costs !== undefined && costs.by !== "dearest"
            ? (costs.proofs.get(kind) ?? [])
            : [];
        const usable = proofs
          .filter((proof) => proof.images <= images)
          .map((proof) => proof.tokens);
        const proof = Math.max(rule, Math.min(most, ...usable));
        tokens += Math.max(0, (byRule ? rule : proof) - inBody);
        proven += Math.max(0, proof - inBody);
        dearest += Math.max(0, Math.max(rule, most) - inBody);
      }
      const beside = costs?.beside ?? 0;
      if (request !== undefined) {
        costs?.tallies.set(request, {
          tokens,
          proven,
          beside,
          atMost: tokens >= dearest,
          images,
          learns,
          kinds,
        });
      }
      return tokens + beside;
    },
  };
}

/**
 * Learns from an answer. `held` is what the limit counted for `request`, `reported` the input tokens the provider says
 * it had, and `answeredBy` the model it names.
 *
 * The images of one size in a request cost the same, so one of them cost at most `reported` divided by their number: a
 * proof. A report below what models charge is not believed.
 *
 * A report above `held` means that something counted too low.
 * - The images, where they are a good part of what was held: a rule is refuted, and from now on the answers count. If the
 *   proofs of the answers are refuted too, not always the same model answers, and the dearest rule known holds for good.
 * - Something else, where the images are a small part or cannot cost more, such as a prompt that a gateway adds: it is added
 *   to every later request with images. If a request with more image tokens is above `held` again, it was the images after all.
 */
export function learnImageCosts(
  owner: object | undefined,
  request: object,
  held: number,
  reported: number | undefined,
  answeredBy: string | undefined,
): void {
  if (owner === undefined) return;
  const costs = imageCosts(owner);
  if (answeredBy !== undefined) {
    if (costs.answeredBy !== undefined && costs.answeredBy !== answeredBy)
      costs.severalAnswer = true;
    costs.answeredBy = answeredBy;
  }
  if (costs.severalAnswer) {
    if (costs.by === "answers") costs.by = "dearest";
    costs.proofs.clear();
  }
  const tally = costs.tallies.get(request);
  if (tally === undefined || reported === undefined || !(reported > 0)) return;
  if (reported > held) {
    if (tally.atMost || (tally.tokens * 4 < held && tally.tokens <= costs.besideWith)) {
      costs.besideWith =
        costs.beside === 0 ? tally.tokens : Math.max(costs.besideWith, tally.tokens);
      costs.beside = Math.max(costs.beside, tally.beside + Math.ceil(reported - held));
      return;
    }
    // By the proofs of earlier answers it would not have been too low: then the rule is wrong, and the answers count.
    if (costs.by !== "dearest")
      costs.by = reported > held - tally.tokens + tally.proven ? "dearest" : "answers";
  }
  if (costs.severalAnswer || !tally.learns) {
    if (costs.by === "answers") costs.by = "dearest";
    return;
  }
  if (costs.by === "dearest") return;
  for (const [kind, { images, size }] of tally.kinds) {
    const tokens = Math.max(LEAST_PROVEN, imageContextTokens(size), Math.ceil(reported / images));
    const proofs = costs.proofs.get(kind) ?? [];
    if (proofs.length === 0 && costs.proofs.size >= MAX_KINDS) continue;
    if (proofs.some((proof) => proof.images <= tally.images && proof.tokens <= tokens)) continue;
    // What the new proof makes useless goes: one for as many or more images that says no less.
    const kept = proofs.filter((proof) => proof.images < tally.images || proof.tokens < tokens);
    costs.proofs.set(kind, [...kept, { images: tally.images, tokens }]);
  }
}

/** Reads one image's source, a URL or base64 text: what stays in the request for it. */
type ReadSource = (source: string, detail?: unknown) => string;

function imageReader(
  models: AnsweringModels,
  owner?: object,
  request?: object,
): {
  readonly read: ReadSource;
  readonly tokens: () => number;
} {
  const { count, tokens } = imageCounter(models, owner, request);
  return {
    tokens,
    read: (source, detail) => {
      const data = /^data:([^,;]*)/i.exec(source);
      if (data !== null && /^(?:application|audio|text|video)\//i.test(data[1]!)) return source;
      // `JVBERi0` is `%PDF-` as base64.
      if (source.startsWith("JVBERi0", data === null ? 0 : source.indexOf(",") + 1)) return source;
      const remote = data === null && /^[a-z][a-z0-9+.-]*:/i.test(source);
      const size = remote ? undefined : imageDimensionsFromBase64(source);
      count(size, detail, size !== undefined || remote ? 0 : source.length);
      return size === undefined ? source : "";
    },
  };
}

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One content part as it goes on the wire (Chat Completions, Anthropic, Bedrock Converse or Gemini), its image read. */
function readWirePart(part: JsonValue, read: ReadSource): JsonValue {
  if (!isObject(part)) return part;
  if (part.type === "image_url") {
    const at = part.image_url;
    if (typeof at === "string") return { ...part, image_url: read(at) };
    const url = isObject(at) ? ownField(at, "url") : undefined;
    return isObject(at) && typeof url === "string"
      ? { ...part, image_url: { ...at, url: read(url, at.detail) } }
      : part;
  }
  if (part.type === "image" && isObject(part.source) && typeof part.source.data === "string") {
    return { ...part, source: { ...part.source, data: read(part.source.data) } };
  }
  if (part.type === "tool_result" && Array.isArray(part.content))
    return { ...part, content: readWireParts(part.content, read) };
  if (isObject(part.toolResult) && Array.isArray(part.toolResult.content)) {
    return {
      ...part,
      toolResult: { ...part.toolResult, content: readWireParts(part.toolResult.content, read) },
    };
  }
  if (isObject(part.image) && isObject(part.image.source)) {
    const { bytes, s3Location } = part.image.source;
    if (typeof bytes === "string")
      return { ...part, image: { ...part.image, source: { bytes: read(bytes) } } };
    if (isObject(s3Location) && typeof s3Location.uri === "string") read(s3Location.uri);
    return part;
  }
  if (
    isObject(part.inlineData) &&
    typeof part.inlineData.data === "string" &&
    /^image\//i.test(String(part.inlineData.mimeType))
  ) {
    return { ...part, inlineData: { ...part.inlineData, data: read(part.inlineData.data) } };
  }
  if (
    isObject(part.fileData) &&
    typeof part.fileData.fileUri === "string" &&
    /^image\//i.test(String(part.fileData.mimeType))
  )
    read(part.fileData.fileUri);
  return part;
}

function readWireParts(parts: readonly JsonValue[], read: ReadSource): JsonValue[] {
  return parts.map((part) => readWirePart(part, read));
}

/**
 * A request body as a provider sends it, without its images, and the most tokens one of `models` is charged for them. Images are
 * looked for only where a provider puts one: the arguments of a tool call that look like an image part stay text.
 * An image by URL that the Anthropic provider sends is not counted here: that provider adds it itself.
 * `owner` and `request`: see {@link imageCounter}.
 */
export function withoutBodyImages(
  body: JsonObject,
  models: AnsweringModels,
  owner?: object,
  request?: object,
): { readonly body: JsonObject; readonly tokens: number } {
  const { read, tokens } = imageReader(models, owner, request);
  const list = Array.isArray(body.messages) ? "messages" : "contents";
  const messages = body[list];
  if (!Array.isArray(messages)) return { body, tokens: 0 };
  const readMessage = (message: JsonValue): JsonValue => {
    if (!isObject(message)) return message;
    return {
      ...message,
      ...(Array.isArray(message.content) ? { content: readWireParts(message.content, read) } : {}),
      ...(Array.isArray(message.parts) ? { parts: readWireParts(message.parts, read) } : {}),
      // Ollama: the images of a message, each a base64 text.
      ...(Array.isArray(message.images)
        ? {
            images: message.images.map((image) =>
              typeof image === "string" ? read(image) : image,
            ),
          }
        : {}),
    };
  };
  const without = { ...body, [list]: messages.map(readMessage) };
  return { body: without, tokens: tokens() };
}

/** Messages before any provider wrote them, without their images, and the most tokens `model` is charged for these. */
export function withoutMessageImages(
  messages: readonly Message[],
  model: string | undefined,
): { readonly messages: readonly Message[]; readonly tokens: number } {
  const { read, tokens } = imageReader([model]);
  const without = messages.map((message) => {
    if (!Array.isArray(message.content) || !message.content.some((part) => part.type === "image"))
      return message;
    const content = message.content.map((part): ContentPart => {
      if (part.type !== "image") return part;
      const url = ownField(part, "url"); // as on the wire, it wins over data
      if (url !== undefined) {
        const { data: _data, ...rest } = part;
        return { ...rest, url: read(url) };
      }
      return part.data === undefined ? part : { ...part, data: read(part.data) };
    });
    return { ...message, content };
  });
  return { messages: without, tokens: tokens() };
}
