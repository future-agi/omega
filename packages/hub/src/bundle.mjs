/**
 * @module @omega/hub/bundle
 *
 * The canonical bundle `omega-hub-bundle/v1`: a gzip tar with every entry file under `entry/` (and an
 * Official entry's `source` folder under `source/`), byte-sorted paths, mode 0644, uid and gid 0,
 * mtime 0, no directories and no links. The same input gives the same bytes, on every host: the
 * registry's checker writes the same format, so `omega hub pack` and the registry agree on
 * `bundleSha256`.
 *
 * `readBundle` is the strict reader for a bundle that came from somewhere else (the registry): plain
 * files under `entry/` and `source/` only, no links, no absolute or `..` paths, no duplicates, and a
 * size cap. `entryDigest` is the catalog digest: the copyable files (the `source` folder for an
 * Official entry with one, otherwise the entry without its recording).
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { copyableFiles, digestFiles, walk } from "./files.mjs";
import { readManifest } from "./manifest.mjs";
import { ID, LIMITS } from "./schema.mjs";
import { filesRootOf } from "./validate.mjs";

export const BUNDLE_SCHEMA = "omega-hub-bundle/v1";
/** The registry refuses an upload over 2 MiB; unpacked, a bundle holds at most 8 MiB. */
export const BUNDLE_LIMITS = { rawBytes: 2 * 1024 * 1024, unpackedBytes: 8 * 1024 * 1024, files: 460 };

const BLOCK = 512;
const byBytes = (left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right));

function header(name, size) {
  const block = Buffer.alloc(BLOCK);
  let base = name;
  let prefix = "";
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf("/", 155);
    prefix = name.slice(0, cut);
    base = name.slice(cut + 1);
    if (cut <= 0 || Buffer.byteLength(base) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`the path is too long for a bundle: ${name}`);
  }
  block.write(base, 0, "utf8");
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  block.write("00000000000\0", 136);
  block.write("        ", 148);
  block.write("0", 156);
  block.write("ustar\0", 257);
  block.write("00", 263);
  block.write(prefix, 345, "utf8");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

/** The canonical gzip tar of `files` (`[{ name, data }]`), sorted by the bytes of their names. */
export function writeBundle(files) {
  const sorted = [...files].sort((left, right) => byBytes(left.name, right.name));
  const parts = [];
  for (const { name, data } of sorted) parts.push(header(name, data.length), data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK));
  parts.push(Buffer.alloc(BLOCK * 2));
  const gz = gzipSync(Buffer.concat(parts), { level: 9 });
  gz[9] = 0xff; // the gzip OS byte: "unknown" on every host, so the bytes do not depend on the packer
  return gz;
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** The catalog digest of an entry folder: its copyable files, without the recording (see catalog.mjs). */
export function entryDigest(repoRoot, entryDir, manifest) {
  const filesRoot = filesRootOf(repoRoot, entryDir, manifest);
  const castRel = typeof manifest?.demo?.cast === "string" ? manifest.demo.cast : "demo.cast";
  const walked = walk(filesRoot);
  return digestFiles(filesRoot === entryDir ? copyableFiles(walked, castRel) : walked.files);
}

function readFolder(root, prefix) {
  const walked = walk(root);
  if (walked.symlinks.length > 0) throw new Error(`${walked.symlinks[0]} is a symbolic link; a bundle holds plain files only`);
  if (walked.nodeModules.length > 0) throw new Error(`${walked.nodeModules[0]} is a node_modules folder; remove it before packing`);
  return walked.files.map((file) => ({ name: `${prefix}${file.rel}`, data: readFileSync(file.abs), bytes: file.bytes }));
}

/**
 * Pack an entry folder into the canonical bundle. `options.repoRoot` is where an Official entry's
 * `source` folder lives (default: two levels above the entry, the checkout of `hub/<id>`).
 * Returns `{ schema, id, version, bundle, bundleSha256, bundleBytes, digest, files: [{ path, bytes }] }`.
 */
export function packEntry(entryDir, options = {}) {
  const dir = path.resolve(entryDir);
  const { manifest, findings } = readManifest(dir);
  if (!manifest) throw new Error(findings[0]?.message ?? "omega.hub.json cannot be read");
  if (typeof manifest.id !== "string" || !ID.test(manifest.id)) throw new Error("the manifest `id` must be 3-40 lowercase letters, digits and hyphens");
  const repoRoot = path.resolve(options.repoRoot ?? path.dirname(path.dirname(dir)));
  const filesRoot = filesRootOf(repoRoot, dir, manifest);
  const files = readFolder(dir, "entry/");
  if (filesRoot !== dir) files.push(...readFolder(filesRoot, "source/"));
  const entryCount = files.filter((file) => file.name.startsWith("entry/")).length;
  if (entryCount > LIMITS.files) throw new Error(`the entry has ${entryCount} files; the limit is ${LIMITS.files}`);
  const bundle = writeBundle(files);
  if (bundle.length > BUNDLE_LIMITS.rawBytes) throw new Error(`the bundle is ${bundle.length} bytes; the registry takes at most ${BUNDLE_LIMITS.rawBytes}`);
  return {
    schema: BUNDLE_SCHEMA,
    id: manifest.id,
    version: typeof manifest.version === "string" ? manifest.version : null,
    bundle,
    bundleSha256: sha256(bundle),
    bundleBytes: bundle.length,
    digest: entryDigest(repoRoot, dir, manifest),
    files: files.map((file) => ({ path: file.name, bytes: file.bytes })).sort((left, right) => byBytes(left.path, right.path))
  };
}

const field = (block, start, end) => {
  const slice = block.subarray(start, end);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul < 0 ? slice.length : nul).toString("utf8");
};

/** A relative path made of plain segments, or null. */
function cleanMember(name) {
  if (name.startsWith("/") || name.includes("\\") || name.includes("\0") || /^[A-Za-z]:/.test(name)) return null;
  const parts = name.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  return parts.join("/");
}

/**
 * Read a bundle strictly. Returns `{ entry: Map<rel, Buffer>, source: Map<rel, Buffer> }`. Throws on
 * anything that is not a plain file under `entry/` or `source/`, on an unsafe path, a duplicate, a
 * bad header checksum or more than 8 MiB unpacked.
 */
export function readBundle(buffer) {
  if (!(buffer?.[0] === 0x1f && buffer?.[1] === 0x8b)) throw new Error("the bundle is not gzip data");
  const tar = gunzipSync(buffer, { maxOutputLength: BUNDLE_LIMITS.unpackedBytes + 1024 * 1024 });
  const entry = new Map();
  const source = new Map();
  let total = 0;
  for (let at = 0; at + BLOCK <= tar.length; ) {
    const block = tar.subarray(at, at + BLOCK);
    if (block.every((byte) => byte === 0)) break;
    let sum = 0;
    for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 32 : block[i];
    if (sum !== parseInt(field(block, 148, 156).trim() || "-1", 8)) throw new Error("a bundle header checksum does not match");
    const size = parseInt(field(block, 124, 136).trim() || "0", 8);
    const flag = String.fromCharCode(block[156] || 48);
    const prefix = field(block, 345, 500);
    const raw = prefix ? `${prefix}/${field(block, 0, 100)}` : field(block, 0, 100);
    if (flag !== "0") throw new Error(`${raw} is not a plain file; a bundle holds plain files only`);
    const name = cleanMember(raw);
    if (name === null) throw new Error(`the bundle holds an unsafe path: ${raw}`);
    const data = tar.subarray(at + BLOCK, at + BLOCK + size);
    if (data.length < size) throw new Error(`${name} is cut short`);
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    total += size;
    if (total > BUNDLE_LIMITS.unpackedBytes) throw new Error("the bundle holds more than 8 MiB");
    const [top, ...rest] = name.split("/");
    const target = top === "entry" ? entry : top === "source" ? source : null;
    if (target === null || rest.length === 0) throw new Error(`${name} is outside entry/ and source/`);
    const rel = rest.join("/");
    if (target.has(rel)) throw new Error(`${name} appears twice`);
    if (entry.size + source.size >= BUNDLE_LIMITS.files) throw new Error(`the bundle holds more than ${BUNDLE_LIMITS.files} files`);
    target.set(rel, Buffer.from(data));
  }
  if (!entry.has("omega.hub.json")) throw new Error("the bundle has no entry/omega.hub.json");
  return { entry, source };
}
