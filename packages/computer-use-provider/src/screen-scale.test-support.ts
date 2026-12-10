/**
 * Test helpers for screenshot scaling: a PNG encoder written independently of the provider's resizer,
 * a desktop with any screen size that returns a PNG of exactly that size, and a fetch that keeps the
 * request bodies with their images intact.
 */
import { deflateSync, inflateSync } from "node:zlib";

import type { ComputerScreen } from "./actions.js";
import { pngSize } from "./desktop.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

/** An 8-bit PNG (colour type 2 RGB, or 6 RGBA) where `pixel(x, y)` gives each pixel's channels. */
export function makePng(width: number, height: number, pixel: (x: number, y: number) => readonly number[] = () => [10, 20, 30], options: { readonly depth?: number; readonly interlace?: number; readonly alpha?: boolean; readonly filter?: 0 | 1 | 2 | 3 | 4; readonly idatSplit?: number } = {}): Uint8Array {
  const channels = options.alpha === true ? 4 : 3;
  const stride = width * channels;
  // The pixels as they are, then each row encoded with the PNG predictor `filter` names (every row uses the same one).
  const plain = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const values = pixel(x, y);
      for (let c = 0; c < channels; c += 1) plain[y * stride + x * channels + c] = values[c] ?? 255;
    }
  }
  const filter = options.filter ?? 0;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = filter;
    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? plain[y * stride + i - channels]! : 0;
      const up = y > 0 ? plain[(y - 1) * stride + i]! : 0;
      const upLeft = y > 0 && i >= channels ? plain[(y - 1) * stride + i - channels]! : 0;
      const paeth = (() => {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        return pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      })();
      const predictor = [0, left, up, (left + up) >> 1, paeth][filter]!;
      raw[y * (stride + 1) + 1 + i] = (plain[y * stride + i]! - predictor) & 0xff;
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, body: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), body]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(typed));
    return Buffer.concat([head, typed, tail]);
  };
  const idatChunks = (data: Buffer, split?: number) => {
    if (split === undefined || split >= data.length) return [chunk("IDAT", data)];
    const out: Buffer[] = [];
    for (let at = 0; at < data.length; at += split) out.push(chunk("IDAT", data.subarray(at, at + split)));
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = options.depth ?? 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  ihdr[12] = options.interlace ?? 0;
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), ...idatChunks(deflateSync(raw), options.idatSplit), chunk("IEND", Buffer.alloc(0))]));
}

/**
 * Reads an 8-bit RGB or RGBA PNG written by {@link makePng}'s encoder or by the provider's resizer (any row filter, any
 * number of IDAT chunks), without using the provider's code: its colour type, size and pixel rows.
 */
export function readPng(png: Uint8Array): { readonly width: number; readonly height: number; readonly colorType: number; readonly pixel: (x: number, y: number) => number[] } {
  const buffer = Buffer.from(png);
  const width = buffer.readUInt32BE(16), height = buffer.readUInt32BE(20), colorType = buffer[25]!;
  const channels = colorType === 6 ? 4 : 3;
  const idat: Buffer[] = [];
  for (let at = 8; at < buffer.length;) {
    const length = buffer.readUInt32BE(at);
    if (buffer.toString("ascii", at + 4, at + 8) === "IDAT") idat.push(buffer.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const data = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? data[y * stride + i - channels]! : 0;
      const up = y > 0 ? data[(y - 1) * stride + i]! : 0;
      const upLeft = y > 0 && i >= channels ? data[(y - 1) * stride + i - channels]! : 0;
      const p = left + up - upLeft;
      const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
      const predictor = [0, left, up, (left + up) >> 1, pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft][filter]!;
      data[y * stride + i] = (raw[y * (stride + 1) + 1 + i]! + predictor) & 0xff;
    }
  }
  return { width, height, colorType, pixel: (x, y) => Array.from(data.subarray(y * stride + x * channels, y * stride + (x + 1) * channels)) };
}

/**
 * A desktop of `screen` pixels whose screenshots are PNGs of exactly that size. `image` is every screenshot; `images` gives them
 * in order, the last one repeating.
 */
export class SizedDesktop extends RecordingDesktop {
  override readonly screen: ComputerScreen;
  private readonly images: readonly Uint8Array[];
  constructor(screen: ComputerScreen, image?: Uint8Array | readonly Uint8Array[]) {
    super();
    this.screen = screen;
    this.images = image === undefined ? [makePng(screen.width, screen.height)] : image instanceof Uint8Array ? [image] : image;
  }
  override async screenshot(): Promise<Uint8Array> {
    const at = Math.min(this.screenshots, this.images.length - 1);
    this.screenshots += 1;
    return this.images[at]!;
  }
}

/** A fetch that answers with `responses` in order and keeps each request body as sent. */
export function capturingFetch(responses: readonly unknown[]): { readonly fetch: typeof fetch; readonly bodies: unknown[] } {
  const bodies: unknown[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const response = responses[bodies.length];
    bodies.push(JSON.parse(String(init?.body)));
    if (response === undefined) throw new Error(`no response for request ${bodies.length}`);
    return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: fetchImpl, bodies };
}

/** The width and height of every base64 PNG found anywhere in `value` (Anthropic `data`, OpenAI/Gemini data URLs and `inlineData`). */
export function imageSizes(value: unknown): ComputerScreen[] {
  const sizes: ComputerScreen[] = [];
  const visit = (node: unknown): void => {
    if (typeof node === "string") {
      const base64 = node.startsWith("data:image/png;base64,") ? node.slice("data:image/png;base64,".length) : node;
      if (base64.startsWith("iVBORw0KGgo")) {
        const size = pngSize(Buffer.from(base64, "base64"));
        if (size !== undefined) sizes.push(size);
      }
    } else if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (node !== null && typeof node === "object") {
      Object.values(node).forEach(visit);
    }
  };
  visit(value);
  return sizes;
}
