/**
 * @module emit/_tar
 *
 * A deterministic `.tar.gz` from Node built-ins, for skill archives (emit/skills-index.mjs).
 * A helper the emitters share.
 *
 * The same files always give the same bytes on the same Node: entries sorted by path,
 * POSIX ustar headers with mode 0644, uid and gid 0, no user or group names and mtime 0, no
 * directory entries (extractors create the directories), and a gzip header with mtime 0 and
 * the OS byte fixed to Unix, which zlib otherwise sets per platform.
 */

import { gzipSync } from "node:zlib";

const BLOCK = 512;

function field(header, offset, length, value) {
  header.write(value, offset, Math.min(length, Buffer.byteLength(value)), "utf8");
}

const octal = (value, length) => `${value.toString(8).padStart(length - 1, "0")}\0`;

/** One ustar header. Paths over 100 bytes are split into prefix and name at a `/`. */
function header(name, size) {
  let prefix = "";
  let base = name;
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf("/", 155);
    if (cut < 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw new Error(`tar: path too long for ustar: ${name}`);
    prefix = name.slice(0, cut);
    base = name.slice(cut + 1);
  }
  const block = Buffer.alloc(BLOCK, 0);
  field(block, 0, 100, base);
  field(block, 100, 8, octal(0o644, 8));
  field(block, 108, 8, octal(0, 8));
  field(block, 116, 8, octal(0, 8));
  field(block, 124, 12, octal(size, 12));
  field(block, 136, 12, octal(0, 12));
  field(block, 148, 8, "        ");
  field(block, 156, 1, "0");
  field(block, 257, 6, "ustar\0");
  field(block, 263, 2, "00");
  field(block, 345, 155, prefix);
  let sum = 0;
  for (const byte of block) sum += byte;
  field(block, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return block;
}

/**
 * The gzipped tar of `files`: `[{ path, data }]`, paths `/`-separated and relative (no `..`,
 * no leading `/`), data a Buffer or string.
 */
export function tarGz(files) {
  const chunks = [];
  for (const file of [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))) {
    if (file.path.startsWith("/") || file.path.split("/").includes("..")) throw new Error(`tar: refusing path ${file.path}`);
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data), "utf8");
    chunks.push(header(file.path, data.length), data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK, 0));
  }
  chunks.push(Buffer.alloc(BLOCK * 2, 0));
  const gz = gzipSync(Buffer.concat(chunks), { level: 9 });
  gz[9] = 3; // OS: Unix, on every platform
  return gz;
}
