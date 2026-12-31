/**
 * A conservative UPPER BOUND on the input tokens one image costs on the OpenAI Responses API, for a
 * hard spend budget's pre-dispatch estimate. It must never under-count, so every constant below is
 * the worst case across the models OpenAI documents, not the cost of any one model.
 *
 * OpenAI image-input docs (read 2026-10-02, https://developers.openai.com/api/docs/guides/images-vision):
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

/**
 * Width and height of a PNG, GIF, JPEG or WebP image given as base64 (or a base64 `data:` URL).
 * `undefined` when the bytes are not one of those formats or the header is cut short.
 */
export function imageDimensionsFromBase64(data: string): ImageDimensions | undefined {
  const comma = data.startsWith("data:") ? data.indexOf(",") : -1;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(Buffer.from(comma >= 0 ? data.slice(comma + 1) : data, "base64"));
  } catch {
    return undefined;
  }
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
