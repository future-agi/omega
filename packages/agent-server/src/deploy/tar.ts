// A deterministic tar writer: one concern. The same files with the same contents always give the same
// bytes: entries in the order given (the bundler sorts them), POSIX ustar headers with uid/gid 0, no user or
// group names, mtime 0 and a mode of 0644 or 0755. The gzip wrapper is normalized too (mtime 0, OS byte
// "unknown"), so only the deflate stream depends on the zlib in use; the uncompressed tar's digest does not.

import { gzipSync } from "node:zlib";

const BLOCK = 512;

export interface TarEntry {
  /** A relative POSIX path (`entries/router.ts`), at most 255 bytes, split into prefix and name as ustar needs. */
  readonly path: string;
  readonly data: Buffer;
  readonly executable: boolean;
}

export class TarError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TarError";
  }
}

/** The tar archive of these entries, ending with the two zero blocks. */
export function writeTar(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(header(entry));
    parts.push(entry.data);
    const pad = (BLOCK - (entry.data.length % BLOCK)) % BLOCK;
    if (pad > 0) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

/** gzip with a fixed header: mtime 0 (zlib's default) and the OS byte set to 255 ("unknown"). */
export function gzipDeterministic(data: Buffer): Buffer {
  const out = gzipSync(data, { level: 9 });
  out[9] = 0xff;
  return out;
}

/** Reads the entries back (regular files only): what an extractor sees. Used to check a bundle. */
export function readTar(archive: Buffer): Array<{ readonly path: string; readonly data: Buffer; readonly mode: number }> {
  const files: Array<{ path: string; data: Buffer; mode: number }> = [];
  let offset = 0;
  while (offset + BLOCK <= archive.length) {
    const block = archive.subarray(offset, offset + BLOCK);
    if (block.every((byte) => byte === 0)) break;
    const name = text(block, 0, 100);
    const prefix = text(block, 345, 155);
    const size = parseInt(text(block, 124, 12).trim() || "0", 8);
    const mode = parseInt(text(block, 100, 8).trim() || "0", 8);
    const data = archive.subarray(offset + BLOCK, offset + BLOCK + size);
    if (block[156] === 0x30 || block[156] === 0) files.push({ path: prefix === "" ? name : `${prefix}/${name}`, data: Buffer.from(data), mode });
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  return files;
}

function header(entry: TarEntry): Buffer {
  const block = Buffer.alloc(BLOCK);
  const { name, prefix } = splitPath(entry.path);
  block.write(name, 0, 100, "utf8");
  octal(block, 100, 8, entry.executable ? 0o755 : 0o644);
  octal(block, 108, 8, 0);
  octal(block, 116, 8, 0);
  octal(block, 124, 12, entry.data.length);
  octal(block, 136, 12, 0);
  block.fill(0x20, 148, 156);
  block[156] = 0x30; // "0": a regular file
  block.write("ustar\0", 257, 6, "latin1");
  block.write("00", 263, 2, "latin1");
  block.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  return block;
}

/** ustar keeps a path in `name` (100 bytes) and `prefix` (155 bytes), split at a slash. */
function splitPath(path: string): { readonly name: string; readonly prefix: string } {
  if (path === "" || path.startsWith("/") || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new TarError(`A bundle path must be relative and plain: ${JSON.stringify(path)}`);
  }
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: "" };
  for (let index = path.indexOf("/"); index !== -1; index = path.indexOf("/", index + 1)) {
    const prefix = path.slice(0, index);
    const name = path.slice(index + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  throw new TarError(`A bundle path is too long for a tar header (255 bytes, a file name 100): ${path}`);
}

function octal(block: Buffer, offset: number, length: number, value: number): void {
  const digits = value.toString(8);
  if (digits.length > length - 1) throw new TarError(`A tar field cannot hold ${value}`);
  block.write(`${digits.padStart(length - 1, "0")}\0`, offset, length, "latin1");
}

function text(block: Buffer, offset: number, length: number): string {
  const slice = block.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? length : end).toString("utf8");
}
