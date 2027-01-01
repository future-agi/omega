/**
 * How many input tokens one image costs. Three answers, for three uses:
 * - {@link imageTokenUpperBound}: the most a named model is charged, by its vendor's published rule. For a spend limit,
 *   which must never count less than is paid. A model with no published rule gets the worst case below.
 * - {@link responsesImageTokenUpperBound}: the worst case across the models OpenAI documents, not the cost of any one model.
 * - {@link imageContextTokens}: about what a current model counts, for the size of a chat, where no model is at hand.
 *
 * OpenAI image-input docs (read 2026-10-02 and 2026-12-25, https://developers.openai.com/api/docs/guides/images-vision):
 * - Patch-based models: patches = ceil(w/32) * ceil(h/32), resized down to a per-model patch budget;
 *   a request whose patch count still exceeds 30,000 is rejected. Tokens = patches * a per-model
 *   multiplier; the largest documented multiplier is 2.46 (gpt-4.1-nano).
 * - Tile-based models: fit into 2048x2048, shortest side down to 768, then base + per-tile tokens per
 *   512px tile; the largest documented rates are gpt-4o-mini's 2,833 base + 5,667 per tile.
 * Resizing only ever shrinks an image, so the raw dimensions give an upper bound for both schemes.
 */

const PATCH_SIDE = 32;
const MAX_PATCHES = 30_000;
const MAX_PATCH_MULTIPLIER = 2.46;
const TILE_SIDE = 512;
const MAX_TILE_BASE_TOKENS = 2_833;
const MAX_TILE_TOKENS = 5_667;

/** Image size in pixels, read from an encoded image's header. */
export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

/** The bound for an image whose size is unknown (a URL, or bytes this parser cannot read). */
export const RESPONSES_IMAGE_TOKEN_CEILING = Math.max(
  Math.ceil(MAX_PATCHES * MAX_PATCH_MULTIPLIER),
  MAX_TILE_BASE_TOKENS + MAX_TILE_TOKENS * tileCount(768, 2048)
);

/** Upper bound on one image's input tokens; `undefined` dimensions use {@link RESPONSES_IMAGE_TOKEN_CEILING}. */
export function responsesImageTokenUpperBound(dimensions: ImageDimensions | undefined): number {
  if (dimensions === undefined) {
    return RESPONSES_IMAGE_TOKEN_CEILING;
  }
  const { width, height } = dimensions;
  const patches = Math.min(MAX_PATCHES, Math.ceil(width / PATCH_SIDE) * Math.ceil(height / PATCH_SIDE));
  const patchTokens = Math.ceil(patches * MAX_PATCH_MULTIPLIER);
  const tileTokens = MAX_TILE_BASE_TOKENS + MAX_TILE_TOKENS * scaledTileCount(width, height);
  return Math.min(RESPONSES_IMAGE_TOKEN_CEILING, Math.max(patchTokens, tileTokens));
}

function scaledTileCount(width: number, height: number): number {
  let w = width;
  let h = height;
  const fit = Math.min(1, 2048 / Math.max(w, h));
  w *= fit;
  h *= fit;
  const shortest = Math.min(w, h);
  if (shortest > 768) {
    const shrink = 768 / shortest;
    w *= shrink;
    h *= shrink;
  }
  return tileCount(Math.max(1, Math.ceil(w)), Math.max(1, Math.ceil(h)));
}

function tileCount(width: number, height: number): number {
  return Math.ceil(width / TILE_SIDE) * Math.ceil(height / TILE_SIDE);
}

/** The most tokens a family of models counts for an image of a size, and for one whose size is not known. */
interface ImageTokenRule {
  readonly tokens: (size: ImageDimensions) => number;
  readonly unknownSize: number;
}

const grid = ({ width, height }: ImageDimensions, side: number): number => Math.ceil(width / side) * Math.ceil(height / side);

const patchRule = (multiplier: number): ImageTokenRule => ({
  tokens: (size) => Math.ceil(Math.min(MAX_PATCHES, grid(size, PATCH_SIDE)) * multiplier),
  unknownSize: Math.ceil(MAX_PATCHES * multiplier)
});
const tileRule = (base: number, perTile: number): ImageTokenRule => ({
  tokens: ({ width, height }) => base + perTile * scaledTileCount(width, height),
  unknownSize: base + perTile * tileCount(768, 2048)
});

const GPT_PATCH_RULE = patchRule(1.2);
/** OpenAI's own rows, by exact model name (the page above). They hold for every `detail`, which only ever shrinks an image. */
const OPENAI_RULES: ReadonlyMap<string, ImageTokenRule> = new Map([
  ...["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.2", "gpt-5-mini"]
    .map((name) => [name, GPT_PATCH_RULE] as const),
  ["gpt-5-nano", patchRule(1.5)],
  ["gpt-4.1-mini", patchRule(1.62)],
  ["o4-mini", patchRule(1.72)],
  ["gpt-4.1-nano", patchRule(MAX_PATCH_MULTIPLIER)],
  ["gpt-5.1", tileRule(70, 140)],
  ["gpt-5", tileRule(70, 140)],
  ["gpt-4o", tileRule(85, 170)],
  ["gpt-4.1", tileRule(85, 170)],
  ["o1", tileRule(75, 150)],
  ["o1-pro", tileRule(75, 150)],
  ["o3", tileRule(75, 150)],
  ["gpt-4o-mini", tileRule(MAX_TILE_BASE_TOKENS, MAX_TILE_TOKENS)]
]);
/**
 * The GPT-6 models that take images and have no row on the page. Every GPT model since 5.2 that it lists is counted in
 * patches at 1.2, and a guide of 2026-12-24 records about 2,300 tokens for a 1419x1328 screenshot on GPT-6.3 Astra, which is
 * 1.2 too (https://help.apiyi.com/en/gpt-6-3-astra-multi-image-boundary-cost-guide-en.html). These models get the page's
 * largest multiplier, twice that. A model that is not named here counts as the dearest one known.
 */
const GPT_6_WITHOUT_A_ROW: ReadonlySet<string> = new Set([
  "gpt-6-luna", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6.2", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"
]);
const GPT_6_RULE = patchRule(MAX_PATCH_MULTIPLIER);

/**
 * The other vendors' rules, read 2026-12-25:
 * - Claude: ceil(w/28) * ceil(h/28), at most 4,784 (https://platform.claude.com/docs/en/build-with-claude/vision).
 * - Gemini 3 and 4: a fixed count by media resolution, 1,120 unless a request asks for another one and 2,240 at most
 *   (https://ai.google.dev/gemini-api/docs/media-resolution). Gemini 2.5: 258 up to 384x384, else 258 for each tile
 *   (https://ai.google.dev/gemini-api/docs/tokens), whose side is the shorter side / 1.5, from 256 to 768, and for a view of
 *   the whole image, which the page leaves out (https://github.com/googleapis/python-genai/issues/1907). Gemini 2.0 counts
 *   small images higher than the page says (https://discuss.ai.google.dev/t/99312), so older ones have no rule here.
 * - Qwen: one token for 28x28 or 32x32 pixels plus 2, at most 16,384 plus 2; a small image is enlarged first
 *   (https://docs.modelstudio.console.alibabacloud.com/en/model-studio/vision).
 * - DeepSeek's own API: at most 1,024; a small image is enlarged first (https://api-docs.deepseek.com/guides/vision).
 * - Mistral: one token for 28x28 pixels, on Pixtral for 16x16, at most 4,096, all "approximate": the finer grid is
 *   taken for both, plus one for each row (https://docs.mistral.ai/capabilities/vision).
 * - Cohere: 256 for each 512px tile and for a preview tile. An image is made smaller above 2048 on a side or the area of
 *   1536x2048, so 16 tiles are the most (https://docs.cohere.com/docs/image-inputs).
 *
 * A rule holds for the names its page is about: another model of the same maker counts as the dearest one known.
 */
const VENDOR_RULES: readonly (readonly [RegExp, ImageTokenRule])[] = [
  [/^claude-(?:opus|sonnet|haiku|fable|\d)/, { tokens: (size) => Math.min(4_784, grid(size, 28)), unknownSize: 4_784 }],
  [/^gemini-[34](?:\.\d+)?(?:-|$)/, { tokens: () => 2_240, unknownSize: 2_240 }],
  [/^gemini-2\.5(?:-|$)/, { tokens: gemini25Tokens, unknownSize: RESPONSES_IMAGE_TOKEN_CEILING }],
  [/^qwen(?:2\.5-vl|3-vl|3\.[5-8]|4)(?:-|$)/, { tokens: (size) => Math.max(256, Math.min(16_384, grid(size, 28))) + 2, unknownSize: 16_386 }],
  [/^deepseek-(?:flash|v4-flash-vision-exp|v4\.1-flash(?:-\d+)?)$/, { tokens: () => 1_024, unknownSize: 1_024 }],
  [/^(?:pixtral-(?:12b|large)|mistral-(?:large|medium|small)|ministral-\d+b)(?:-|$)/, { tokens: (size) => Math.min(4_160, grid(size, 16) + Math.ceil(size.height / 16)), unknownSize: 4_160 }],
  [/^(?:command-a-vision|(?:c4ai-)?aya-vision)(?:-|$)/, { tokens: (size) => 256 * (Math.min(16, grid(size, TILE_SIDE)) + 1), unknownSize: 256 * 17 }]
];

function gemini25Tokens({ width, height }: ImageDimensions): number {
  if (width <= 384 && height <= 384) return 258;
  const side = Math.min(768, Math.max(256, Math.floor(Math.min(width, height) / 1.5)));
  return 258 * (grid({ width, height }, side) + 1);
}

/** Providers whose model name is one their user chose for a deployment (Azure): it does not say which model answers. */
export const namesDeployment = new WeakSet<object>();

/** What may stand behind a model's name after a colon and leaves it the same model: a route's variant, a size, a version. */
const NAME_TAG = /^(?:free|nitro|floor|exacto|extended|online|beta|thinking|latest|cloud|\d.*)?$/;
/** A maker in front of its own model's name: `us.anthropic.` and `mistral.` on Bedrock, `anthropic--` on SAP AI Core. */
const MAKER_PREFIX = /^(?:(?:[a-z-]+\.)?(?:anthropic|cohere|mistral|qwen)\.|anthropic--)/;

/**
 * The rules for the model that a model or provider id names: what stands behind its last `/` and before an `@`. Names in
 * front never give a rule, so another maker's model behind them counts as the dearest one known. A name counts only
 * whole: `gpt-4o` never stands for `gpt-4o-mini`. With several names between colons the last one must have a rule, and
 * the dearest of them holds.
 */
function imageTokenRules(model: string): ImageTokenRule[] {
  let names = model.trim().toLowerCase().split("/").at(-1)!.split("@", 1)[0]!.split(":");
  // A tuned model: `ft:gpt-4o-2024-08-06:team::id`.
  if (names[0] === "ft") names = names.slice(1, 2);
  while (names.length > 1 && regExpTest(NAME_TAG, names.at(-1)!)) names.pop();
  const rules = names.map((name) => ruleOfName(name.replace(MAKER_PREFIX, "")));
  return rules.at(-1) === undefined ? [] : rules.filter((rule) => rule !== undefined);
}

function ruleOfName(name: string): ImageTokenRule | undefined {
  const undated = name.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  return OPENAI_RULES.get(undated)
    ?? (GPT_6_WITHOUT_A_ROW.has(undated) ? GPT_6_RULE : VENDOR_RULES.find(([names]) => names.test(name))?.[1]);
}

/**
 * The most input tokens `model` is charged for one image: its vendor's published rule, or the worst case across the
 * models OpenAI documents ({@link responsesImageTokenUpperBound}) when there is none. `model` is a model or provider id;
 * `undefined` when the id does not say which model answers, as an Azure deployment's name. `undefined` dimensions stand
 * for an image by URL and for bytes that cannot be read.
 */
export function imageTokenUpperBound(model: string | undefined, dimensions: ImageDimensions | undefined): number {
  const rules = model === undefined ? [] : imageTokenRules(model);
  if (rules.length === 0) return responsesImageTokenUpperBound(dimensions);
  return Math.max(...rules.map((rule) => (dimensions === undefined ? rule.unknownSize : rule.tokens(dimensions))));
}

/** Whether a rule is known for the images of `model`: a published one, or Omega's own estimate for a GPT-6 model. */
export function hasImageTokenRule(model: string | undefined): boolean {
  return model !== undefined && imageTokenRules(model).length > 0;
}

/**
 * About what one image adds to the size of a chat: the larger of what Claude and GPT count for it, and at least Gemini's
 * fixed 1,120. No limit on money may use it. What a provider reports for a request corrects the figure that follows.
 */
export function imageContextTokens(dimensions: ImageDimensions | undefined): number {
  if (dimensions === undefined) return 4_784;
  return Math.max(1_120, Math.min(4_784, grid(dimensions, 28)), GPT_PATCH_RULE.tokens(dimensions));
}

/**
 * Width and height of a PNG, GIF, JPEG or WebP image given as base64 (or a base64 `data:` URL).
 * `undefined` when the bytes are not one of those formats or the header is cut short.
 */
export function imageDimensionsFromBase64(data: string): ImageDimensions | undefined {
  const from = data.startsWith("data:") ? data.indexOf(",") + 1 : 0;
  // The size stands near the start: a whole screenshot is not decoded for it. Only a JPEG with much in front needs more.
  return dimensionsOf(data.slice(from, from + HEAD_CHARS)) ?? (data.length - from > HEAD_CHARS ? dimensionsOf(data.slice(from)) : undefined);
}

/** 48 KiB as base64. */
const HEAD_CHARS = 65_536;

function dimensionsOf(base64: string): ImageDimensions | undefined {
  const bytes = Buffer.from(base64, "base64");
  const dims = pngDimensions(bytes) ?? gifDimensions(bytes) ?? jpegDimensions(bytes) ?? webpDimensions(bytes);
  return dims !== undefined && dims.width > 0 && dims.height > 0 ? dims : undefined;
}

function u16be(b: Uint8Array, i: number): number {
  return (b[i]! << 8) | b[i + 1]!;
}

function u32be(b: Uint8Array, i: number): number {
  return ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;
}

function u16le(b: Uint8Array, i: number): number {
  return b[i]! | (b[i + 1]! << 8);
}

function u24le(b: Uint8Array, i: number): number {
  return b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
}

function ascii(b: Uint8Array, i: number, n: number): string {
  return String.fromCharCode(...b.subarray(i, i + n));
}

function pngDimensions(b: Uint8Array): ImageDimensions | undefined {
  if (b.length < 24 || b[0] !== 0x89 || ascii(b, 1, 3) !== "PNG" || ascii(b, 12, 4) !== "IHDR") return undefined;
  return { width: u32be(b, 16), height: u32be(b, 20) };
}

function gifDimensions(b: Uint8Array): ImageDimensions | undefined {
  if (b.length < 10 || ascii(b, 0, 3) !== "GIF") return undefined;
  return { width: u16le(b, 6), height: u16le(b, 8) };
}

function jpegDimensions(b: Uint8Array): ImageDimensions | undefined {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    // SOF0..SOF15 carry the frame size, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: u16be(b, i + 5), width: u16be(b, i + 7) };
    }
    i += 2 + u16be(b, i + 2);
  }
  return undefined;
}

function webpDimensions(b: Uint8Array): ImageDimensions | undefined {
  if (b.length < 30 || ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WEBP") return undefined;
  const chunk = ascii(b, 12, 4);
  if (chunk === "VP8X") return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
  if (chunk === "VP8L") {
    const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8 ") return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
  return undefined;
}

// Imported last (imports are hoisted), so that no line above moves.
import { regExpTest } from "./own-fields.js";

// Declared last so the lines above keep their numbers (the docs cite them).

/** Pixels per visual token in {@link contextImageTokenEstimate}. */
const CONTEXT_IMAGE_PIXELS_PER_TOKEN = 750;

/**
 * The most {@link contextImageTokenEstimate} counts for one image. Providers scale a large image down before the model
 * reads it; 4,784 is the most visual tokens Claude gives one image (its high-resolution tier, Claude 4.7 and later).
 */
export const CONTEXT_IMAGE_TOKEN_CEILING = 4_784;

/** What {@link contextImageTokenEstimate} counts for an image of unknown size: a URL, or bytes this parser cannot read. */
export const CONTEXT_IMAGE_TOKEN_FALLBACK = 1_600;

/**
 * About how many tokens one image takes in a model's context window: one per 750 pixels, up to
 * {@link CONTEXT_IMAGE_TOKEN_CEILING}. A 1280x800 screenshot counts as 1,366; by the vendors' own rules it is 1,334 on
 * Claude (28-pixel patches) and 1,200 on current GPT models (32-pixel patches, 1.2 tokens each).
 *
 * It decides when history no longer fits. A count that is far too high is wrong there as well: history is cut while the
 * window still has room, and every cut changes the prompt a provider has cached. It is an estimate and not a bound
 * (gpt-4o-mini bills 36,835 tokens for that screenshot), so a spend guard uses {@link responsesImageTokenUpperBound}.
 */
export function contextImageTokenEstimate(dimensions: ImageDimensions | undefined): number {
  if (dimensions === undefined) return CONTEXT_IMAGE_TOKEN_FALLBACK;
  const tokens = Math.ceil((dimensions.width * dimensions.height) / CONTEXT_IMAGE_PIXELS_PER_TOKEN);
  return Math.min(CONTEXT_IMAGE_TOKEN_CEILING, tokens);
}
