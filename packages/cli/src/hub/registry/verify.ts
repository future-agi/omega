/**
 * Download an approved version and prove it is the one the registry reviewed, before anything is
 * copied or run:
 *   1. the SHA-256 of the bytes must equal the version's `bundleSha256` and the
 *      `X-Omega-Hub-Bundle-Sha256` header;
 *   2. the bundle is read strictly (plain files under entry/ and source/ only) into a temp folder,
 *      and the catalog digest of what was unpacked must equal the version's `digest`;
 *   3. the digest covers only the files a user copies (for an Official entry with a `source` folder,
 *      source/ alone, not the entry/ files `run` starts), so every unpacked file must also be on the
 *      version's file list with the same SHA-256 and size, and nothing else; a registry that sends no
 *      list must send this exact manifest, and a bundle with source/ is then refused (checkFiles);
 *   4. only then is the folder moved into the cache, `<cache>/<digest hex>/hub/<id>/` (plus
 *      `<cache>/<digest hex>/<source>/` for an Official entry), and made read-only.
 * `run hub:` re-digests the cached copy before every run, and checks the whole copy (treeDigest)
 * against the one recorded when it was verified.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BUNDLE_LIMITS, ID, entryDigest, readBundle, readManifest, type HubManifest } from "@omega/hub";
import { RegistryError, TOO_LARGE, versionPath, type RegistryClient, type RegistryVersion } from "./client.js";
import type { HubRef } from "./refs.js";

export class VerifyError extends Error {}

const SOURCE = /^[a-z][a-z0-9-]{1,39}$/;
const DIGEST = /^sha256:([0-9a-f]{64})$/;
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export interface CachedCopy {
  /** `<cache>/<digest hex>`: holds `hub/<id>/` and, for an Official entry, `<source>/`. */
  readonly root: string;
  readonly entryDir: string;
  readonly id: string;
  readonly manifest: HubManifest;
}

/** Make a cached copy writable again (to replace a damaged one, or to clean up). */
export function makeWritable(dir: string): void {
  if (!existsSync(dir)) return;
  chmodSync(dir, 0o755);
  for (const name of readdirSync(dir)) {
    const target = path.join(dir, name);
    if (lstatSync(target).isDirectory()) makeWritable(target);
    else chmodSync(target, 0o644);
  }
}

function makeReadOnly(dir: string): void {
  for (const name of readdirSync(dir)) {
    const target = path.join(dir, name);
    if (lstatSync(target).isDirectory()) makeReadOnly(target);
    else chmodSync(target, 0o444);
  }
  chmodSync(dir, 0o555);
}

/** The cached copy at `root`, or null when there is none (or it is not one). */
export function cachedCopy(root: string): CachedCopy | null {
  const hubDir = path.join(root, "hub");
  if (!existsSync(hubDir)) return null;
  const ids = readdirSync(hubDir).filter((name) => regExpTest(ID, name));
  if (ids.length !== 1) return null;
  const entryDir = path.join(hubDir, ids[0] as string);
  const { manifest } = readManifest(entryDir);
  return manifest ? { root, entryDir, id: ids[0] as string, manifest } : null;
}

/** The catalog digest of a cached copy, computed from the files on disk now. */
export const redigest = (copy: CachedCopy) => entryDigest(copy.root, copy.entryDir, copy.manifest);

/** A hash of every path and file under `root`, for checking a cached copy whole (the digest covers less). */
export function treeDigest(root: string): string {
  const lines: string[] = [];
  const visit = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir)) {
      const target = path.join(dir, name);
      const stat = lstatSync(target);
      if (stat.isDirectory()) visit(target, `${prefix}${name}/`);
      else lines.push(`${prefix}${name}\u0000${stat.isFile() ? sha256(readFileSync(target)) : "not a plain file"}`);
    }
  };
  visit(root, "");
  return `sha256:${createHash("sha256").update(lines.sort().join("\n")).digest("hex")}`;
}

/** JSON with sorted keys, so two manifests compare by content. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) => (item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item));

/** The manifest as the registry serves it: without the publisher's draft disclosure and `$schema`. */
function servedManifest(manifest: unknown): unknown {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return null;
  const { disclosure: _draft, $schema: _schema, ...rest } = manifest as Record<string, unknown>;
  return rest;
}

/**
 * The files the digest does not cover (step 3 above). With the version's `files`, the unpacked files
 * must be exactly those, byte for byte; without it, the manifest must be the approved one, and a
 * bundle with source/ is refused because its entry/ files could not be checked at all.
 */
function checkFiles(unpacked: { entry: Map<string, Buffer>; source: Map<string, Buffer> }, manifest: unknown, meta: RegistryVersion): void {
  if (Array.isArray(meta.files)) {
    const listed = new Map<string, { sha256: string; bytes?: unknown }>();
    for (const file of meta.files as unknown[]) {
      const item = file as { path?: unknown; sha256?: unknown; bytes?: unknown } | null;
      if (!item || typeof item.path !== "string" || typeof item.sha256 !== "string" || listed.has(item.path)) throw new VerifyError("the registry's file list for this version is not one this CLI can check against");
      listed.set(item.path, { sha256: item.sha256, bytes: item.bytes });
    }
    const seen = new Set<string>();
    for (const [name, data] of [...unpacked.entry, ...[...unpacked.source].map(([rel, data]) => [`source/${rel}`, data] as const)]) {
      const want = listed.get(name);
      if (!want) throw new VerifyError(`the bundle holds ${name}, which is not among the files the registry approved`);
      if (seen.has(name)) throw new VerifyError(`the bundle holds ${name} twice`);
      seen.add(name);
      if (sha256(data) !== want.sha256 || (typeof want.bytes === "number" && want.bytes !== data.length)) throw new VerifyError(`the bundle's ${name} is not the file the registry approved`);
    }
    const missing = [...listed.keys()].find((name) => !seen.has(name));
    if (missing !== undefined) throw new VerifyError(`the bundle lacks ${missing}, which the registry approved`);
    return;
  }
  const approved = servedManifest(meta.manifest);
  if (approved === null || canonical(servedManifest(manifest)) !== canonical(approved)) throw new VerifyError("the bundle's omega.hub.json is not the manifest the registry approved");
  if (unpacked.source.size > 0) throw new VerifyError("the registry lists no files for this version, so the entry/ files of a bundle with a source folder, which the digest does not cover, cannot be checked");
}

function writeFiles(base: string, files: Map<string, Buffer>): void {
  for (const [rel, data] of files) {
    const target = path.join(base, rel);
    if (!target.startsWith(`${base}${path.sep}`)) throw new VerifyError(`the bundle names a file outside its folder: ${rel}`);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
}

/** Check the bytes against the version metadata and the response header; throws VerifyError on any mismatch. */
export function checkBundleBytes(data: Buffer, meta: RegistryVersion, headers: Headers): void {
  const actual = sha256(data);
  const header = headers.get("x-omega-hub-bundle-sha256");
  if (actual !== meta.bundleSha256) throw new VerifyError(`the downloaded bundle's SHA-256 is ${actual}, but the registry approved ${meta.bundleSha256}`);
  if (header !== null && header !== actual) throw new VerifyError(`the bundle's SHA-256 is ${actual}, but the response header says ${header}`);
  const digestHeader = headers.get("x-omega-hub-digest");
  if (digestHeader !== null && digestHeader !== meta.digest) throw new VerifyError(`the response says digest ${digestHeader}, but the approved version's digest is ${meta.digest}`);
}

/**
 * Unpack verified bytes into a temp folder under `cache`, check the digest, and move it to its place.
 * Returns the cached copy. An existing copy with the same digest is kept when it still verifies.
 */
export function unpackVerified(data: Buffer, meta: RegistryVersion, cache: string): CachedCopy {
  const hex = regExpExec(DIGEST, meta.digest)?.[1];
  if (!hex) throw new VerifyError(`the registry's digest ${meta.digest} is not sha256:<64 hex>`);
  let unpacked: ReturnType<typeof readBundle>;
  try {
    unpacked = readBundle(data);
  } catch (error) {
    throw new VerifyError(`the bundle does not unpack safely: ${error instanceof Error ? error.message : String(error)}`);
  }
  let manifest: { id?: unknown; source?: unknown };
  try {
    manifest = JSON.parse((unpacked.entry.get("omega.hub.json") as Buffer).toString("utf8")) as { id?: unknown; source?: unknown };
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("not an object");
  } catch {
    throw new VerifyError("the bundle's omega.hub.json does not parse");
  }
  if (typeof manifest.id !== "string" || !regExpTest(ID, manifest.id)) throw new VerifyError("the bundle's manifest has no valid id");
  if (unpacked.source.size > 0 && !(typeof manifest.source === "string" && regExpTest(SOURCE, manifest.source))) throw new VerifyError("the bundle carries source/ files but its manifest names no plain source folder");
  mkdirSync(cache, { recursive: true });
  const temp = mkdtempSync(path.join(cache, ".incoming-"));
  try {
    writeFiles(path.join(temp, "hub", manifest.id), unpacked.entry);
    if (unpacked.source.size > 0) writeFiles(path.join(temp, manifest.source as string), unpacked.source);
    const copy = cachedCopy(temp);
    if (!copy) throw new VerifyError("the bundle's manifest cannot be read");
    const actual = redigest(copy);
    if (actual !== meta.digest) throw new VerifyError(`the unpacked files have digest ${actual}, but the registry approved ${meta.digest}`);
    checkFiles(unpacked, manifest, meta);
    const target = path.join(cache, hex);
    const existing = cachedCopy(target);
    // Same digest is not the same copy: another version (or an older CLI) may have left other entry/ files.
    if (existing && redigest(existing) === meta.digest && treeDigest(target) === treeDigest(temp)) return existing;
    if (existsSync(target)) {
      makeWritable(target);
      rmSync(target, { recursive: true, force: true });
    }
    makeReadOnly(temp);
    chmodSync(temp, 0o755);
    renameSync(temp, target);
    chmodSync(target, 0o555);
    return cachedCopy(target) as CachedCopy;
  } finally {
    if (existsSync(temp)) {
      makeWritable(temp);
      rmSync(temp, { recursive: true, force: true });
    }
  }
}

/** Download `ref@meta.version`'s bundle and verify it into the cache. */
export async function downloadVerified(client: RegistryClient, ref: HubRef, meta: RegistryVersion, cache: string): Promise<CachedCopy> {
  const limit = BUNDLE_LIMITS.rawBytes;
  if (typeof meta.bundleBytes === "number" && meta.bundleBytes > limit) throw new VerifyError(`the registry says the bundle is ${meta.bundleBytes} bytes, but a Hub bundle is at most ${limit}`);
  let fetched: { data: Buffer; headers: Headers };
  try {
    fetched = await client.bytes(`${versionPath(ref.publisher, ref.name, meta.version)}/bundle?source=cli`, limit);
  } catch (error) {
    if (error instanceof RegistryError && error.code === TOO_LARGE) throw new VerifyError(error.message);
    throw error;
  }
  checkBundleBytes(fetched.data, meta, fetched.headers);
  return unpackVerified(fetched.data, meta, cache);
}

/** The cache index: which digest a registry reference resolved to, so a cache hit needs no network. */
export interface CacheRecord {
  readonly registry: string;
  readonly ref: string;
  readonly version: string;
  readonly digest: string;
  readonly bundleSha256: string;
  readonly tier: string;
  readonly publisherName?: string;
  readonly summary?: string;
  /** treeDigest of the copy when it was verified; `run` fetches again when the copy no longer matches it. */
  readonly tree?: string;
}

const indexPath = (cache: string) => path.join(cache, "refs.json");
const keyOf = (registry: string, ref: string) => `${registry} ${ref}`;

function readIndex(cache: string): Record<string, CacheRecord> {
  try {
    const parsed = JSON.parse(readFileSync(indexPath(cache), "utf8")) as { refs?: Record<string, CacheRecord> };
    return parsed.refs ?? {};
  } catch {
    return {};
  }
}

/** Remember `ref` (with and without its version) → this verified copy. */
export function recordCache(cache: string, record: CacheRecord, alsoLatest: boolean): void {
  const refs = readIndex(cache);
  refs[keyOf(record.registry, `${record.ref}@${record.version}`)] = record;
  if (alsoLatest) refs[keyOf(record.registry, record.ref)] = record;
  mkdirSync(cache, { recursive: true });
  const temp = `${indexPath(cache)}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ schema: "omega-hub-cache/v1", refs }, null, 2)}\n`);
  replaceFileSync(temp, indexPath(cache));
}

/** The record for `ref` (`publisher/name` or `publisher/name@version`) on `registry`, if a command verified it before. */
export const lookupCache = (cache: string, registry: string, ref: string): CacheRecord | null => readIndex(cache)[keyOf(registry, ref)] ?? null;
// P-POLL B2 close-out (R57-1): the id, source-folder and digest checks above call the RegExp methods own-fields.ts captured at load.
import { regExpExec, regExpTest } from "../../own-fields.js";
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { replaceFileSync } from "../../replace-file.js";
