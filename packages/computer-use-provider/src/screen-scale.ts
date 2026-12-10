/**
 * Fitting screenshots to a vendor's image limit, and mapping the model's coordinates back to the real
 * screen. A model that is sent an image larger than its vendor accepts gets it scaled down by the
 * vendor, and then aims at a picture the desktop never had; so the provider scales first, tells the
 * model the scaled size, and turns each coordinate the model returns back into a real screen pixel.
 *
 * {@link COMPUTER_IMAGE_LIMITS} is the one source of truth for the limits. The resize runs in the
 * provider on the PNG bytes (`node:zlib`, no native module and nothing added to the desktop image), so
 * every desktop backend, including one a caller implements, is covered.
 */
import { deflateSync, inflateSync } from "node:zlib";

import type { ComputerAction, ComputerPoint, ComputerScreen, ComputerZoomRegion } from "./actions.js";
import { pngSize } from "./desktop.js";

/** The largest image a vendor's vision input takes without scaling it down. */
export interface ComputerImageLimit {
  /** The longest side, in pixels. */
  readonly maxEdge: number;
  /** The most pixels, width times height. */
  readonly maxPixels: number;
}

/**
 * Image limits by vendor and tier. `anthropic` is the 1568 px tier (about 1.15 megapixels) and
 * `anthropic-large` the 2576 px tier (about 3.75 megapixels); {@link anthropicImageLimitFor} picks one
 * by tool version. OpenAI and Gemini are 1440x900.
 */
export const COMPUTER_IMAGE_LIMITS = Object.freeze({
  anthropic: Object.freeze({ maxEdge: 1568, maxPixels: 1_150_000 }),
  "anthropic-large": Object.freeze({ maxEdge: 2576, maxPixels: 3_750_000 }),
  openai: Object.freeze({ maxEdge: 1440, maxPixels: 1440 * 900 }),
  gemini: Object.freeze({ maxEdge: 1440, maxPixels: 1440 * 900 })
} satisfies Record<string, ComputerImageLimit>);

/** The name of an entry of {@link COMPUTER_IMAGE_LIMITS}. */
export type ComputerImageLimitName = keyof typeof COMPUTER_IMAGE_LIMITS;

/** The limit of a run that sends screenshots as the desktop captured them (`downscaleScreenshots: false`). */
export const NO_IMAGE_LIMIT: ComputerImageLimit = Object.freeze({ maxEdge: Number.POSITIVE_INFINITY, maxPixels: Number.POSITIVE_INFINITY });

/** The Anthropic tier for a tool version: `computer_toolset_20260801` takes the 2576 px tier, `computer_20251124` the 1568 px tier. */
export function anthropicImageLimitFor(version: string): ComputerImageLimitName {
  return version === "computer_toolset_20260801" ? "anthropic-large" : "anthropic";
}

/** `min(1, maxEdge / longEdge, sqrt(maxPixels / (width * height)))`: how far `size` shrinks to fit `limit`. */
export function fitScale(size: ComputerScreen, limit: ComputerImageLimit): number {
  const long = Math.max(size.width, size.height);
  return Math.min(1, limit.maxEdge / long, Math.sqrt(limit.maxPixels / (size.width * size.height)));
}

/** The size `size` has after fitting `limit`: each side rounded down (never over a limit), at least 1. */
export function fittedSize(size: ComputerScreen, limit: ComputerImageLimit): ComputerScreen {
  const scale = fitScale(size, limit);
  if (scale >= 1) return { width: size.width, height: size.height };
  const down = (side: number, other: number): number => {
    let value = Math.max(1, Math.floor(side * scale + 1e-9));
    // Rounding the other side down can leave the pixel budget unused but never over it; check both limits.
    while (value > 1 && (value > limit.maxEdge || value * Math.max(1, Math.floor(other * scale + 1e-9)) > limit.maxPixels)) value -= 1;
    return value;
  };
  return { width: down(size.width, size.height), height: down(size.height, size.width) };
}

/** The error for an image that is over a limit and cannot be scaled: it names the limit. */
export class ComputerImageScaleError extends Error {
  constructor(size: ComputerScreen, limit: ComputerImageLimit, reason: string) {
    super(
      `the ${size.width}x${size.height} screen image is over the vendor image limit of ${limit.maxEdge} px on the long side and ${limit.maxPixels} pixels, and it could not be scaled down (${reason}); ` +
        "use a smaller screen, or pass downscaleScreenshots: false to send it unscaled"
    );
    this.name = "ComputerImageScaleError";
  }
}

/**
 * Maps between the real screen and the smaller one the model is shown. When the screen already fits
 * the limit, {@link ScreenScaler.scaled} is `false` and every method returns its input unchanged.
 */
export class ScreenScaler {
  /** The real screen. */
  readonly real: ComputerScreen;
  /** The screen the model sees: the real one scaled to fit the limit, or the real one itself. */
  readonly model: ComputerScreen;
  readonly limit: ComputerImageLimit;

  constructor(real: ComputerScreen, limit: ComputerImageLimit) {
    this.real = Object.freeze({ width: real.width, height: real.height });
    this.limit = limit;
    this.model = Object.freeze(fittedSize(real, limit));
  }

  /** Whether the model sees a smaller screen than the real one. */
  get scaled(): boolean {
    return this.model.width !== this.real.width || this.model.height !== this.real.height;
  }

  /**
   * A model pixel as a real pixel: the middle of the real pixels that model pixel covers, so
   * {@link toModel} of the result is the same model pixel, and always on the real screen.
   */
  toReal(point: ComputerPoint): ComputerPoint {
    if (!this.scaled) return point;
    return { x: axisToReal(point.x, this.model.width, this.real.width), y: axisToReal(point.y, this.model.height, this.real.height) };
  }

  /** A real pixel as the model pixel that covers it. */
  toModel(point: ComputerPoint): ComputerPoint {
    if (!this.scaled) return point;
    return { x: axisToModel(point.x, this.model.width, this.real.width), y: axisToModel(point.y, this.model.height, this.real.height) };
  }

  /** A model region `[x0, y0, x1, y1]` (end exclusive) as the smallest real region that covers it. */
  regionToReal(region: ComputerZoomRegion): ComputerZoomRegion {
    if (!this.scaled) return region;
    const [x0, y0, x1, y1] = region;
    const lo = (value: number, model: number, real: number) => Math.min(real - 1, Math.floor((value * real) / model));
    const hi = (value: number, model: number, real: number) => Math.min(real, Math.ceil((value * real) / model));
    return [lo(x0, this.model.width, this.real.width), lo(y0, this.model.height, this.real.height), hi(x1, this.model.width, this.real.width), hi(y1, this.model.height, this.real.height)];
  }

  /** An action the model asked for, in model pixels, as the same action in real pixels. */
  actionToReal(action: ComputerAction): ComputerAction {
    if (!this.scaled) return action;
    switch (action.type) {
      case "click":
      case "scroll":
      case "move":
        return { ...action, ...this.toReal(action) };
      case "left_mouse_down":
      case "left_mouse_up":
        return action.x === undefined ? action : { ...action, ...this.toReal({ x: action.x, y: action.y }) };
      case "drag":
        return { ...action, from: this.toReal(action.from), to: this.toReal(action.to) };
      case "zoom":
        return { ...action, region: this.regionToReal(action.region) };
      default:
        return action;
    }
  }

  /**
   * A PNG at the size the model is told. An image already within the limit is returned as it is, so a
   * zoom region that fits is never resampled.
   *
   * @throws ComputerImageScaleError when the image is over the limit and cannot be scaled.
   */
  fit(png: Uint8Array): Uint8Array {
    return fitPng(png, this.limit);
  }
}

function axisToReal(model: number, modelSize: number, realSize: number): number {
  const first = Math.ceil((model * realSize) / modelSize);
  const last = Math.max(first, Math.ceil(((model + 1) * realSize) / modelSize) - 1);
  return Math.min(realSize - 1, Math.max(0, Math.round((first + last) / 2)));
}

function axisToModel(real: number, modelSize: number, realSize: number): number {
  return Math.min(modelSize - 1, Math.max(0, Math.floor((real * modelSize) / realSize)));
}

/**
 * Scales `png` down to fit `limit`, keeping its aspect ratio; an image within the limit is returned
 * unchanged.
 *
 * @throws ComputerImageScaleError when the image is over the limit and is a PNG this resizer cannot read
 *   (8-bit grayscale, grayscale with alpha, RGB or RGBA, not interlaced).
 */
export function fitPng(png: Uint8Array, limit: ComputerImageLimit): Uint8Array {
  const size = pngSize(png);
  // Desktops check that a screenshot is a PNG before it reaches here; bytes with no PNG header have no size to fit.
  if (size === undefined) return png;
  const target = fittedSize(size, limit);
  if (target.width === size.width && target.height === size.height) return png;
  try {
    return resizePng(png, target);
  } catch (error) {
    throw new ComputerImageScaleError(size, limit, error instanceof Error ? error.message : "resize failed");
  }
}

const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 4: 2, 6: 4 };
// Refuse to decode an image that claims more pixels than this (16 megapixels, twice a 3840x2160 screen):
// a PNG header can claim any size, and a small file can inflate to gigabytes.
const MAX_DECODE_PIXELS = 16 * 1024 * 1024;

/** Decodes an 8-bit, non-interlaced PNG of colour type 0, 2, 4 or 6. */
function decodePng(png: Uint8Array): { width: number; height: number; channels: number; colorType: number; data: Uint8Array } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let width = 0, height = 0, colorType = -1;
  const idat: Uint8Array[] = [];
  let offset = 8;
  while (offset + 8 <= png.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(png[offset + 4]!, png[offset + 5]!, png[offset + 6]!, png[offset + 7]!);
    const start = offset + 8;
    if (start + length + 4 > png.length) throw new Error("the PNG is truncated");
    if (type === "IHDR") {
      width = view.getUint32(start);
      height = view.getUint32(start + 4);
      const depth = png[start + 8];
      colorType = png[start + 9]!;
      if (depth !== 8) throw new Error(`a ${depth}-bit PNG is not supported`);
      if (CHANNELS[colorType] === undefined) throw new Error(`PNG colour type ${colorType} is not supported`);
      if (png[start + 12] !== 0) throw new Error("an interlaced PNG is not supported");
    } else if (type === "IDAT") {
      idat.push(png.subarray(start, start + length));
    } else if (type === "IEND") {
      break;
    }
    offset = start + length + 4;
  }
  if (width === 0 || height === 0 || colorType < 0 || idat.length === 0) throw new Error("the PNG has no image data");
  const channels = CHANNELS[colorType]!;
  const stride = width * channels;
  if (width * height > MAX_DECODE_PIXELS) throw new Error(`the PNG claims more than ${MAX_DECODE_PIXELS} pixels`);
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height });
  if (raw.length !== (stride + 1) * height) throw new Error("the PNG pixel data has the wrong length");
  const data = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? data[row + i - channels]! : 0;
      const up = y > 0 ? data[row - stride + i]! : 0;
      const upLeft = y > 0 && i >= channels ? data[row - stride + i - channels]! : 0;
      let predicted: number;
      switch (filter) {
        case 0: predicted = 0; break;
        case 1: predicted = left; break;
        case 2: predicted = up; break;
        case 3: predicted = (left + up) >> 1; break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
          predicted = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          break;
        }
        default: throw new Error(`PNG row filter ${filter} is not valid`);
      }
      data[row + i] = (raw[src + i]! + predicted) & 0xff;
    }
  }
  return { width, height, channels, colorType, data };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

/** Scales an 8-bit PNG to exactly `target`, averaging every source pixel a target pixel covers (box filter). */
export function resizePng(png: Uint8Array, target: ComputerScreen): Uint8Array {
  const source = decodePng(png);
  const { width: sw, height: sh, channels, data } = source;
  const { width: tw, height: th } = target;
  const stride = tw * channels;
  const raw = new Uint8Array((stride + 1) * th);
  const xScale = sw / tw, yScale = sh / th;
  const sum = new Float64Array(channels);
  for (let ty = 0; ty < th; ty += 1) {
    const y0 = ty * yScale, y1 = Math.min(sh, (ty + 1) * yScale);
    for (let tx = 0; tx < tw; tx += 1) {
      const x0 = tx * xScale, x1 = Math.min(sw, (tx + 1) * xScale);
      sum.fill(0);
      let weight = 0;
      for (let y = Math.floor(y0); y < Math.ceil(y1); y += 1) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        for (let x = Math.floor(x0); x < Math.ceil(x1); x += 1) {
          const w = wy * (Math.min(x + 1, x1) - Math.max(x, x0));
          const at = (y * sw + x) * channels;
          for (let c = 0; c < channels; c += 1) sum[c]! += data[at + c]! * w;
          weight += w;
        }
      }
      const out = ty * (stride + 1) + 1 + tx * channels;
      for (let c = 0; c < channels; c += 1) raw[out + c] = Math.round(sum[c]! / weight);
    }
  }
  const header = new Uint8Array(13);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, tw);
  hv.setUint32(4, th);
  header[8] = 8;
  header[9] = source.colorType;
  const parts = [
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array(0))
  ];
  return Buffer.concat(parts);
}

/** `fit` for a base64 PNG, as the native adapters carry screenshots. */
export function fitPngBase64(base64: string, scaler: ScreenScaler): string {
  const png = Buffer.from(base64, "base64");
  const fitted = scaler.fit(png);
  return fitted === png ? base64 : Buffer.from(fitted).toString("base64");
}

/**
 * The scaler for a run: `limit` when `downscale` is not `false`, otherwise no limit, so the model sees
 * the real screen as before.
 */
export function screenScalerFor(screen: ComputerScreen, limit: ComputerImageLimit, downscale: boolean | undefined): ScreenScaler {
  return new ScreenScaler(screen, downscale === false ? NO_IMAGE_LIMIT : limit);
}

/**
 * What one native call did, as the model is told it: the screenshot fitted to the model's screen and
 * the cursor position in the model's pixels. A screenshot that is over the limit and cannot be scaled
 * turns the outcome into a failure that names the limit, so an oversize image is never sent.
 */
export function outcomeForModel<T extends { readonly ok: boolean; readonly error?: string; readonly pngBase64?: string; readonly cursorPosition?: ComputerPoint }>(outcome: T, scaler: ScreenScaler): T {
  if (!scaler.scaled && outcome.pngBase64 === undefined) return outcome;
  const { pngBase64, cursorPosition, ...rest } = outcome;
  try {
    return {
      ...rest,
      ...(cursorPosition !== undefined ? { cursorPosition: scaler.toModel(cursorPosition) } : {}),
      ...(pngBase64 !== undefined ? { pngBase64: fitPngBase64(pngBase64, scaler) } : {})
    } as T;
  } catch (error) {
    if (!(error instanceof ComputerImageScaleError)) throw error;
    return { ...rest, ok: false, error: error.message } as T;
  }
}
