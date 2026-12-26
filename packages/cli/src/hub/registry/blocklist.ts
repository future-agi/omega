/**
 * The Hub blocklist on the CLI side (SPEC §3.4, §12.2): every removed entry, with its versions'
 * digests and bundle hashes, and every digest a maintainer blocked on its own.
 *
 * - **Cache.** `$XDG_CACHE_HOME/omega/hub/blocklist.json` keeps, per registry, the document exactly as
 *   the registry sent it (your Hub token masked), its SHA-256 and its `ETag`. Every read re-hashes the document and checks its
 *   shape, so a cached copy that changed on disk is reported as damaged instead of trusted.
 * - **Refresh.** Only inside commands that already contact the registry, with `If-None-Match`:
 *   `add hub:`, `run hub:` on a cache miss, `outdated`, `new --from hub:` and the publish of a
 *   registry remix need a fresh list and refuse without one; `list`, `search`, `show`, `status` and
 *   `publish` refresh it best effort. The request carries nothing but the path. `run` on a cache hit
 *   and every local command read the cached copy and make no request; with no trustworthy cached
 *   copy, `run hub:` on a hit refuses and `omega hub outdated` fetches it again.
 * - **Match.** By `publisher/name` (a removed entry blocks every version), by `digest` and by
 *   `bundleSha256`, whatever folder the copy is in.
 * - **On a match.** Refuse with exit 1, printing the category, the date and "Removed from the Omega
 *   Hub". A `security issue` has no override; for the other categories `--allow-removed` goes ahead
 *   and prints the category again. A user's copy is never deleted or edited.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { entryDigest, type HubManifest } from "@omega/hub";
import { RegistryError, type RegistryClient } from "./client.js";
import { cacheRoot } from "./config.js";
import { rolloutRefusal } from "./rollout.js";

export const BLOCKLIST_SCHEMA = "omega-hub-blocklist/v1";
const CACHE_SCHEMA = "omega-hub-blocklist-cache/v1";
/** The one category with no override (SPEC §12.2). */
export const SECURITY_ISSUE = "security issue";

export interface BlockedEntry {
  readonly ref: string;
  readonly versions: readonly string[];
  readonly digests: readonly string[];
  readonly bundleSha256: readonly string[];
  readonly category: string;
  readonly at: string;
}

export interface BlockedDigest {
  readonly digest: string | null;
  readonly bundleSha256: string | null;
  readonly category: string;
  readonly at: string;
}

export interface Blocklist {
  readonly schema: typeof BLOCKLIST_SCHEMA;
  readonly generatedAt: string;
  readonly entries: readonly BlockedEntry[];
  readonly digests: readonly BlockedDigest[];
}

interface CachedList {
  readonly etag: string | null;
  readonly fetchedAt: string;
  readonly sha256: string;
  readonly document: string;
}

export type LoadedBlocklist =
  | { readonly state: "ok"; readonly list: Blocklist; readonly fetchedAt: string; readonly etag: string | null }
  | { readonly state: "missing" }
  | { readonly state: "damaged"; readonly why: string };

export const blocklistPath = (env: NodeJS.ProcessEnv) => path.join(cacheRoot(env), "blocklist.json");
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const isString = (value: unknown): value is string => typeof value === "string";
const isStringOrNull = (value: unknown) => value === null || isString(value);
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

/** Parse and check an `omega-hub-blocklist/v1` document; throws with the reason when it is not one. */
export function parseBlocklist(text: string): Blocklist {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error("it is not JSON");
  }
  if (body === null || typeof body !== "object" || body.schema !== BLOCKLIST_SCHEMA) throw new Error(`it is not an ${BLOCKLIST_SCHEMA} document`);
  if (!Array.isArray(body.entries) || !Array.isArray(body.digests)) throw new Error("it has no entries and digests lists");
  for (const item of body.entries as Record<string, unknown>[]) {
    const ok = item !== null && typeof item === "object" && isString(item.ref) && isStringList(item.versions) && isStringList(item.digests) && isStringList(item.bundleSha256) && isString(item.category) && isString(item.at);
    if (!ok) throw new Error("an entry row is malformed");
  }
  for (const item of body.digests as Record<string, unknown>[]) {
    const ok = item !== null && typeof item === "object" && isStringOrNull(item.digest) && isStringOrNull(item.bundleSha256) && (item.digest !== null || item.bundleSha256 !== null) && isString(item.category) && isString(item.at);
    if (!ok) throw new Error("a digest row is malformed");
  }
  return { schema: BLOCKLIST_SCHEMA, generatedAt: isString(body.generatedAt) ? body.generatedAt : "", entries: body.entries as BlockedEntry[], digests: body.digests as BlockedDigest[] };
}

type CacheFile = { readonly registries: Record<string, unknown> };

function readCacheFile(env: NodeJS.ProcessEnv): CacheFile | { damaged: string } | null {
  const file = blocklistPath(env);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { schema?: unknown; registries?: unknown };
    if (parsed?.schema !== CACHE_SCHEMA || parsed.registries === null || typeof parsed.registries !== "object") return { damaged: `${file} is not an ${CACHE_SCHEMA} file` };
    return { registries: parsed.registries as Record<string, unknown> };
  } catch {
    return { damaged: `${file} is not JSON` };
  }
}

/** One registry's cached copy, checked against its stored SHA-256 and parsed. */
function checkCached(value: unknown, registry: string): LoadedBlocklist {
  const item = value as Partial<CachedList> | undefined;
  if (!item || !isString(item.document) || !isString(item.sha256) || !isString(item.fetchedAt)) return { state: "damaged", why: `the cached blocklist for ${registry} is incomplete` };
  if (sha256(item.document) !== item.sha256) return { state: "damaged", why: `the cached blocklist for ${registry} changed on disk since it was fetched (its SHA-256 no longer matches)` };
  try {
    return { state: "ok", list: parseBlocklist(item.document), fetchedAt: item.fetchedAt, etag: isString(item.etag) ? item.etag : null };
  } catch (error) {
    return { state: "damaged", why: `the cached blocklist for ${registry} is not usable: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** The cached blocklist for `registry`, with no network. */
export function loadBlocklist(env: NodeJS.ProcessEnv, registry: string): LoadedBlocklist {
  const file = readCacheFile(env);
  if (file === null) return { state: "missing" };
  if ("damaged" in file) return { state: "damaged", why: file.damaged };
  if (!(registry in file.registries)) return { state: "missing" };
  return checkCached(file.registries[registry], registry);
}

/** Every cached blocklist (one per registry), with no network: for copies whose registry is unknown. */
export function loadAllBlocklists(env: NodeJS.ProcessEnv): { lists: { registry: string; list: Blocklist }[] } | { damaged: string } {
  const file = readCacheFile(env);
  if (file === null) return { lists: [] };
  if ("damaged" in file) return { damaged: file.damaged };
  const lists: { registry: string; list: Blocklist }[] = [];
  for (const [registry, value] of Object.entries(file.registries)) {
    const loaded = checkCached(value, registry);
    if (loaded.state === "damaged") return { damaged: loaded.why };
    if (loaded.state === "ok") lists.push({ registry, list: loaded.list });
  }
  return { lists };
}

function writeCached(env: NodeJS.ProcessEnv, registry: string, item: CachedList): void {
  const existing = readCacheFile(env);
  const registries: Record<string, unknown> = {};
  if (existing && !("damaged" in existing)) {
    for (const [key, value] of Object.entries(existing.registries)) if (key !== registry && checkCached(value, key).state === "ok") registries[key] = value;
  }
  registries[registry] = item;
  const file = blocklistPath(env);
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ schema: CACHE_SCHEMA, registries }, null, 2)}\n`);
  replaceFileSync(temp, file);
}

/** A fresh (or good cached) list, or why there is none; `cause` is the registry's refusal, for registry/rollout.ts. */
export type Refreshed = { readonly list: Blocklist; readonly fetchedAt: string } | { readonly error: string; readonly cause?: unknown };

/**
 * Fetch the registry's blocklist (`If-None-Match` when a good copy is cached) and cache it. When the
 * registry cannot be asked, a good cached copy is used with a warning; with none, the result is an
 * error and the caller refuses to go on.
 */
export async function refreshBlocklist(client: RegistryClient, env: NodeJS.ProcessEnv, out: (text: string) => void, now: () => string = () => new Date().toISOString()): Promise<Refreshed> {
  const cached = loadBlocklist(env, client.registry);
  const good = cached.state === "ok" ? cached : null;
  try {
    const answer = await client.conditional("/blocklist", good?.etag ?? null);
    if (answer.notModified) {
      if (good) return { list: good.list, fetchedAt: good.fetchedAt };
      throw new RegistryError(304, "OMEGA_HUB_NOT_MODIFIED", "the registry answered 304 for a blocklist this CLI does not have");
    }
    const list = parseBlocklist(answer.text);
    const fetchedAt = now();
    writeCached(env, client.registry, { etag: answer.etag, fetchedAt, sha256: sha256(answer.text), document: answer.text });
    return { list, fetchedAt };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    // A rollout refusal is the command's answer, not a blocklist problem: the command's next request
    // gets the same refusal and says so (registry/rollout.ts), so a good cached copy is used quietly.
    const rollout = rolloutRefusal(error, { registry: client.registry, identified: client.identified, env, action: "" }) !== null;
    if (good) {
      if (!rollout) out(`Warning: could not refresh the Hub blocklist from ${client.registry} (${maskCaughtErrorText(error, why)}); using the copy fetched ${cutShaped(good.fetchedAt, 10, DATE_SHAPE)}.\n`);
      return { list: good.list, fetchedAt: good.fetchedAt };
    }
    return { error: maskCaughtErrorText(error, `could not fetch the Hub blocklist from ${client.registry} (${why}), and there is no cached copy to check against`), cause: error };
  }
}

export interface BlockMatch {
  readonly category: string;
  readonly at: string;
  /** What matched: the entry reference, the digest or the bundle hash. */
  readonly by: "reference" | "digest" | "bundle hash";
}

export interface BlockQuery {
  /** `publisher/name` references (the one asked for and the one after a move). */
  readonly refs?: readonly (string | undefined)[];
  readonly digest?: string | null | undefined;
  readonly bundleSha256?: string | null | undefined;
}

/** The first blocklist row that matches the reference, the digest or the bundle hash. */
export function matchBlocked(list: Blocklist, query: BlockQuery): BlockMatch | null {
  const refs = new Set((query.refs ?? []).filter(isString));
  const { digest, bundleSha256 } = query;
  for (const item of list.entries) {
    if (refs.has(item.ref)) return { category: item.category, at: item.at, by: "reference" };
    if (digest && item.digests.includes(digest)) return { category: item.category, at: item.at, by: "digest" };
    if (bundleSha256 && item.bundleSha256.includes(bundleSha256)) return { category: item.category, at: item.at, by: "bundle hash" };
  }
  for (const item of list.digests) {
    if (digest && item.digest === digest) return { category: item.category, at: item.at, by: "digest" };
    if (bundleSha256 && item.bundleSha256 === bundleSha256) return { category: item.category, at: item.at, by: "bundle hash" };
  }
  return null;
}

/**
 * What to do about a match: `proceed` is true only with `--allow-removed` and a category other than
 * `security issue`. `text` is what to print either way. `action` finishes the refusal sentence, for
 * example "Nothing was installed or run."; `noOverride` is for commands with no `--allow-removed`
 * (a remix may never name a removed entry: the registry's rule U6).
 */
export function blockedVerdict(subject: string, match: BlockMatch, options: { allowRemoved: boolean; action: string; going: string; noOverride?: boolean }): { proceed: boolean; text: string } {
  const head = `Removed from the Omega Hub: ${subject} (${match.category}, ${cutShaped(match.at, 10, DATE_SHAPE)}; it matches the blocklist by ${match.by}).`;
  if (match.category === SECURITY_ISSUE) return { proceed: false, text: `${head} ${options.action} A removal for a security issue has no override.\n` };
  if (options.noOverride) return { proceed: false, text: `${head} ${options.action}\n` };
  if (!options.allowRemoved) return { proceed: false, text: `${head} ${options.action} Pass --allow-removed to use it anyway.\n` };
  return { proceed: true, text: `${head} --allow-removed: ${options.going} although it was removed (${match.category}).\n` };
}

/** The line `run hub:` prints on a cache hit when no blocklist is cached for the registry: it refuses rather than make a request. */
export const missingText = (registry: string, action: string) =>
  `There is no cached Hub blocklist for ${registry}, and run makes no request for a copy already verified. ${action} Run omega hub outdated (or omega hub add) to fetch it, then run again.\n`;

/**
 * Refresh the cached copy inside a registry command that does not itself act on the list (`list`,
 * `search`, `show`, `status`, `publish`), so `run` on a cache hit checks a recent copy. Silent and
 * best effort: a failure leaves the cached copy as it was and never fails the command.
 */
export async function refreshQuietly(client: RegistryClient, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    await refreshBlocklist(client, env, () => undefined);
  } catch {
    // best effort: the command's own request reports a registry that does not answer
  }
}

/** The line a command prints when the cached blocklist cannot be read, so it refuses rather than guess. */
export const damagedText = (why: string, action: string) =>
  `The cached Hub blocklist cannot be trusted: ${why}. ${action} Run omega hub outdated (or omega hub add) to fetch it again.\n`;

/** The fields of a `.omega/hub.lock.json` entry the blocklist reads. */
export interface LockRecord {
  readonly source?: unknown;
  readonly registry?: unknown;
  readonly digest?: unknown;
  readonly bundleSha256?: unknown;
}

const HUB_SOURCE = /^hub:([a-z][a-z0-9-]{1,38}\/[a-z][a-z0-9-]{2,39})(?:@[^@]+)?$/;

/**
 * A local folder about to run (`omega hub run <folder or id>`) or be copied (`omega hub add <id>`),
 * against every cached blocklist, with no network: by the digest of its files now (or `digest` when
 * the caller already has it), and, for a copy `omega hub add` recorded, by the reference, digest and
 * bundle hash in its lock entry. No cached blocklist means nothing to check.
 */
export function checkLocalCopy(
  copy: { dir: string; label: string; manifest: HubManifest | null; repoRoot: string; lock?: LockRecord; digest?: string },
  env: NodeJS.ProcessEnv,
  options: { allowRemoved: boolean; action?: string; going?: string }
): { proceed: boolean; text?: string } {
  const action = options.action ?? "It was not run.";
  const cached = loadAllBlocklists(env);
  if ("damaged" in cached) return { proceed: false, text: damagedText(cached.damaged, action) };
  if (cached.lists.length === 0) return { proceed: true };
  const digest = copy.digest ?? entryDigest(copy.repoRoot, copy.dir, copy.manifest);
  const lock = copy.lock;
  const lockRef = isString(lock?.source) ? HUB_SOURCE.exec(lock.source)?.[1] : undefined;
  for (const { registry, list } of cached.lists) {
    const sameRegistry = lockRef !== undefined && lock?.registry === registry;
    const match =
      matchBlocked(list, { digest }) ??
      (sameRegistry ? matchBlocked(list, { refs: [lockRef], digest: isString(lock?.digest) ? lock.digest : null, bundleSha256: isString(lock?.bundleSha256) ? lock.bundleSha256 : null }) : null);
    if (!match) continue;
    const subject = sameRegistry ? `${copy.label}, a copy of hub:${lockRef}` : `${copy.label} (digest ${digest.slice(0, 19)}…)`;
    return blockedVerdict(subject, match, { allowRemoved: options.allowRemoved, action, going: options.going ?? "running it" });
  }
  return { proceed: true };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../../environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutShaped, DATE_SHAPE } from "../../display-cut.js";
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { replaceFileSync } from "../../replace-file.js";
