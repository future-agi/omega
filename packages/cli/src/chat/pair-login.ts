import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";

/**
 * W3-06 pairing login for headless boxes. One concern: a short-lived, single-use, TTL-bounded,
 * revocable pairing PRIMITIVE — the local artifact store + tamper-evident receipt chain behind
 * `omega login --pair`. A box you cannot open a browser on (SSH/CI/container) emits a pairing code;
 * you approve it from another trusted Omega install that shares this account; the approval is a
 * receipt in a hash-chained log; the requesting box claims a single-use scoped GRANT. The same
 * primitive issues SCOPED SOCIETY credentials (request with `subject: "society:<agent>"` + a scope).
 *
 * SSH-safety: nothing here opens a browser or binds a loopback port — the box prints a code (and,
 * when `OMEGA_PAIR_URL_BASE` is set, an approval URL) and polls the shared store. Integrity mirrors
 * the approval-rules chain: HMAC-SHA256 over each event + the prior hash, keyed by a machine-local
 * 0600 secret (`<omega home>/pairing.key`); a chain that fails keyed verification is fail-closed
 * (listable, never honored, quarantined to `pairings.json.corrupt-<ts>` by the next request).
 *
 * Backend delta (for the lead): cross-MACHINE browser approval needs a pairing web route +
 * token-exchange endpoint; `src/connect/backend.ts` is read-only and has none, so the browser URL
 * only renders when `OMEGA_PAIR_URL_BASE` is set and a `scope:"login"` grant is a VERIFIED pairing
 * receipt (materializing model credentials from it uses the paired account's token service). The
 * install-to-install path (shared `$OMEGA_HOME`) is complete and needs no network.
 */

/** Store path relative to the Omega home (for receipts/UI copy). */
export const PAIRING_STORE_RELATIVE_PATH = "pairing/pairings.json";
/** Versioned protocol id stamped into the store and mixed into every event hash. */
const PAIRING_PROTOCOL = "omega-pairing/v1";
/** The chain anchor: the first event's `prevHash`. */
const GENESIS_HASH = "genesis";
/** Human-transcribable code alphabet — Crockford-ish, ambiguous chars (0/O/1/I/L) removed. */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const KEY_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const DEFAULT_WINDOW_MS = 10 * 60 * 1000; // pairing window (how long the code is claimable)
const DEFAULT_GRANT_MS = 24 * 60 * 60 * 1000; // claimed grant lifetime

export type PairingEventType = "requested" | "approved" | "consumed" | "revoked";

/** One append-only, hash-chained event. Request-specific fields are copied forward so each event is a complete receipt. */
export interface PairingEvent {
  readonly seq: number;
  readonly pairingId: string;
  readonly code: string;
  readonly type: PairingEventType;
  readonly scope: string;
  readonly subject: string;
  readonly actor: string;
  readonly at: string;
  readonly expiresAt: string;
  readonly grantExpiresAt: string;
  readonly verifierHash: string;
  readonly detail: string;
  readonly prevHash: string;
  readonly hash: string;
}

export type PairingStatus = "pending" | "approved" | "consumed" | "revoked" | "expired";

/** The folded state of one pairing (derived from its events + the clock). */
export interface PairingArtifact {
  readonly id: string;
  readonly code: string;
  readonly scope: string;
  readonly subject: string;
  readonly status: PairingStatus;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly grantExpiresAt: string;
  readonly verifierHash: string;
  readonly approvedAt?: string;
  readonly approvedBy?: string;
  readonly consumedAt?: string;
  readonly revokedAt?: string;
}

/** The single-use credential produced when the requesting box claims an approved pairing. */
export interface PairingGrant {
  readonly grantId: string;
  readonly pairingId: string;
  readonly scope: string;
  readonly subject: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export type PairingRefusal =
  | "not-found"
  | "expired"
  | "revoked"
  | "already-approved"
  | "already-consumed"
  | "not-approved"
  | "verifier-mismatch"
  | "chain-unverified";

export interface PairingActionResult {
  readonly ok: boolean;
  readonly chainOk: boolean;
  readonly artifact?: PairingArtifact;
  readonly grant?: PairingGrant;
  readonly reason?: PairingRefusal;
  readonly quarantinedTo?: string;
}

interface PairingQuarantine {
  readonly file: string;
  readonly at: string;
}

/** Injectable seams so the primitive is deterministic + network-free in tests. */
export interface PairingIo {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly rng?: (size: number) => Buffer;
}

// --- paths + keyed hashing -------------------------------------------------

/** Absolute path of the pairing receipt store (honors `OMEGA_HOME`). */
export function pairingStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "pairing", "pairings.json");
}

/** Absolute path of the machine-local HMAC key — deliberately OUTSIDE any workspace/repo. */
export function pairingKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "pairing.key");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readPairingKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  let raw: string;
  try {
    raw = readFileSync(pairingKeyPath(env), "utf8").trim();
  } catch {
    return undefined;
  }
  return regExpTest(KEY_HEX_PATTERN, raw) ? Buffer.from(raw, "hex") : undefined;
}

function loadOrCreatePairingKey(env: NodeJS.ProcessEnv): Buffer {
  const existing = readPairingKey(env);
  if (existing !== undefined) {
    return existing;
  }
  const key = randomBytes(32);
  const file = pairingKeyPath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${key.toString("hex")}\n`);
  return key;
}

function eventHash(key: Buffer, e: Omit<PairingEvent, "hash">): string {
  return createHmac("sha256", key)
    .update(
      [
        PAIRING_PROTOCOL,
        String(e.seq),
        e.pairingId,
        e.code,
        e.type,
        e.scope,
        e.subject,
        e.actor,
        e.at,
        e.expiresAt,
        e.grantExpiresAt,
        e.verifierHash,
        e.detail,
        e.prevHash
      ].join("\n")
    )
    .digest("hex");
}

/** True when `events` form an intact keyed chain (sequential seq, linked prevHash, recomputed hash). */
export function verifyPairingChain(events: readonly PairingEvent[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (events.length === 0) {
    return true;
  }
  const key = readPairingKey(env);
  if (key === undefined) {
    return false;
  }
  let prev = GENESIS_HASH;
  let seq = 0;
  for (const e of events) {
    seq += 1;
    if (e.seq !== seq || e.prevHash !== prev || eventHash(key, e) !== e.hash) {
      return false;
    }
    prev = e.hash;
  }
  return true;
}

// --- store read/write ------------------------------------------------------

export interface PairingStoreSnapshot {
  readonly events: readonly PairingEvent[];
  readonly chainOk: boolean;
  readonly quarantined?: readonly PairingQuarantine[];
}

/** Load + verify the store. Missing ⇒ empty and trustworthy; unparseable/invalid ⇒ listable, `chainOk:false`. */
export function loadPairingEvents(env: NodeJS.ProcessEnv = process.env): PairingStoreSnapshot {
  let raw: string;
  try {
    raw = readFileSync(pairingStorePath(env), "utf8");
  } catch {
    return { events: [], chainOk: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { events: [], chainOk: false };
  }
  const container = parsed as { readonly events?: unknown; readonly quarantined?: unknown };
  const quarantined = readQuarantineNotices(container?.quarantined, env);
  const list = Array.isArray(container?.events) ? container.events : undefined;
  if (list === undefined) {
    return { events: [], chainOk: false, ...(quarantined.length > 0 ? { quarantined } : {}) };
  }
  const events = list.filter(isPairingEventShape);
  const allValid = events.length === list.length;
  return {
    events,
    chainOk: allValid && verifyPairingChain(events, env),
    ...(quarantined.length > 0 ? { quarantined } : {})
  };
}

function readQuarantineNotices(value: unknown, env: NodeJS.ProcessEnv): PairingQuarantine[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry): entry is PairingQuarantine => {
      const n = entry as Partial<PairingQuarantine> | null;
      return n !== null && typeof n === "object" && typeof n.file === "string" && typeof n.at === "string";
    })
    .filter((n) => existsSync(path.isAbsolute(n.file) ? n.file : path.join(connectHomeDir(env), "pairing", n.file)));
}

function isPairingEventShape(value: unknown): value is PairingEvent {
  const e = value as Partial<PairingEvent> | null;
  return (
    e !== null &&
    typeof e === "object" &&
    typeof e.seq === "number" &&
    Number.isInteger(e.seq) &&
    typeof e.pairingId === "string" &&
    typeof e.code === "string" &&
    (e.type === "requested" || e.type === "approved" || e.type === "consumed" || e.type === "revoked") &&
    typeof ownField(e, "scope") === "string" &&
    typeof e.subject === "string" &&
    typeof ownField(e, "actor") === "string" &&
    typeof e.at === "string" &&
    typeof e.expiresAt === "string" &&
    typeof e.grantExpiresAt === "string" &&
    typeof e.verifierHash === "string" &&
    typeof e.detail === "string" &&
    typeof e.prevHash === "string" &&
    typeof e.hash === "string"
  );
}

function writePairingEvents(env: NodeJS.ProcessEnv, events: readonly PairingEvent[], quarantined: readonly PairingQuarantine[]): void {
  const file = pairingStorePath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(
    file,
    `${JSON.stringify({ protocol: PAIRING_PROTOCOL, ...(quarantined.length > 0 ? { quarantined } : {}), events }, null, 2)}\n`
  );
}

/** 0600 tmp-file + rename so a crash mid-write can never leave a truncated store/key behind. */
function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best-effort: the write itself succeeded
  }
  renameSync(tmp, file);
}

function quarantinePairingStore(env: NodeJS.ProcessEnv, at: Date): string {
  const file = pairingStorePath(env);
  const stamp = at.toISOString().replace(/[:.]/g, "-");
  let target = `${file}.corrupt-${stamp}`;
  let attempt = 1;
  while (existsSync(target)) {
    target = `${file}.corrupt-${stamp}-${attempt}`;
    attempt += 1;
  }
  renameSync(file, target);
  return path.basename(target);
}

/**
 * Append one event. FAIL-CLOSED on tamper: a store whose chain does not verify is QUARANTINED (its
 * untrusted events already ignored for honor decisions) rather than laundered — the new event starts
 * a clean store. Callers that must honor prior state (approve/claim/revoke) check `chainOk` first and
 * refuse before ever reaching here; only `requestPairing` intentionally starts fresh over a bad store.
 */
function appendEvent(io: PairingIo, payload: Omit<PairingEvent, "seq" | "prevHash" | "hash">): { event: PairingEvent; quarantinedTo?: string } {
  const env = io.env ?? process.env;
  const nowMs = (io.now ?? (() => Date.now()))();
  const snap = loadPairingEvents(env);
  const base = snap.chainOk ? [...snap.events] : [];
  const notices = [...(snap.quarantined ?? [])];
  let quarantinedTo: string | undefined;
  if (!snap.chainOk && existsSync(pairingStorePath(env))) {
    quarantinedTo = quarantinePairingStore(env, new Date(nowMs));
    notices.push({ file: quarantinedTo, at: new Date(nowMs).toISOString() });
  }
  const key = loadOrCreatePairingKey(env);
  const seq = base.length + 1;
  const prevHash = base.length > 0 ? (base[base.length - 1] as PairingEvent).hash : GENESIS_HASH;
  const unhashed = { ...payload, seq, prevHash };
  const event: PairingEvent = { ...unhashed, hash: eventHash(key, unhashed) };
  writePairingEvents(env, [...base, event], notices);
  return { event, ...(quarantinedTo !== undefined ? { quarantinedTo } : {}) };
}

// --- fold ------------------------------------------------------------------

function canonicalCode(code: string): string {
  return code.toUpperCase().replace(/[^0-9A-Z]/g, "");
}

function foldOne(events: readonly PairingEvent[], now: number): PairingArtifact | undefined {
  const requested = events.find((e) => e.type === "requested");
  if (requested === undefined) {
    return undefined;
  }
  let status: PairingStatus = "pending";
  let approvedAt: string | undefined;
  let approvedBy: string | undefined;
  let consumedAt: string | undefined;
  let revokedAt: string | undefined;
  for (const e of events) {
    if (e.type === "approved" && status === "pending") {
      status = "approved";
      approvedAt = e.at;
      approvedBy = e.actor;
    } else if (e.type === "consumed" && status === "approved") {
      status = "consumed";
      consumedAt = e.at;
    } else if (e.type === "revoked" && status !== "consumed") {
      status = "revoked";
      revokedAt = e.at;
    }
  }
  if ((status === "pending" || status === "approved") && Date.parse(requested.expiresAt) <= now) {
    status = "expired";
  }
  return {
    id: requested.pairingId,
    code: requested.code,
    scope: requested.scope,
    subject: requested.subject,
    status,
    createdAt: requested.at,
    expiresAt: requested.expiresAt,
    grantExpiresAt: requested.grantExpiresAt,
    verifierHash: requested.verifierHash,
    ...(approvedAt !== undefined ? { approvedAt } : {}),
    ...(approvedBy !== undefined ? { approvedBy } : {}),
    ...(consumedAt !== undefined ? { consumedAt } : {}),
    ...(revokedAt !== undefined ? { revokedAt } : {})
  };
}

function foldByCode(events: readonly PairingEvent[], code: string, now: number): PairingArtifact | undefined {
  const target = canonicalCode(code);
  const relevant = events.filter((e) => canonicalCode(e.code) === target);
  return relevant.length > 0 ? foldOne(relevant, now) : undefined;
}

/** Every pairing folded to its current state, newest first, with the store's chain verdict. */
export function listPairings(env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): { artifacts: PairingArtifact[]; chainOk: boolean } {
  const snap = loadPairingEvents(env);
  const byId = new Map<string, PairingEvent[]>();
  for (const e of snap.events) {
    const group = byId.get(e.pairingId) ?? [];
    group.push(e);
    byId.set(e.pairingId, group);
  }
  const artifacts = [...byId.values()]
    .map((group) => foldOne(group, now))
    .filter((a): a is PairingArtifact => a !== undefined)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { artifacts, chainOk: snap.chainOk };
}

// --- operations ------------------------------------------------------------

function normalizeScope(scope: string): string {
  const trimmed = scope.trim();
  return trimmed.length > 0 ? trimmed : "login";
}

function generateCode(rng: (n: number) => Buffer): string {
  const bytes = rng(8);
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    out += CODE_ALPHABET[(bytes[i] as number) % CODE_ALPHABET.length];
    if (i === 3) {
      out += "-";
    }
  }
  return out;
}

export interface RequestPairingInput {
  readonly scope?: string;
  readonly subject?: string;
  readonly windowMs?: number;
  readonly grantMs?: number;
  readonly io?: PairingIo;
}

export interface RequestPairingResult {
  readonly artifact: PairingArtifact;
  /** High-entropy secret the REQUESTING box keeps in memory to claim its own grant. Never persisted. */
  readonly verifier: string;
  /** Approval URL — only present when `OMEGA_PAIR_URL_BASE` is configured (browser route is a backend delta). */
  readonly url?: string;
  readonly quarantinedTo?: string;
}

/** Emit a pending pairing artifact + receipt. Returns the ephemeral verifier (kept in memory, never written). */
export function requestPairing(input: RequestPairingInput = {}): RequestPairingResult {
  const io = input.io ?? {};
  const env = io.env ?? process.env;
  const nowMs = (io.now ?? (() => Date.now()))();
  const rng = io.rng ?? randomBytes;
  const pairingId = rng(9).toString("hex");
  const code = generateCode(rng);
  const verifier = rng(32).toString("hex");
  const scope = normalizeScope(ownField(input, "scope") ?? "login");
  const subject = (input.subject ?? "operator").trim() || "operator";
  const windowMs = input.windowMs && input.windowMs > 0 ? input.windowMs : DEFAULT_WINDOW_MS;
  const grantMs = input.grantMs && input.grantMs > 0 ? input.grantMs : DEFAULT_GRANT_MS;
  const { event, quarantinedTo } = appendEvent(io, {
    pairingId,
    code,
    type: "requested",
    scope,
    subject,
    actor: subject,
    at: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + windowMs).toISOString(),
    grantExpiresAt: new Date(nowMs + grantMs).toISOString(),
    verifierHash: sha256(verifier),
    detail: ""
  });
  return {
    artifact: foldOne([event], nowMs) as PairingArtifact,
    verifier,
    ...(pairingApprovalUrl(code, env) !== undefined ? { url: pairingApprovalUrl(code, env) as string } : {}),
    ...(quarantinedTo !== undefined ? { quarantinedTo } : {})
  };
}

function eventFromArtifact(art: PairingArtifact, type: PairingEventType, actor: string, detail: string, nowMs: number): Omit<PairingEvent, "seq" | "prevHash" | "hash"> {
  return {
    pairingId: art.id,
    code: art.code,
    type,
    scope: art.scope,
    subject: art.subject,
    actor,
    at: new Date(nowMs).toISOString(),
    expiresAt: art.expiresAt,
    grantExpiresAt: art.grantExpiresAt,
    verifierHash: art.verifierHash,
    detail
  };
}

export interface ApprovePairingInput {
  readonly code: string;
  readonly actor?: string;
  readonly detail?: string;
  readonly io?: PairingIo;
}

/** Approve a pending pairing (the trusted device's action). Single-use: refuses re-approve/expired/revoked. */
export function approvePairing(input: ApprovePairingInput): PairingActionResult {
  const io = input.io ?? {};
  const env = io.env ?? process.env;
  const nowMs = (io.now ?? (() => Date.now()))();
  const snap = loadPairingEvents(env);
  if (!snap.chainOk) {
    return { ok: false, chainOk: false, reason: "chain-unverified" };
  }
  const art = foldByCode(snap.events, input.code, nowMs);
  if (art === undefined) {
    return { ok: false, chainOk: true, reason: "not-found" };
  }
  const refusal = refusalFor(art, "approve");
  if (refusal !== undefined) {
    return { ok: false, chainOk: true, reason: refusal, artifact: art };
  }
  const { event } = appendEvent(io, eventFromArtifact(art, "approved", (ownField(input, "actor") ?? "operator").trim() || "operator", input.detail ?? "", nowMs));
  const updated = foldByCode([...snap.events, event], input.code, nowMs) as PairingArtifact;
  return { ok: true, chainOk: true, artifact: updated };
}

export interface ClaimPairingInput {
  readonly code: string;
  readonly verifier: string;
  readonly io?: PairingIo;
}

/** Claim an approved pairing from the requesting box. Verifier-bound + single-use: yields the scoped grant once. */
export function claimPairing(input: ClaimPairingInput): PairingActionResult {
  const io = input.io ?? {};
  const env = io.env ?? process.env;
  const nowMs = (io.now ?? (() => Date.now()))();
  const snap = loadPairingEvents(env);
  if (!snap.chainOk) {
    return { ok: false, chainOk: false, reason: "chain-unverified" };
  }
  const art = foldByCode(snap.events, input.code, nowMs);
  if (art === undefined) {
    return { ok: false, chainOk: true, reason: "not-found" };
  }
  const refusal = refusalFor(art, "claim");
  if (refusal !== undefined) {
    return { ok: false, chainOk: true, reason: refusal, artifact: art };
  }
  if (sha256(input.verifier) !== art.verifierHash) {
    return { ok: false, chainOk: true, reason: "verifier-mismatch", artifact: art };
  }
  const { event } = appendEvent(io, eventFromArtifact(art, "consumed", art.subject, "", nowMs));
  const updated = foldByCode([...snap.events, event], input.code, nowMs) as PairingArtifact;
  return { ok: true, chainOk: true, artifact: updated, grant: makeGrant(updated, nowMs) };
}

export interface RevokePairingInput {
  readonly code: string;
  readonly actor?: string;
  readonly io?: PairingIo;
}

/** Revoke a pairing before it is claimed. Refuses an already-claimed (single-use grants are immutable here). */
export function revokePairing(input: RevokePairingInput): PairingActionResult {
  const io = input.io ?? {};
  const env = io.env ?? process.env;
  const nowMs = (io.now ?? (() => Date.now()))();
  const snap = loadPairingEvents(env);
  if (!snap.chainOk) {
    return { ok: false, chainOk: false, reason: "chain-unverified" };
  }
  const art = foldByCode(snap.events, input.code, nowMs);
  if (art === undefined) {
    return { ok: false, chainOk: true, reason: "not-found" };
  }
  if (art.status === "consumed") {
    return { ok: false, chainOk: true, reason: "already-consumed", artifact: art };
  }
  if (art.status === "revoked") {
    return { ok: false, chainOk: true, reason: "revoked", artifact: art };
  }
  const { event } = appendEvent(io, eventFromArtifact(art, "revoked", (ownField(input, "actor") ?? "operator").trim() || "operator", "", nowMs));
  const updated = foldByCode([...snap.events, event], input.code, nowMs) as PairingArtifact;
  return { ok: true, chainOk: true, artifact: updated };
}

function refusalFor(art: PairingArtifact, action: "approve" | "claim"): PairingRefusal | undefined {
  if (art.status === "expired") {
    return "expired";
  }
  if (art.status === "revoked") {
    return "revoked";
  }
  if (art.status === "consumed") {
    return "already-consumed";
  }
  if (action === "approve") {
    return art.status === "approved" ? "already-approved" : undefined;
  }
  return art.status === "pending" ? "not-approved" : undefined; // claim requires approved
}

function makeGrant(art: PairingArtifact, nowMs: number): PairingGrant {
  return {
    grantId: `grant_${art.id}`,
    pairingId: art.id,
    scope: art.scope,
    subject: art.subject,
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: art.grantExpiresAt
  };
}

/** Approval URL for the browser route — only when configured (the route itself is a backend delta). */
export function pairingApprovalUrl(code: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const base = env.OMEGA_PAIR_URL_BASE?.trim();
  if (!base) {
    return undefined;
  }
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}code=${encodeURIComponent(code)}`;
}

// --- poll ------------------------------------------------------------------

export interface PollPairingInput {
  readonly code: string;
  readonly verifier: string;
  readonly io?: PairingIo;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly intervalMs?: number;
}

export interface PollPairingResult {
  readonly outcome: "granted" | "revoked" | "expired" | "timed-out";
  readonly grant?: PairingGrant;
  readonly artifact?: PairingArtifact;
}

/**
 * Poll the shared store until the pairing is approved (then claim it), revoked, or its window
 * expires. Terminates on the TTL clock — `now()` advancing past `expiresAt` ends the loop — so an
 * unapproved request never blocks forever. `sleep` is injectable for deterministic tests.
 */
export async function pollPairingApproval(input: PollPairingInput): Promise<PollPairingResult> {
  const io = input.io ?? {};
  const env = io.env ?? process.env;
  const nowFn = io.now ?? (() => Date.now());
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const interval = input.intervalMs && input.intervalMs > 0 ? input.intervalMs : 2000;
  for (;;) {
    const snap = loadPairingEvents(env);
    const art = snap.chainOk ? foldByCode(snap.events, input.code, nowFn()) : undefined;
    if (art === undefined) {
      return { outcome: "expired" };
    }
    if (art.status === "approved") {
      const claimed = claimPairing({ code: input.code, verifier: input.verifier, io });
      if (claimed.ok && claimed.grant) {
        return { outcome: "granted", grant: claimed.grant, ...(claimed.artifact ? { artifact: claimed.artifact } : {}) };
      }
    }
    if (art.status === "consumed") {
      return { outcome: "granted", artifact: art };
    }
    if (art.status === "revoked") {
      return { outcome: "revoked", artifact: art };
    }
    if (art.status === "expired") {
      return { outcome: "expired", artifact: art };
    }
    await sleep(interval);
  }
}

// --- UX driver (omega login --pair ...) ------------------------------------

export interface PairLoginIo {
  readonly stdout: { write(value: string): boolean };
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly rng?: (size: number) => Buffer;
  readonly isTty?: boolean;
}

const REFUSAL_MESSAGE: Record<PairingRefusal, string> = {
  "not-found": "no pairing request matches that code (it may have expired and been cleared)",
  expired: "that pairing request has expired — start a new one with `omega login --pair`",
  revoked: "that pairing request was revoked",
  "already-approved": "that request was already approved — the requesting box can claim it once",
  "already-consumed": "that grant was already claimed (single-use)",
  "not-approved": "that request has not been approved yet",
  "verifier-mismatch": "this box did not originate that request (verifier mismatch) — refusing to claim it",
  "chain-unverified":
    "the pairing receipt chain failed integrity verification on this machine — fail-closed. Start fresh with `omega login --pair`."
};

function flagValue(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function minutesToMs(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 60 * 1000) : undefined;
}

/** Entry point for `omega login --pair [approve|revoke|status] ...`. Returns a process exit code. */
export async function runPairLogin(args: readonly string[], io: PairLoginIo): Promise<number> {
  const rest = args.filter((a) => a !== "--pair");
  const pairingIo: PairingIo = { ...(io.env ? { env: io.env } : {}), ...(io.now ? { now: io.now } : {}), ...(io.rng ? { rng: io.rng } : {}) };
  if (rest.includes("--help") || rest.includes("-h")) {
    io.stdout.write(pairLoginHelp());
    return 0;
  }
  const verb = rest.find((a) => !a.startsWith("--")) ?? "request";
  if (verb === "approve") {
    return approveVerb(rest, io, pairingIo);
  }
  if (verb === "revoke") {
    return revokeVerb(rest, io, pairingIo);
  }
  if (verb === "status" || verb === "list") {
    return statusVerb(io, pairingIo);
  }
  return requestVerb(rest, io, pairingIo);
}

function positionalAfter(rest: readonly string[], verb: string): string | undefined {
  const i = rest.indexOf(verb);
  for (let j = i + 1; j < rest.length; j += 1) {
    const token = rest[j] as string;
    if (!token.startsWith("--")) {
      return token;
    }
  }
  return undefined;
}

async function requestVerb(rest: readonly string[], io: PairLoginIo, pairingIo: PairingIo): Promise<number> {
  const windowMs = minutesToMs(flagValue(rest, "--ttl"));
  const grantMs = minutesToMs(flagValue(rest, "--grant-ttl"));
  const result = requestPairing({
    io: pairingIo,
    scope: flagValue(rest, "--scope") ?? "login",
    subject: flagValue(rest, "--subject") ?? "operator",
    ...(windowMs !== undefined ? { windowMs } : {}),
    ...(grantMs !== undefined ? { grantMs } : {})
  });
  const art = result.artifact;
  const mins = Math.round((Date.parse(art.expiresAt) - Date.parse(art.createdAt)) / 60000);
  io.stdout.write("Pairing request created — approve it from a device you trust to connect this box.\n");
  io.stdout.write(`  code:    ${art.code}   (single-use · expires in ${mins}m)\n`);
  io.stdout.write(`  scope:   ${art.scope} · subject ${art.subject}\n`);
  io.stdout.write("This box opened no browser and no local port. Approve from another Omega install that shares this account:\n");
  io.stdout.write(`  omega login --pair approve ${art.code}\n`);
  if (ownField(result, "url") !== undefined) {
    io.stdout.write(`Or open on any device: ${ownField(result, "url")}\n`);
  } else {
    io.stdout.write("(Browser approval needs OMEGA_PAIR_URL_BASE set to a pairing endpoint; the install-to-install path above works now.)\n");
  }
  if (result.quarantinedTo !== undefined) {
    io.stdout.write(`  note: a prior pairing store failed integrity checks and was set aside → pairing/${result.quarantinedTo}\n`);
  }
  if (rest.includes("--emit-only")) {
    io.stdout.write("Not polling (--emit-only). Check later with `omega login --pair status`.\n");
    return 0;
  }
  const poll = await pollPairingApproval({
    code: art.code,
    verifier: result.verifier,
    io: pairingIo,
    ...(io.sleep ? { sleep: io.sleep } : {})
  });
  if (poll.outcome === "granted" && poll.grant) {
    io.stdout.write(`\n${formatGrantReceipt(poll.grant)}\n`);
    return 0;
  }
  const tail =
    poll.outcome === "revoked"
      ? "pairing was revoked before it was claimed."
      : "pairing window closed before it was approved — run `omega login --pair` to try again.";
  io.stdout.write(`\n✗ not paired — ${tail}\n`);
  return 1;
}

function approveVerb(rest: readonly string[], io: PairLoginIo, pairingIo: PairingIo): number {
  const code = positionalAfter(rest, "approve");
  if (code === undefined) {
    io.stdout.write("usage: omega login --pair approve <code> [--as <label>]\n");
    return 1;
  }
  const as = flagValue(rest, "--as");
  const result = approvePairing({ code, io: pairingIo, ...(as ? { actor: as } : {}) });
  if (result.ok && result.artifact) {
    io.stdout.write(`✓ approved ${result.artifact.code} — the requesting box can now claim it once (single-use).\n`);
    io.stdout.write("  recorded in the pairing receipt chain (chain ✓)\n");
    return 0;
  }
  io.stdout.write(`✗ ${REFUSAL_MESSAGE[result.reason ?? "not-found"]}\n`);
  return 1;
}

function revokeVerb(rest: readonly string[], io: PairLoginIo, pairingIo: PairingIo): number {
  const code = positionalAfter(rest, "revoke");
  if (code === undefined) {
    io.stdout.write("usage: omega login --pair revoke <code>\n");
    return 1;
  }
  const result = revokePairing({ code, io: pairingIo });
  if (result.ok && result.artifact) {
    io.stdout.write(`✓ revoked ${result.artifact.code} — it can no longer be approved or claimed.\n`);
    return 0;
  }
  io.stdout.write(`✗ ${REFUSAL_MESSAGE[result.reason ?? "not-found"]}\n`);
  return 1;
}

function statusVerb(io: PairLoginIo, pairingIo: PairingIo): number {
  const env = pairingIo.env ?? process.env;
  const now = (pairingIo.now ?? (() => Date.now()))();
  const { artifacts, chainOk } = listPairings(env, now);
  if (artifacts.length === 0) {
    io.stdout.write("No pairing requests on this box. Create one with `omega login --pair`.\n");
    return 0;
  }
  io.stdout.write(`Pairings (${artifacts.length}) · receipt chain ${chainOk ? "✓" : "✗ FAILED — nothing below is honored (fail-closed)"}\n`);
  for (const a of artifacts) {
    io.stdout.write(`  ${a.code}  ${a.status.padEnd(9)} ${a.scope} · ${a.subject} · expires ${a.expiresAt}\n`);
  }
  return 0;
}

/** True, mechanism-speaking receipt for a claimed grant (no overclaim: states the credential boundary). */
export function formatGrantReceipt(grant: PairingGrant): string {
  const lines = [
    `✓ paired — grant ${grant.grantId} · scope ${grant.scope} · subject ${grant.subject}`,
    `  valid until ${grant.expiresAt} · single-use · recorded in the pairing receipt chain (chain ✓)`
  ];
  if (grant.scope === "login") {
    lines.push("  this is a verified pairing grant; materializing model credentials from it uses the paired account's token service.");
  }
  return lines.join("\n");
}

function pairLoginHelp(): string {
  return [
    "omega login --pair [approve <code> | revoke <code> | status] [options]",
    "",
    "Pair a headless box (SSH/CI/container) without opening a browser on it. The box prints a",
    "single-use, time-boxed code; you approve it from another trusted Omega install that shares this",
    "account; the box then claims a scoped grant. Every step is a receipt in a hash-chained log.",
    "",
    "  omega login --pair                       request + wait for approval (no browser, no local port)",
    "  omega login --pair --emit-only           request only; check later with `--pair status`",
    "  omega login --pair --subject society:researcher --scope tools:web_search",
    "                                           request a SCOPED society credential",
    "  omega login --pair approve <code>        approve a pending request (run on the trusted device)",
    "  omega login --pair revoke <code>         revoke a request before it is claimed",
    "  omega login --pair status                list pairings + verify the receipt chain",
    "",
    "Options: --ttl <minutes> (approval window) · --grant-ttl <minutes> · --as <label> (approver)",
    "Browser approval from any device also works once OMEGA_PAIR_URL_BASE names a pairing endpoint.",
    ""
  ].join("\n");
}
import { ownField, regExpTest } from "../own-fields.js";
