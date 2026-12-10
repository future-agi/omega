/**
 * A minimal RFB (VNC) client for the live latency tests: VNC password authentication, Raw rectangles and the cursor shape,
 * and a timestamp for every framebuffer update. It reads what a person's viewer would be sent, so the tests
 * time the viewer path, not a screenshot command.
 */
import { createCipheriv } from "node:crypto";
import { connect, type Socket } from "node:net";

/** One framebuffer update message: when it finished arriving and how many pixels it changed. */
export interface RfbUpdate {
  readonly at: number;
  readonly pixels: number;
}

/** VNC authentication: the 16-byte challenge as two DES blocks, keyed by the password with each key byte's bits reversed. */
export function vncAuthResponse(password: string, challenge: Buffer): Buffer {
  const key = Buffer.alloc(8);
  for (let index = 0; index < 8; index += 1) {
    let byte = index < password.length ? password.charCodeAt(index) & 0xff : 0;
    let reversed = 0;
    for (let bit = 0; bit < 8; bit += 1) { reversed = (reversed << 1) | (byte & 1); byte >>= 1; }
    key[index] = reversed;
  }
  // Single DES is two-key 3DES with both keys equal (OpenSSL 3 keeps des-ede and drops des-ecb).
  const cipher = createCipheriv("des-ede", Buffer.concat([key, key]), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}

export class RfbClient {
  readonly updates: RfbUpdate[] = [];
  width = 0;
  height = 0;
  /** The screen as the viewer holds it: `width * height` pixels of the server's own format (Raw rectangles applied). */
  framebuffer = Buffer.alloc(0);
  /** The first error after the handshake (a parse failure or a closed connection), if any. */
  error: Error | undefined;
  private bytesPerPixel = 4;
  private buffer = Buffer.alloc(0);
  private step: "version" | "security" | "challenge" | "result" | "init" | "messages" = "version";
  private ready!: () => void;
  private failed!: (error: Error) => void;
  private readonly opened = new Promise<void>((resolve, reject) => { this.ready = resolve; this.failed = reject; });

  private constructor(private readonly socket: Socket, private readonly password: string) {
    socket.on("data", (chunk: Buffer) => { this.buffer = Buffer.concat([this.buffer, chunk]); try { this.pump(); } catch (error) { this.error ??= error as Error; this.failed(error as Error); } });
    socket.on("error", (error) => { this.error ??= error; this.failed(error); });
    socket.on("close", () => this.failed(new Error("the viewer connection closed")));
  }

  static async open(port: number, password: string, timeoutMs = 20_000): Promise<RfbClient> {
    const client = new RfbClient(connect({ host: "127.0.0.1", port }), password);
    const timer = setTimeout(() => client.failed(new Error("the RFB handshake timed out")), timeoutMs);
    try { await client.opened; } finally { clearTimeout(timer); }
    return client;
  }

  close(): void {
    this.socket.destroy();
  }

  private take(count: number): Buffer | undefined {
    if (this.buffer.length < count) return undefined;
    const bytes = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return bytes;
  }

  private request(): void {
    const message = Buffer.alloc(10);
    message[0] = 3; message[1] = 1; // incremental
    message.writeUInt16BE(0, 2); message.writeUInt16BE(0, 4);
    message.writeUInt16BE(this.width, 6); message.writeUInt16BE(this.height, 8);
    this.socket.write(message);
  }

  private pump(): void {
    for (;;) {
      if (this.step === "version") {
        if (this.take(12) === undefined) return;
        this.socket.write("RFB 003.008\n");
        this.step = "security";
      } else if (this.step === "security") {
        const count = this.buffer[0];
        if (count === undefined || this.buffer.length < 1 + count) return;
        const types = [...this.buffer.subarray(1, 1 + count)];
        this.take(1 + count);
        if (!types.includes(2)) throw new Error(`the server offers no VNC authentication: ${types.join(",")}`);
        this.socket.write(Buffer.from([2]));
        this.step = "challenge";
      } else if (this.step === "challenge") {
        const challenge = this.take(16);
        if (challenge === undefined) return;
        this.socket.write(vncAuthResponse(this.password, challenge));
        this.step = "result";
      } else if (this.step === "result") {
        const result = this.take(4);
        if (result === undefined) return;
        if (result.readUInt32BE(0) !== 0) throw new Error("the VNC password was refused");
        this.socket.write(Buffer.from([1])); // shared
        this.step = "init";
      } else if (this.step === "init") {
        if (this.buffer.length < 24) return;
        const nameLength = this.buffer.readUInt32BE(20);
        const init = this.take(24 + nameLength);
        if (init === undefined) return;
        this.width = init.readUInt16BE(0); this.height = init.readUInt16BE(2); this.bytesPerPixel = init[4]! / 8;
        this.framebuffer = Buffer.alloc(this.width * this.height * this.bytesPerPixel);
        const encodings = Buffer.alloc(12);
        encodings[0] = 2; encodings.writeUInt16BE(2, 2); encodings.writeInt32BE(0, 4); encodings.writeInt32BE(-239, 8); // Raw (CopyRect is always accepted), and the cursor as its own shape (x11vnc then never paints it into the picture)
        this.socket.write(encodings);
        this.step = "messages";
        this.ready();
        this.request();
      } else {
        if (this.buffer.length < 1) return;
        const type = this.buffer[0];
        if (type === 0) {
          if (this.buffer.length < 4) return;
          const rects = this.buffer.readUInt16BE(2);
          let offset = 4;
          let pixels = 0;
          const rectangles: { x: number; y: number; w: number; h: number; start: number; copy: boolean }[] = [];
          for (let rect = 0; rect < rects; rect += 1) {
            if (this.buffer.length < offset + 12) return;
            const x = this.buffer.readUInt16BE(offset), y = this.buffer.readUInt16BE(offset + 2);
            const w = this.buffer.readUInt16BE(offset + 4), h = this.buffer.readUInt16BE(offset + 6);
            const encoding = this.buffer.readInt32BE(offset + 8);
            if (encoding !== 0 && encoding !== 1 && encoding !== -239) throw new Error(`a rectangle used encoding ${encoding}`);
            const start = offset + 12;
            offset = start + (encoding === 1 ? 4 : w * h * this.bytesPerPixel + (encoding === -239 ? ((w + 7) >> 3) * h : 0));
            if (this.buffer.length < offset) return;
            if (encoding !== -239) { rectangles.push({ x, y, w, h, start, copy: encoding === 1 }); pixels += w * h; }
          }
          for (const { x, y, w, h, start, copy } of rectangles) {
            if (copy) { // CopyRect: the source is the screen before this rectangle
              const sx = this.buffer.readUInt16BE(start), sy = this.buffer.readUInt16BE(start + 2);
              const rows = Buffer.alloc(w * h * this.bytesPerPixel);
              for (let row = 0; row < h; row += 1) this.framebuffer.copy(rows, row * w * this.bytesPerPixel, ((sy + row) * this.width + sx) * this.bytesPerPixel, ((sy + row) * this.width + sx + w) * this.bytesPerPixel);
              for (let row = 0; row < h; row += 1) rows.copy(this.framebuffer, ((y + row) * this.width + x) * this.bytesPerPixel, row * w * this.bytesPerPixel, (row + 1) * w * this.bytesPerPixel);
              continue;
            }
            for (let row = 0; row < h; row += 1) {
              const from = start + row * w * this.bytesPerPixel;
              this.buffer.copy(this.framebuffer, ((y + row) * this.width + x) * this.bytesPerPixel, from, from + w * this.bytesPerPixel);
            }
          }
          this.take(offset);
          this.updates.push({ at: performance.now(), pixels });
          this.request();
        } else if (type === 2) {
          this.take(1);
        } else if (type === 3) {
          if (this.buffer.length < 8) return;
          if (this.take(8 + this.buffer.readUInt32BE(4)) === undefined) return;
        } else {
          throw new Error(`an unexpected RFB message type ${String(type)}`);
        }
      }
    }
  }
}

/** The pixels of an `xwd -root` dump (32 bits per pixel), as `{ width, height, data }` with `data` in the display's byte order. */
export function parseXwd(dump: Uint8Array): { readonly width: number; readonly height: number; readonly data: Buffer } {
  const bytes = Buffer.from(dump);
  const headerSize = bytes.readUInt32BE(0);
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const bitsPerPixel = bytes.readUInt32BE(44), bytesPerLine = bytes.readUInt32BE(48), colors = bytes.readUInt32BE(76);
  if (bitsPerPixel !== 32 || bytesPerLine !== width * 4) throw new Error(`unexpected xwd layout: ${bitsPerPixel} bpp, ${bytesPerLine} bytes per line`);
  return { width, height, data: bytes.subarray(headerSize + colors * 12, headerSize + colors * 12 + height * bytesPerLine) };
}

/** How many pixels differ between the viewer's framebuffer and a display dump (the unused fourth byte is ignored). */
export function differingPixels(viewer: Buffer, display: Buffer): number {
  let count = 0;
  for (let index = 0; index + 3 < display.length; index += 4) {
    if (viewer[index] !== display[index] || viewer[index + 1] !== display[index + 1] || viewer[index + 2] !== display[index + 2]) count += 1;
  }
  return count;
}

/** The bounding box of the differing pixels, for a failure message. */
export function differenceBox(viewer: Buffer, display: Buffer, width: number): string {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let index = 0; index + 3 < display.length; index += 4) {
    if (viewer[index] !== display[index] || viewer[index + 1] !== display[index + 1] || viewer[index + 2] !== display[index + 2]) {
      const pixel = index / 4, x = pixel % width, y = Math.floor(pixel / width);
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
  }
  return x1 < 0 ? "none" : `${x0},${y0}-${x1},${y1}`;
}
