/**
 * A picture file made small enough for the cells it gets, as a PNG that Omega itself has written.
 *
 * The file can come from anybody: its size, its sides and its number of points are looked at before anything of it is read, a PNG is read in pieces
 * and never stands in memory as a whole, and after three seconds it is given up, also when its disk answers nothing. A PNG Omega reads itself.
 * Everything else a program of this computer reads, which gets the kind that the first bytes say and never the ending of the name. What nobody here
 * can read stays a row of words (NotShown says why).
 */
import { constants } from "node:fs";
import { type FileHandle, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { crc32, createInflate, deflate } from "node:zlib";
import { spawn } from "../../own-programs.js";
import type { Points } from "./pictures-here.js";

export type PictureKind = "png" | "jpeg" | "gif" | "webp" | "bmp";

/** What the first bytes of a picture say. Its size is the one a person sees: a photo that was taken upright is upright. */
export interface PictureHead extends Points {
  readonly kind: PictureKind;
  /** How it lies in the file, 1 to 8, as cameras write it down: 6 has its top at the right side. */
  readonly turned: number;
  /** The file as it was when somebody looked: another one as soon as it is written again. */
  readonly stamp: string;
  /** File size in bytes when read from disk. */
  readonly size?: number;
}

/**
 * Why a picture is not shown: `gone`, nothing has this name; `noPicture`, it is something else; `tooLarge`; `noReader`, no program here reads it;
 * `broken`; `slow`, also when its disk or its network does not answer; `changed`, it was written again since somebody looked.
 */
export type NotShown =
  "gone" | "noPicture" | "tooLarge" | "noReader" | "broken" | "slow" | "changed";

const MOST_BYTES = 64 * 1024 * 1024;
const MOST_POINTS = 64_000_000;
/** No photo and no screenshot is as wide or as high. */
const MOST_SIDE = 32_768;
const isTooLarge = ({ width, height }: Points): boolean =>
  width > MOST_SIDE || height > MOST_SIDE || width * height > MOST_POINTS;
/** So long for a picture and all that is done to it. Nobody waits for it: the chat goes on. */
const WITHIN_MS = 3_000;
const MOST_SENT = 400_000;

/** Without waiting: a pipe with this name would hold it until somebody writes into it. */
const READ_ONLY = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

/**
 * What has not come back when its time was over: its disk or its network answers nothing. Each holds one of the four threads that all files of
 * Omega share, so nobody looks into the same folder meanwhile, and nowhere at all when there are two of them.
 */
const hanging = new Set<{ readonly folder: string }>();
const MOST_HANGING = 2;
/** Work whose time is over ends by itself this soon (ms), a program that is stopped too. What does not end hangs. */
const ENDS_WITHIN_MS = 200;
/** One look at first bytes and one picture at a time: the next one begins when it is known whether the one before hangs. */
const lines = { head: Promise.resolve(), picture: Promise.resolve() };

/** Does `work` for a file. The limit counts whatever the work is waiting for; what it holds it closes itself when it comes back. */
async function within<T>(
  line: keyof typeof lines,
  file: string,
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | "slow"> {
  const before = lines[line];
  let goOn = (): void => {};
  lines[line] = new Promise((go) => (goOn = go));
  await before;
  const look = { folder: path.dirname(file) };
  if (hanging.size >= MOST_HANGING || [...hanging].some(({ folder }) => folder === look.folder)) {
    goOn();
    return "slow";
  }
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"slow">((over) => {
    timer = setTimeout(() => {
      stop.abort();
      over("slow");
      timer = setTimeout(() => {
        hanging.add(look);
        goOn();
      }, ENDS_WITHIN_MS);
    }, ms);
  });
  const doing = work(stop.signal).finally(() => {
    clearTimeout(timer);
    hanging.delete(look);
    goOn();
  });
  return Promise.race([doing, late]);
}

// ── The first bytes ───────────────────────────────────────────────────────────────────────────────

/** Looks at the first bytes of a file, so that its rows can be kept free before it is read. Settles always, and never fails. */
export const pictureHead = (
  file: string,
  withinMs: number = WITHIN_MS,
): Promise<PictureHead | NotShown> => within("head", file, withinMs, () => headOfFile(file));

async function headOfFile(file: string): Promise<PictureHead | NotShown> {
  let handle: FileHandle;
  try {
    handle = await open(file, READ_ONLY);
  } catch (error) {
    return codeOf(error) === "ENOENT" ? "gone" : "noPicture";
  }
  try {
    const found = await handle.stat();
    if (!found.isFile() || found.size < 16) return "noPicture";
    const head = await headOf(async (at, length) => {
      const bytes = Buffer.alloc(length);
      return bytes.subarray(0, (await handle.read(bytes, 0, length, at)).bytesRead);
    });
    if (head === undefined) return "noPicture";
    if (found.size > MOST_BYTES || isTooLarge(head)) return "tooLarge";
    return { ...head, stamp: `${found.ino} ${found.mtimeMs} ${found.size}`, size: found.size };
  } catch {
    return "noPicture";
  } finally {
    await handle.close().catch(() => {});
  }
}

const codeOf = (error: unknown): unknown => (error as { readonly code?: unknown } | null)?.code;

const PNG_BEGINS = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** `read` gives bytes of the file from a place on, fewer at its end. */
async function headOf(
  read: (at: number, length: number) => Promise<Buffer>,
): Promise<Omit<PictureHead, "stamp"> | undefined> {
  const first = await read(0, 32);
  const said = (kind: PictureKind, width: number, height: number, turned = 1) => {
    if (!(width > 0 && height > 0)) return undefined;
    return turned > 4
      ? { kind, width: height, height: width, turned }
      : { kind, width, height, turned };
  };
  const name = first.toString("latin1");
  if (first.subarray(0, 8).equals(PNG_BEGINS))
    return name.slice(12, 16) === "IHDR"
      ? said("png", first.readUInt32BE(16), first.readUInt32BE(20))
      : undefined;
  if (/^GIF8[79]a/u.test(name)) return said("gif", first.readUInt16LE(6), first.readUInt16LE(8));
  if (name.startsWith("BM"))
    return said("bmp", Math.abs(first.readInt32LE(18)), Math.abs(first.readInt32LE(22)));
  if (name.startsWith("RIFF") && name.slice(8, 12) === "WEBP") {
    const kind = name.slice(12, 16);
    if (kind === "VP8X")
      return said("webp", first.readUIntLE(24, 3) + 1, first.readUIntLE(27, 3) + 1);
    if (kind === "VP8 ")
      return said("webp", first.readUInt16LE(26) & 0x3fff, first.readUInt16LE(28) & 0x3fff);
    if (kind !== "VP8L") return undefined;
    const bits = first.readUInt32LE(21);
    return said("webp", (bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
  }
  if (first[0] !== 0xff || first[1] !== 0xd8) return undefined;
  // JPEG: one part after the other, until the one that says the size. A camera writes how it was held before it.
  let turned = 1;
  let at = 2;
  for (let part = 0; part < 200; part += 1) {
    const mark = await read(at, 9);
    if (mark.length < 9 || mark[0] !== 0xff) return undefined;
    const kind = mark[1]!;
    if (kind === 0xff) {
      at += 1;
      continue;
    }
    if (kind >= 0xc0 && kind <= 0xcf && kind !== 0xc4 && kind !== 0xc8 && kind !== 0xcc)
      return said("jpeg", mark.readUInt16BE(7), mark.readUInt16BE(5), turned);
    if (kind === 0xda || kind === 0xd9) return undefined;
    const length = mark.readUInt16BE(2);
    if (kind === 0xe1 && turned === 1)
      turned = turnedIn(await read(at + 4, Math.min(length, 4_096)));
    at += 2 + length;
  }
  return undefined;
}

/** How the camera was held (Exif), 1 when it does not say it. */
function turnedIn(part: Buffer): number {
  if (part.toString("latin1", 0, 6) !== "Exif\0\0") return 1;
  const tiff = part.subarray(6);
  const isLittle = tiff.toString("latin1", 0, 2) === "II";
  const short = (at: number): number =>
    at + 2 > tiff.length ? 0 : isLittle ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at);
  if (tiff.length < 14) return 1;
  const list = isLittle ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  for (let entry = 0; entry < Math.min(short(list), 100); entry += 1) {
    const at = list + 2 + entry * 12;
    if (short(at) !== 0x0112) continue;
    const turned = short(at + 8);
    return turned >= 1 && turned <= 8 ? turned : 1;
  }
  return 1;
}

// ── Made small ────────────────────────────────────────────────────────────────────────────────────

export type Colour = readonly [red: number, green: number, blue: number];

export interface SmallPicture extends Points {
  /** A PNG without anything but its points. */
  readonly png: Buffer;
  /** Raw 24-bit RGB pixels (`width * height * 3`), populated when `includeRgb` is requested. */
  readonly rgb?: Buffer;
}

export interface SmallPictureOptions {
  /** What shines through where the picture is see-through. */
  readonly ground: Colour;
  readonly withinMs?: number;
  /** A photo that would be larger than this as a PNG gets fewer points: a slow line has to carry it. */
  readonly mostBytes?: number;
  /** The programs that read what is no PNG, in the order they are tried. */
  readonly tools?: readonly Tool[];
  /** The file as somebody has looked at it. Is it another one now, it is not read: it can have another size. */
  readonly stamp?: string;
  /** Also return the decoded 24-bit RGB pixel buffer (used by Sixel and half-block renderers). */
  readonly includeRgb?: boolean;
}

/** The picture in at most `most` points, with its own proportions and never larger than it is. Settles always, and never fails. */
export function smallPicture(
  name: string,
  most: Points,
  options: SmallPictureOptions,
): Promise<SmallPicture | NotShown> {
  const file = path.resolve(name); // a program that gets it takes nothing in it for an option
  return within("picture", file, options.withinMs ?? WITHIN_MS, (stop) =>
    makeSmall(file, most, options, stop),
  );
}

async function makeSmall(
  file: string,
  most: Points,
  options: SmallPictureOptions,
  stop: AbortSignal,
): Promise<SmallPicture | NotShown> {
  const head = await headOfFile(file);
  if (typeof head === "string") return head;
  if (options.stamp !== undefined && options.stamp !== head.stamp) return "changed";
  const scale = Math.min(1, most.width / head.width, most.height / head.height);
  const size = {
    width: Math.max(1, Math.round(head.width * scale)),
    height: Math.max(1, Math.round(head.height * scale)),
  };
  try {
    stop.throwIfAborted();
    let points: Mean | NotShown;
    if (head.kind === "png") {
      const handle = await open(file, READ_ONLY);
      try {
        points = await readPng(
          handle.createReadStream({ highWaterMark: 1 << 18, autoClose: false }),
          size,
          options.ground,
          1,
          stop,
        );
      } finally {
        await handle.close().catch(() => {});
      }
    } else {
      const png = await throughTool(file, head, size, options.tools ?? toolsHere(), stop);
      if (typeof png === "string") return png;
      points = await readPng(Readable.from([png]), size, options.ground, head.turned, stop);
    }
    if (typeof points === "string") return points;
    stop.throwIfAborted();
    const rgb = await points.rgb();
    const png = await pngOf(rgb, size);
    const mostBytes = options.mostBytes ?? MOST_SENT;
    return png.length <= mostBytes
      ? { ...size, png, ...(options.includeRgb === true ? { rgb } : {}) }
      : await smallerStill(rgb, size, mostBytes / png.length, options.includeRgb === true);
  } catch {
    return stop.aborted ? "slow" : "broken";
  }
}

/** The mean of all points of a picture that fall on one of a smaller one. */
class Mean {
  /** Red, green and blue of each small point, added up. */
  readonly sums: Float64Array;
  /** Where a column and a row of the file go: the place of a small point in `sums` is the sum of both. */
  readonly column: Uint32Array;
  readonly row: Uint32Array;

  constructor(from: Points, to: Points, turned: number) {
    this.sums = new Float64Array(to.width * to.height * 3);
    const isOnItsSide = turned > 4;
    const [across, down] = isOnItsSide ? [to.height, to.width] : [to.width, to.height];
    const isLeftRight = [2, 3, 7, 8].includes(turned);
    const isUpsideDown = [3, 4, 6, 7].includes(turned);
    const places = (count: number, most: number, isBackwards: boolean, step: number) =>
      Uint32Array.from({ length: count }, (_, at) => {
        const place = Math.min(most - 1, Math.floor(((at + 0.5) * most) / count));
        return (isBackwards ? most - 1 - place : place) * step * 3;
      });
    this.column = places(from.width, across, isLeftRight, isOnItsSide ? to.width : 1);
    this.row = places(from.height, down, isUpsideDown, isOnItsSide ? 1 : to.width);
  }

  /** The points, three bytes each. */
  async rgb(): Promise<Buffer> {
    const rgb = Buffer.alloc(this.sums.length);
    // So many points of the file fall on a small one: its columns times its rows.
    const [rows, columns] = [countsOf(this.row), countsOf(this.column)];
    let next = 0;
    for (const [row, down] of rows) {
      for (const [column, across] of columns)
        for (let at = row + column; at < row + column + 3; at += 1)
          rgb[at] = Math.round(this.sums[at]! / (down * across));
      next += 1;
      if (next % ROWS_AT_ONCE === 0) await others();
    }
    return rgb;
  }
}

function countsOf(places: Uint32Array): readonly (readonly [place: number, count: number])[] {
  const counts = new Map<number, number>();
  for (const place of places) counts.set(place, (counts.get(place) ?? 0) + 1);
  return [...counts];
}

/** After so many rows of a small picture everybody else has a turn: keys, and the next frame of the chat. */
const ROWS_AT_ONCE = 48;
const others = (): Promise<void> => new Promise((go) => setImmediate(go));

/** The same points once more, with so much less of them that `part` of the bytes are left. */
async function smallerStill(
  rgb: Buffer,
  from: Points,
  part: number,
  includeRgb = false,
): Promise<SmallPicture> {
  // Fewer points are less alike, so a little less than the root of it.
  const scale = Math.sqrt(part) * 0.94;
  const size = {
    width: Math.max(1, Math.round(from.width * scale)),
    height: Math.max(1, Math.round(from.height * scale)),
  };
  const mean = new Mean(from, size, 1);
  for (let y = 0, at = 0; y < from.height; y += 1)
    for (let x = 0; x < from.width; x += 1)
      for (let to = mean.row[y]! + mean.column[x]!, colour = 0; colour < 3; colour += 1, at += 1)
        mean.sums[to + colour]! += rgb[at]!;
  const nextRgb = await mean.rgb();
  return { ...size, png: await pngOf(nextRgb, size), ...(includeRgb ? { rgb: nextRgb } : {}) };
}

/** Decode an in-memory PNG buffer into a target RGB grid (used when a custom image producer only returns PNG bytes). */
export async function decodePngRgb(
  png: Uint8Array,
  to: Points,
  ground: Colour,
): Promise<{ readonly width: number; readonly height: number; readonly rgb: Buffer } | undefined> {
  try {
    const target = {
      width: Math.max(1, Math.floor(to.width)),
      height: Math.max(1, Math.floor(to.height)),
    };
    const mean = await readPng(
      Readable.from([Buffer.from(png.buffer, png.byteOffset, png.byteLength)]),
      target,
      ground,
      1,
      new AbortController().signal,
    );
    if (typeof mean === "string") return undefined;
    return { ...target, rgb: await mean.rgb() };
  } catch {
    return undefined;
  }
}

// ── PNG, read in pieces ───────────────────────────────────────────────────────────────────────────

/** The seven rounds in which an interlaced PNG brings its points: first column, first row, steps. */
const ROUNDS = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;
const ONE_ROUND = [[0, 0, 1, 1]] as const;
/** Numbers for one point, by the kind of its colours, and the depths that this kind can have. */
const CHANNELS: Readonly<Record<number, { readonly count: number; readonly depths: string }>> = {
  0: { count: 1, depths: "1 2 4 8 16" },
  2: { count: 3, depths: "8 16" },
  3: { count: 1, depths: "1 2 4 8" },
  4: { count: 2, depths: "8 16" },
  6: { count: 4, depths: "8 16" },
};

async function readPng(
  source: AsyncIterable<Buffer>,
  to: Points,
  ground: Colour,
  turned: number,
  signal: AbortSignal,
): Promise<Mean | NotShown> {
  let rows: Rows | undefined;
  let palette: Buffer | undefined;
  let clear: Buffer | undefined;
  let isDone = false;
  /** Gives the packed points of the file, and reads what stands before them. */
  async function* packed(bytes: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    let held: Buffer = Buffer.alloc(0);
    let isBegun = false;
    /** What is left of the part that is being read, and of the check sum behind it. */
    let part: { readonly name: string; left: number; sum: number } | undefined;
    for await (const piece of bytes) {
      held = held.length === 0 ? piece : Buffer.concat([held, piece]);
      if (!isBegun) {
        if (held.length < 8) continue;
        if (!held.subarray(0, 8).equals(PNG_BEGINS)) throw new Error("no PNG");
        held = held.subarray(8);
        isBegun = true;
      }
      for (;;) {
        if (part === undefined) {
          if (held.length < 8) break;
          part = { name: held.toString("latin1", 4, 8), left: held.readUInt32BE(0), sum: 4 };
          if (part.name === "IEND") return;
          held = held.subarray(8);
        }
        if (part.name === "IHDR" || part.name === "PLTE" || part.name === "tRNS") {
          if (part.left > 1_024) throw new Error("no such part");
          if (held.length < part.left + 4) break;
          const data = Buffer.from(held.subarray(0, part.left));
          held = held.subarray(part.left + 4);
          if (part.name === "PLTE") palette = data;
          else if (part.name === "tRNS") clear = data;
          else rows = new Rows(data, to, turned);
          part = undefined;
          continue;
        }
        const now = held.subarray(0, part.left);
        if (part.name === "IDAT" && now.length > 0) {
          if (rows === undefined) throw new Error("points before the size");
          rows.colours(palette, clear, ground);
          yield now;
        }
        part.left -= now.length;
        held = held.subarray(now.length);
        if (part.left > 0) break;
        const sum = Math.min(part.sum, held.length);
        part.sum -= sum;
        held = held.subarray(sum);
        if (part.sum > 0) break;
        part = undefined;
      }
    }
  }
  try {
    await pipeline(
      source,
      packed,
      createInflate({ chunkSize: 1 << 16 }),
      async (points: AsyncIterable<Buffer>) => {
        for await (const piece of points) {
          isDone = rows!.take(piece);
          if (isDone) return;
        }
      },
      { signal },
    );
  } catch (error) {
    // Whatever stands behind the last point is not read.
    if (!isDone) throw error;
  }
  return isDone ? rows!.mean : "broken";
}

/** The rows of a PNG as they come out of its packing: each says how it was written, by the points to its left and above it. */
class Rows {
  readonly mean: Mean;
  readonly #size: Points;
  readonly #depth: number;
  readonly #kind: number;
  readonly #channels: number;
  readonly #rounds: readonly (readonly [number, number, number, number])[];
  #round = -1;
  #width = 0;
  #y = 0;
  #count = 0;
  #row: Buffer = Buffer.alloc(0);
  #above: Buffer = Buffer.alloc(0);
  #filled = 0;
  #palette: Buffer | undefined;
  #clear: Buffer | undefined;
  #ground: Colour = [0, 0, 0];

  constructor(head: Buffer, to: Points, turned: number) {
    if (head.length !== 13) throw new Error("no such head");
    this.#size = { width: head.readUInt32BE(0), height: head.readUInt32BE(4) };
    this.#depth = head[8]!;
    this.#kind = head[9]!;
    const channels = CHANNELS[this.#kind];
    if (channels === undefined || !channels.depths.split(" ").includes(String(this.#depth)))
      throw new Error("no such colours");
    if (head[10] !== 0 || head[11] !== 0 || head[12]! > 1) throw new Error("no such packing");
    const { width, height } = this.#size;
    // Said once more here: the file can be another one than the one that was looked at.
    if (width === 0 || height === 0 || isTooLarge(this.#size)) throw new Error("too large");
    this.#channels = channels.count;
    this.#rounds = head[12] === 1 ? ROUNDS : ONE_ROUND;
    this.mean = new Mean(this.#size, to, turned);
    this.#nextRound();
  }

  colours(palette: Buffer | undefined, clear: Buffer | undefined, ground: Colour): void {
    this.#palette = palette;
    this.#clear = clear;
    this.#ground = ground;
  }

  /** False when there is no further round. A round without a point is left out. */
  #nextRound(): boolean {
    for (this.#round += 1; this.#round < this.#rounds.length; this.#round += 1) {
      const [x, y, across, down] = this.#rounds[this.#round]!;
      this.#width = Math.ceil((this.#size.width - x) / across);
      this.#count = Math.ceil((this.#size.height - y) / down);
      if (this.#width <= 0 || this.#count <= 0) continue;
      const bytes = 1 + Math.ceil((this.#width * this.#channels * this.#depth) / 8);
      this.#row = Buffer.alloc(bytes);
      this.#above = Buffer.alloc(bytes);
      this.#y = 0;
      this.#filled = 0;
      return true;
    }
    return false;
  }

  /** The next bytes. True when the last point is there. */
  take(piece: Buffer): boolean {
    let at = 0;
    while (at < piece.length) {
      const next = Math.min(piece.length - at, this.#row.length - this.#filled);
      piece.copy(this.#row, this.#filled, at, at + next);
      at += next;
      this.#filled += next;
      if (this.#filled < this.#row.length) return false;
      this.#undo();
      this.#add();
      [this.#row, this.#above] = [this.#above, this.#row];
      this.#filled = 0;
      this.#y += 1;
      if (this.#y === this.#count && !this.#nextRound()) return true;
    }
    return false;
  }

  #undo(): void {
    const row = this.#row;
    const above = this.#above;
    const step = Math.max(1, (this.#channels * this.#depth) >> 3);
    const length = row.length;
    // Each way has a loop of its own: these are the bytes of the whole picture. Left of the first point nothing stands, which counts as 0.
    const begin = Math.min(length, step + 1);
    switch (row[0]) {
      case 0:
        return;
      case 1:
        for (let at = begin; at < length; at += 1) row[at] = row[at]! + row[at - step]!;
        return;
      case 2:
        for (let at = 1; at < length; at += 1) row[at] = row[at]! + above[at]!;
        return;
      case 3:
        for (let at = 1; at < begin; at += 1) row[at] = row[at]! + (above[at]! >> 1);
        for (let at = begin; at < length; at += 1)
          row[at] = row[at]! + ((row[at - step]! + above[at]!) >> 1);
        return;
      case 4:
        for (let at = 1; at < begin; at += 1) row[at] = row[at]! + above[at]!;
        for (let at = begin; at < length; at += 1) {
          const left = row[at - step]!;
          const up = above[at]!;
          const corner = above[at - step]!;
          const toLeft = Math.abs(up - corner);
          const toUp = Math.abs(left - corner);
          const toCorner = Math.abs(left + up - 2 * corner);
          const guess =
            toLeft <= toUp && toLeft <= toCorner ? left : toUp <= toCorner ? up : corner;
          row[at] = row[at]! + guess;
        }
        return;
      default:
        throw new Error("no such row");
    }
  }

  #add(): void {
    const row = this.#row;
    const mean = this.mean;
    const [first, top, across, down] = this.#rounds[this.#round]!;
    const place = mean.row[top + this.#y * down]!;
    const [behindRed, behindGreen, behindBlue] = this.#ground;
    const palette = this.#palette;
    const clear = this.#clear;
    const depth = this.#depth;
    const bytes = depth === 16 ? 2 : 1;
    const most = 2 ** Math.min(depth, 8) - 1;
    const kind = this.#kind;
    const { sums, column } = mean;
    const width = this.#width;
    if (depth === 8 && (kind === 6 || (kind === 2 && clear === undefined))) {
      // Nearly every photo and screenshot: the short way.
      const step = this.#channels;
      for (let x = 0, at = 1; x < width; x += 1, at += step) {
        const to = place + column[first + x * across]!;
        const solid = kind === 6 ? row[at + 3]! / 255 : 1;
        if (solid === 1) {
          sums[to]! += row[at]!;
          sums[to + 1]! += row[at + 1]!;
          sums[to + 2]! += row[at + 2]!;
        } else {
          sums[to]! += row[at]! * solid + behindRed * (1 - solid);
          sums[to + 1]! += row[at + 1]! * solid + behindGreen * (1 - solid);
          sums[to + 2]! += row[at + 2]! * solid + behindBlue * (1 - solid);
        }
      }
      return;
    }
    for (let x = 0; x < width; x += 1) {
      let red: number;
      let green: number;
      let blue: number;
      let solid = 255;
      if (kind === 2 || kind === 6) {
        const at = 1 + x * this.#channels * bytes;
        red = row[at]!;
        green = row[at + bytes]!;
        blue = row[at + 2 * bytes]!;
        if (kind === 6) solid = row[at + 3 * bytes]!;
        else if (clear !== undefined && isClear(clear, row, at, bytes, 3)) solid = 0;
      } else if (depth < 8) {
        const bit = x * depth;
        const value = (row[1 + (bit >> 3)]! >> (8 - depth - (bit & 7))) & most;
        if (kind === 3) {
          red = palette?.[value * 3] ?? 0;
          green = palette?.[value * 3 + 1] ?? 0;
          blue = palette?.[value * 3 + 2] ?? 0;
          solid = clear?.[value] ?? 255;
        } else {
          red = green = blue = Math.round((value * 255) / most);
          if (clear !== undefined && clear.length >= 2 && clear.readUInt16BE(0) === value)
            solid = 0;
        }
      } else {
        const at = 1 + x * this.#channels * bytes;
        const value = row[at]!;
        if (kind === 3) {
          red = palette?.[value * 3] ?? 0;
          green = palette?.[value * 3 + 1] ?? 0;
          blue = palette?.[value * 3 + 2] ?? 0;
          solid = clear?.[value] ?? 255;
        } else {
          red = green = blue = value;
          if (kind === 4) solid = row[at + bytes]!;
          else if (clear !== undefined && isClear(clear, row, at, bytes, 1)) solid = 0;
        }
      }
      if (solid < 255) {
        const part = solid / 255;
        red = red * part + behindRed * (1 - part);
        green = green * part + behindGreen * (1 - part);
        blue = blue * part + behindBlue * (1 - part);
      }
      const to = place + column[first + x * across]!;
      sums[to]! += red;
      sums[to + 1]! += green;
      sums[to + 2]! += blue;
    }
  }
}

/** Whether the point at `at` is the one colour that the file calls see-through. It is written with two bytes for each number. */
function isClear(clear: Buffer, row: Buffer, at: number, bytes: number, count: number): boolean {
  if (clear.length < count * 2) return false;
  for (let index = 0; index < count; index += 1) {
    const value = bytes === 2 ? row.readUInt16BE(at + index * 2) : row[at + index]!;
    if (clear.readUInt16BE(index * 2) !== value) return false;
  }
  return true;
}

const pack = promisify(deflate) as (data: Buffer, options: { level: number }) => Promise<Buffer>;

/** Points as a PNG. Each row is written by the one above it where that makes it smaller. */
async function pngOf(rgb: Buffer, { width, height }: Points): Promise<Buffer> {
  const bytes = width * 3;
  const rows = Buffer.alloc((bytes + 1) * height);
  for (let y = 0; y < height; y += 1) {
    if (y % ROWS_AT_ONCE === ROWS_AT_ONCE - 1) await others();
    const to = y * (bytes + 1);
    const from = y * bytes;
    let [plain, byAbove] = [0, 0];
    for (let at = 0; at < bytes && y > 0; at += 1) {
      const value = rgb[from + at]!;
      const change = (value - rgb[from + at - bytes]!) & 255;
      plain += value < 128 ? value : 256 - value;
      byAbove += change < 128 ? change : 256 - change;
    }
    if (byAbove < plain) {
      rows[to] = 2;
      for (let at = 0; at < bytes; at += 1)
        rows[to + 1 + at] = rgb[from + at]! - rgb[from + at - bytes]!;
    } else rgb.copy(rows, to + 1, from, from + bytes);
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = 2;
  return Buffer.concat([
    PNG_BEGINS,
    partOf("IHDR", head),
    partOf("IDAT", await pack(rows, { level: 6 })),
    partOf("IEND", Buffer.alloc(0)),
  ]);
}

function partOf(name: string, data: Buffer): Buffer {
  const part = Buffer.alloc(data.length + 12);
  part.writeUInt32BE(data.length, 0);
  part.write(name, 4, "latin1");
  data.copy(part, 8);
  part.writeUInt32BE(crc32(part.subarray(4, data.length + 8)), data.length + 8);
  return part;
}

// ── Everything that is no PNG ─────────────────────────────────────────────────────────────────────

/** A program that makes a small PNG of a picture. It writes it to its output, or into the file `to` in a folder of ours. */
export interface Tool {
  readonly program: string;
  readonly reads: readonly PictureKind[];
  readonly writesFile?: boolean;
  readonly args: (picture: {
    readonly file: string;
    readonly kind: PictureKind;
    readonly most: Points;
    readonly to: string;
  }) => readonly string[];
}

/** On a Mac. It takes no input, so it gets the file by its name, which is always a whole path. */
const SIPS: Tool = {
  program: "sips",
  reads: ["jpeg", "gif", "webp", "bmp"],
  writesFile: true,
  args: ({ file, most, to }) => [
    ...["-s", "format", "png", "-Z", String(Math.max(most.width, most.height))],
    ...[file, "--out", to],
  ],
};
/** On Linux. The kind is said, the picture comes through the input, and memory and time have an end. */
const magick = (program: string): Tool => ({
  program,
  reads: ["jpeg", "gif", "webp", "bmp"],
  args: ({ kind, most }) => [
    ...["-limit", "memory", "256MiB", "-limit", "map", "256MiB", "-limit", "disk", "0"],
    ...["-limit", "time", "2", "-limit", "thread", "1"],
    ...(kind === "jpeg" ? ["-define", `jpeg:size=${most.width}x${most.height}`] : []),
    // The quick ways: we make it smooth ourselves, and nobody keeps this PNG.
    ...[`${kind}:-[0]`, "-scale", `${most.width}x${most.height}>`, "-strip", "-depth", "8"],
    ...["-define", "png:compression-level=1", "-define", "png:compression-filter=1", "png:-"],
  ],
});
const FFMPEG_READS = { jpeg: "jpeg_pipe", gif: "gif", webp: "webp_pipe", bmp: "bmp_pipe" };
const FFMPEG: Tool = {
  program: "ffmpeg",
  reads: ["jpeg", "gif", "webp", "bmp"],
  args: ({ kind, most }) => [
    ...["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe"],
    ...["-threads", "1", "-noautorotate", "-f", FFMPEG_READS[kind as keyof typeof FFMPEG_READS]],
    ...["-i", "pipe:0", "-frames:v", "1"],
    "-vf",
    `scale='min(iw,${most.width})':'min(ih,${most.height})':force_original_aspect_ratio=decrease`,
    ...["-c:v", "png", "-compression_level", "1", "-f", "image2pipe", "pipe:1"],
  ],
};

const toolsHere = (platform: NodeJS.Platform = process.platform): readonly Tool[] =>
  platform === "darwin"
    ? [SIPS]
    : platform === "win32"
      ? []
      : [magick("magick"), magick("convert"), FFMPEG];

/** Programs that are not on this computer: they are not looked for again. */
const missing = new Set<string>();

async function throughTool(
  file: string,
  { kind, turned }: Omit<PictureHead, "stamp">,
  size: Points,
  tools: readonly Tool[],
  signal: AbortSignal,
): Promise<Buffer | NotShown> {
  // Twice the size, so that our own mean makes it smooth, and as it lies in the file: we turn it ourselves.
  const [width, height] = turned > 4 ? [size.height, size.width] : [size.width, size.height];
  const most = { width: width * 2, height: height * 2 };
  let said: NotShown = "noReader";
  for (const tool of tools) {
    if (missing.has(tool.program) || !tool.reads.includes(kind)) continue;
    // Only for its owner, and gone in any case.
    const folder =
      tool.writesFile === true ? await mkdtemp(path.join(tmpdir(), "omega-picture-")) : undefined;
    try {
      const to = path.join(folder ?? "", "small.png");
      const made = await runTool(tool, tool.args({ file, kind, most, to }), file, signal);
      if (made === "missing") {
        missing.add(tool.program);
        continue;
      }
      const png = made === undefined ? undefined : folder === undefined ? made : await readFile(to);
      if (png !== undefined && png.length > 0) return png;
      said = "broken";
    } catch {
      said = "broken";
    } finally {
      if (folder !== undefined) await rm(folder, { recursive: true, force: true }).catch(() => {});
    }
    signal.throwIfAborted();
  }
  return said;
}

/** What the program wrote; nothing when it did not end well. */
async function runTool(
  tool: Tool,
  args: readonly string[],
  file: string,
  signal: AbortSignal,
): Promise<Buffer | "missing" | undefined> {
  const input = tool.writesFile === true ? undefined : await open(file, "r");
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(tool.program, [...args], {
        stdio: [input === undefined ? "ignore" : input.fd, "pipe", "ignore"],
        // Nobody is asked anything, and a program that hangs is ended for good.
        signal,
        killSignal: "SIGKILL",
        windowsHide: true,
      });
      const pieces: Buffer[] = [];
      let length = 0;
      child.stdout?.on("data", (piece: Buffer) => {
        length += piece.length;
        if (length > MOST_BYTES) child.kill("SIGKILL");
        else pieces.push(piece);
      });
      child.on("error", (error) =>
        codeOf(error) === "ENOENT" ? resolve("missing") : reject(error),
      );
      child.on("close", (code) => resolve(code === 0 ? Buffer.concat(pieces) : undefined));
    });
  } finally {
    await input?.close().catch(() => {});
  }
}
