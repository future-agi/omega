/**
 * The host side of the desktop's pushed frames: parses the length-prefixed stream one capture process
 * writes, and fans the newest frame out to every consumer. A consumer does not queue: it holds at most
 * the newest frame it has not read, so a slow reader skips frames and memory stays flat.
 *
 * Wire format, written by the capture loop inside the desktop: a text line `OMEGA-FRAME <bytes>\n`,
 * then exactly that many bytes of one image, repeated.
 */
import type { StreamingProcess } from "./command-runner.js";
import { isPng, type ComputerFrame } from "./desktop.js";

/** The default and the highest byte cap for one frame. */
export const DEFAULT_FRAME_BYTES = 1024 * 1024;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
/**
 * How long a capture may go without delivering a frame before it is ended with an error. A capture delivers at its frame
 * rate even over a still screen, so a silence this long means the capture is stuck, not that nothing changed.
 */
export const FRAME_STALL_MS = 10_000;

const HEADER_PREFIX = "OMEGA-FRAME ";
const MAX_HEADER_BYTES = 40;
const NEWLINE = 0x0a;

/** The width and height in a JPEG's first start-of-frame segment, or `undefined` when `bytes` is not a JPEG. */
export function jpegSize(bytes: Uint8Array): { readonly width: number; readonly height: number } | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return undefined;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) { offset += 1; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return undefined;
    const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (offset + 9 > bytes.length) return undefined;
      const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (length < 2) return undefined;
    offset += 2 + length;
  }
  return undefined;
}

/** Turns the byte stream into checked frames, one `onFrame` call each. Throws from `push` on the first bad frame. */
export class FrameParser {
  private head = new Uint8Array(MAX_HEADER_BYTES);
  private headLength = 0;
  private body: Uint8Array | undefined;
  private bodyFilled = 0;

  constructor(
    private readonly format: "png" | "jpeg",
    private readonly maxBytes: number,
    private readonly onFrame: (bytes: Uint8Array) => void
  ) {}

  push(chunk: Uint8Array): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.body === undefined) {
        const newline = chunk.indexOf(NEWLINE, offset);
        const end = newline === -1 ? chunk.length : newline;
        if (this.headLength + (end - offset) > MAX_HEADER_BYTES) throw new Error("the frame stream is out of sync: no frame header where one was expected");
        this.head.set(chunk.subarray(offset, end), this.headLength);
        this.headLength += end - offset;
        if (newline === -1) return;
        offset = newline + 1;
        this.startBody();
        continue;
      }
      const take = Math.min(this.body.length - this.bodyFilled, chunk.length - offset);
      this.body.set(chunk.subarray(offset, offset + take), this.bodyFilled);
      this.bodyFilled += take;
      offset += take;
      if (this.bodyFilled === this.body.length) {
        const frame = this.body;
        this.body = undefined;
        this.bodyFilled = 0;
        this.onFrame(frame);
      }
    }
  }

  private startBody(): void {
    const line = new TextDecoder().decode(this.head.subarray(0, this.headLength));
    this.headLength = 0;
    const digits = line.startsWith(HEADER_PREFIX) ? line.slice(HEADER_PREFIX.length) : "";
    if (!/^[0-9]{1,10}$/.test(digits)) throw new Error("the frame stream is out of sync: no frame header where one was expected");
    const length = Number(digits);
    if (length > this.maxBytes) throw new Error(`a frame of ${length} bytes exceeds the ${this.maxBytes}-byte frame cap`);
    if (length === 0) throw new Error(`the frame was not ${this.format === "png" ? "a PNG" : "a JPEG"}: it was empty`);
    this.body = new Uint8Array(length);
    this.bodyFilled = 0;
  }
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

/** The CRC-32 a PNG chunk carries over its type and data. */
function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let index = start; index < end; index += 1) c = CRC_TABLE[(c ^ bytes[index]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const be32 = (bytes: Uint8Array, offset: number): number => ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;

/**
 * Walks a PNG chunk by chunk (length, type, data, CRC) and returns its size from the IHDR, or the reason it is not one
 * whole image: IHDR must be the first chunk, every CRC must match, and IEND must end exactly at the last byte.
 */
export function checkPngStructure(bytes: Uint8Array): { readonly width: number; readonly height: number } | string {
  if (!isPng(bytes)) return "the signature is wrong";
  if (bytes.length < 8 + 25 + 12) return "it is too short to hold an IHDR and an IEND";
  const type = (offset: number) => String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
  if (be32(bytes, 8) !== 13 || type(12) !== "IHDR") return "the first chunk is not an IHDR";
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = be32(bytes, offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return "a chunk runs past the end of the frame";
    if (crc32(bytes, offset + 4, offset + 8 + length) !== be32(bytes, offset + 8 + length)) return "a chunk's checksum is wrong";
    if (type(offset + 4) === "IEND") return length === 0 && end === bytes.length ? { width: be32(bytes, 16), height: be32(bytes, 20) } : "IEND does not end the frame";
    offset = end;
  }
  return "it has no IEND chunk";
}

/**
 * Walks a JPEG's segments to the start of scan and its entropy data, and returns its size from the frame header, or the
 * reason it is not one whole image: a frame header must come before the scan, no marker but the restart markers may sit
 * in the scan, and the frame must end in the end-of-image marker (FFD9), with no other one before it.
 */
export function checkJpegStructure(bytes: Uint8Array): { readonly width: number; readonly height: number } | string {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return "the signature is wrong";
  if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return "it does not end in FFD9";
  let offset = 2;
  let size: { width: number; height: number } | undefined;
  for (;;) {
    if (offset + 4 > bytes.length) return "a segment runs past the end of the frame";
    if (bytes[offset] !== 0xff) return "a segment does not start with a marker";
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) { offset += 1; continue; }
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) return "a marker with no length sits before the scan";
    const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    if (length < 2 || offset + 2 + length > bytes.length) return "a segment runs past the end of the frame";
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 8) return "the frame header is too short";
      const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!;
      if (width === 0 || height === 0) return "the frame header holds a zero size";
      size ??= { width, height };
    }
    offset += 2 + length;
    if (marker === 0xda) break;
  }
  if (size === undefined) return "there is no frame header before the scan";
  if (offset >= bytes.length - 2) return "the scan holds no entropy data before the end-of-image marker";
  const last = bytes.length - 2; // the final FFD9
  for (let index = offset; index < last; index += 1) {
    if (bytes[index] !== 0xff) continue;
    const next = bytes[index + 1]!;
    if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) { index += 1; continue; }
    if (next === 0xff) continue;
    return next === 0xd9 ? "a second end-of-image marker sits inside the frame" : "an unexpected marker sits inside the scan";
  }
  return size;
}

/**
 * Checks a frame is one whole image of the asked-for format and exactly the desktop's size, then returns it. A frame
 * that is not, or declares another size, throws: the host does not pass on a truncated, forged or mis-sized picture.
 */
export function checkFrame(format: "png" | "jpeg", bytes: Uint8Array, capturedAt: number, screen: { readonly width: number; readonly height: number }): ComputerFrame {
  const name = format === "png" ? "PNG" : "JPEG";
  const isFormat = format === "png" ? isPng(bytes) : bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!isFormat) throw new Error(`the frame was not ${format === "png" ? "a PNG" : "a JPEG"}: ${bytes.length} bytes with the wrong signature`);
  const size = format === "png" ? checkPngStructure(bytes) : checkJpegStructure(bytes);
  if (typeof size === "string") throw new Error(`the frame was not one whole ${name}: ${size}`);
  if (size.width !== screen.width || size.height !== screen.height) {
    throw new Error(`a ${size.width}x${size.height} frame does not match the desktop's ${screen.width}x${screen.height} screen`);
  }
  return { format, bytes, width: size.width, height: size.height, capturedAt };
}

class Subscriber implements AsyncIterableIterator<ComputerFrame> {
  pending: ComputerFrame | undefined;
  private error: Error | undefined;
  private finished = false;
  private waiter: { resolve(result: IteratorResult<ComputerFrame>): void; reject(error: Error): void } | undefined;

  /** Runs once, when the consumer is over, so the owner can drop what it registered for it. */
  onDone: (() => void) | undefined;

  constructor(private readonly leave: (subscriber: Subscriber) => void, readonly maxBytes: number) {}

  push(frame: ComputerFrame): void {
    if (this.finished) return;
    if (this.waiter !== undefined) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter.resolve({ value: frame, done: false });
      return;
    }
    this.pending = frame; // the newest wins: an unread frame is replaced, not queued behind
  }

  finish(error?: Error): void {
    if (this.finished) return;
    this.finished = true;
    this.pending = undefined;
    const done = this.onDone;
    this.onDone = undefined;
    done?.();
    if (this.waiter !== undefined) {
      const waiter = this.waiter;
      this.waiter = undefined;
      if (error !== undefined) waiter.reject(error);
      else waiter.resolve({ value: undefined, done: true });
    } else {
      this.error = error;
    }
  }

  next(): Promise<IteratorResult<ComputerFrame>> {
    if (this.pending !== undefined) {
      const frame = this.pending;
      this.pending = undefined;
      return Promise.resolve({ value: frame, done: false });
    }
    if (this.error !== undefined) {
      const error = this.error;
      this.error = undefined;
      return Promise.reject(error);
    }
    if (this.finished) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  return(): Promise<IteratorResult<ComputerFrame>> {
    this.leave(this);
    this.finish();
    return Promise.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): this {
    return this;
  }
}

/** What a {@link FrameHub} needs from the desktop. */
export interface FrameHubOptions {
  readonly format: "png" | "jpeg";
  /** The cap the capture's parser enforces before it allocates a frame: the first consumer's `maxBytes`. */
  readonly maxBytes: number;
  /** Every frame must be exactly this size. */
  readonly screen: { readonly width: number; readonly height: number };
  /** Starts the one capture process. */
  start(): StreamingProcess;
  /** Removes what a killed capture may leave inside the desktop (its processes). */
  cleanup(): void;
  /** Called once, when the capture is over, so the owner can start a new one for a later consumer. */
  closed(): void;
  now(): number;
  /** How long the capture may deliver nothing. @default {@link FRAME_STALL_MS} */
  readonly stallMs?: number;
}

/** What one consumer asks for. The capture's format, rate and quality are shared; the byte cap is the consumer's own. */
export interface FrameConsumerLimits {
  /** The most bytes one frame may hold for this consumer; a larger frame ends this consumer alone. */
  readonly maxBytes: number;
}

/** One capture process and the consumers sharing it. */
export class FrameHub {
  private readonly subscribers = new Set<Subscriber>();
  private process: StreamingProcess | undefined;
  private over = false;
  private stallTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: FrameHubOptions) {}

  /** Starts the capture. Throws what the runner throws; the hub is then over. */
  start(): void {
    const parser = new FrameParser(this.options.format, this.options.maxBytes, (bytes) => this.deliver(bytes));
    let process: StreamingProcess;
    try {
      process = this.options.start();
    } catch (error) {
      this.over = true;
      this.options.closed();
      throw error;
    }
    this.process = process;
    this.watchForStall();
    process.onStdout((chunk) => {
      if (this.over) return;
      try {
        parser.push(chunk);
      } catch (error) {
        this.finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    process.onExit((code) => {
      if (this.over) return;
      // The capture's stderr can carry anything a program in the desktop printed: it is not copied into the error.
      this.finish(new Error(code === null ? "the frame capture ended (killed): the capture process was stopped" : `the frame capture ended (exit ${code}): the capture process failed`));
    });
  }

  /** A consumer of the newest frames. */
  subscribe(signal: AbortSignal, limits: FrameConsumerLimits): AsyncIterableIterator<ComputerFrame> {
    const subscriber = new Subscriber((leaving) => this.leave(leaving), limits.maxBytes);
    this.subscribers.add(subscriber);
    const onAbort = () => {
      this.leave(subscriber);
      subscriber.finish();
    };
    // The listener goes when the consumer is over, however it ends: return(), an abort, an error, or the hub finishing.
    subscriber.onDone = () => signal.removeEventListener("abort", onAbort);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    return subscriber;
  }

  /** The format every consumer of this capture receives. */
  get format(): "png" | "jpeg" {
    return this.options.format;
  }

  /** The byte cap the capture's parser enforces; a consumer's own cap can be lower, not higher. */
  get maxBytes(): number {
    return this.options.maxBytes;
  }

  /** Frames held by consumers that have not read them: at most one each. */
  pending(): number {
    let count = 0;
    for (const subscriber of this.subscribers) if (subscriber.pending !== undefined) count += 1;
    return count;
  }

  /** Ends every consumer (with `error` when given) and the capture. Idempotent. */
  end(error?: Error): void {
    this.finish(error);
  }

  /** Restarts the silence timer; when it runs out the capture is ended with an error, so a stuck capture is not a silent one. */
  private watchForStall(): void {
    clearTimeout(this.stallTimer);
    if (this.over) return;
    const stallMs = this.options.stallMs ?? FRAME_STALL_MS;
    this.stallTimer = setTimeout(() => this.finish(new Error(`the frame capture stalled: no frame arrived for ${stallMs} ms`)), stallMs);
    this.stallTimer.unref?.();
  }

  private deliver(bytes: Uint8Array): void {
    if (this.over) return;
    this.watchForStall();
    const frame = checkFrame(this.options.format, bytes, this.options.now(), this.options.screen);
    for (const subscriber of [...this.subscribers]) {
      if (bytes.length > subscriber.maxBytes) {
        // This consumer's own cap: it ends alone, and the capture goes on for the others.
        this.leave(subscriber);
        subscriber.finish(new Error(`a frame of ${bytes.length} bytes exceeds the ${subscriber.maxBytes}-byte frame cap`));
        continue;
      }
      subscriber.push(frame);
    }
  }

  private leave(subscriber: Subscriber): void {
    if (!this.subscribers.delete(subscriber)) return;
    if (this.subscribers.size === 0) this.finish();
  }

  private finish(error?: Error): void {
    if (this.over) return;
    this.over = true;
    clearTimeout(this.stallTimer);
    const subscribers = [...this.subscribers];
    this.subscribers.clear();
    try {
      // Killing the host process and cleaning inside the desktop are best effort: a throw from either must not strand the hub.
      try { this.process?.kill(); } catch { /* the container-side cleanup below still ends the capture */ }
      try { this.options.cleanup(); } catch { /* the next capture's sweep ends what is left */ }
    } finally {
      this.options.closed();
      for (const subscriber of subscribers) subscriber.finish(error);
    }
  }
}
