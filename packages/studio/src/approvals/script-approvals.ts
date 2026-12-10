// Chat script approvals: one concern. A chat session that records orchestration scripts to this server registers a script
// that waits for a person; this keeps those records in memory (a restart drops them, and a chat whose record is gone decides
// at its terminal card alone) and builds each as an `ApprovalRecordV1` (kind orchestration-script, id osa-...).
// Rules held here:
//  - one first-wins decision (`decide`) settles a pending, unexpired record; every other call answers the existing outcome;
//  - a record past its expiresAt is finalized on any read as `withdrawn` (reason `expired`), once;
//  - a withdrawn record stays withdrawn;
//  - `allowed` is computed for each caller: the owner (the identity that registered it) may approve and deny, any other
//    caller may deny, and a record whose text cannot be shown offers deny only; `crossUserApprove` lets others approve;
//  - the record holds the masked text and the sha256, and the server keeps the hash of the session nonce, not the nonce;
//  - one value-free audit event per final transition: no script text, no reason text.
// The server does not run the script: it records the decision, and the chat process runs the script.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  StudioProtocolError, type ApprovalActor, type ApprovalDecisionKind, type ApprovalEventKind, type ApprovalRecordV1, type ApprovalResolution,
  type ScriptApprovalRegisterRequest, type ScriptApprovalWaitResult
} from "@omega/studio-protocol";
import type { StudioDevStore } from "../store/dev-store.js";
import type { StudioServerState } from "../routes/route.js";

/** The most records the store keeps; the oldest final ones go first, and a store full of waiting ones takes back its oldest (reason replaced). */
export const SCRIPT_APPROVAL_STORE_LIMIT = 1000;
/** The most waiting records one owner holds; a further registration is refused (400). */
export const SCRIPT_APPROVAL_OWNER_PENDING_LIMIT = 50;
/** The most audit events kept; the oldest go first. */
export const SCRIPT_APPROVAL_AUDIT_LIMIT = 1000;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** Who a record is read or decided for: the server's authenticated identity, not a body field. */
export interface ScriptApprovalCaller {
  /** What the owner check and the audit trail compare: the serve user's identity, else the receipt actor. */
  readonly id: string;
  /** How a record shows the caller: the receipt actor's kind and id, with the serve user's display name when there is one. */
  readonly actor: ApprovalActor;
}
/** The stored facts of one registered script. */
export interface ScriptApprovalEntry {
  readonly id: string;
  readonly sessionId: string;
  readonly threadId: string | undefined;
  readonly ownerId: string;
  readonly nonceHash: Buffer;
  readonly subjectSha256: string;
  readonly subject: ScriptApprovalRegisterRequest["subject"];
  readonly requestedAtMs: number;
  readonly expiresAtMs: number;
  status: "pending" | "resolved" | "withdrawn";
  decidedAtMs?: number;
  resolution?: { readonly decision: "approve" | "deny"; readonly reason?: string; readonly actorId: string; readonly actor: ApprovalActor; readonly surface: "console" | "terminal" };
  withdrawn?: { readonly reason: "chat_ended" | "cancelled" | "disconnected" | "expired" | "replaced" };
}
/** One value-free audit event for a final transition. */
export interface ScriptApprovalAuditEvent {
  readonly kind: "approved" | "denied" | "withdrawn" | "expired";
  readonly approvalId: string;
  readonly subjectSha256: string;
  readonly actorId: string;
  readonly surface: "console" | "terminal" | "chat" | "server";
  readonly at: string;
}
/** A change a stream shows: the entry as it stands after it. */
export interface ScriptApprovalChange { readonly kind: ApprovalEventKind; readonly at: string; readonly entry: ScriptApprovalEntry }

export type ScriptApprovalDecideOutcome =
  | { readonly kind: "decided" | "duplicate" | "conflict" | "withdrawn" | "expired"; readonly entry: ScriptApprovalEntry }
  | { readonly kind: "missing" };

const sha256Of = (text: string): Buffer => createHash("sha256").update(text).digest();

function newId(): string {
  const bytes = randomBytes(16);
  return `osa-${Array.from(bytes, (byte) => ALPHABET[byte % 32]).join("")}`;
}

/** Whether the nonce is the one the entry was registered with (the server holds only its sha256). */
export function scriptApprovalNonceMatches(entry: ScriptApprovalEntry, nonce: string): boolean {
  return timingSafeEqual(entry.nonceHash, sha256Of(nonce));
}

/** Whether `caller` may approve `entry`: its owner, or anyone with the cross-user opt-in; not when the text is withheld. */
export function scriptApprovalMayApprove(entry: ScriptApprovalEntry, callerId: string | undefined, crossUserApprove: boolean): boolean {
  if (entry.subject.textWithheld !== undefined) return false;
  return crossUserApprove || (callerId !== undefined && callerId === entry.ownerId);
}

/** The record as `callerId` reads it: `allowed` is the caller's (approve and deny for the owner, deny for another). */
export function scriptApprovalRecord(entry: ScriptApprovalEntry, callerId: string | undefined, crossUserApprove: boolean): ApprovalRecordV1 {
  const { subject } = entry;
  const resolution = entry.resolution;
  const resolved: ApprovalResolution | undefined = resolution === undefined ? undefined : {
    decision: resolution.decision as ApprovalDecisionKind, ...(resolution.reason === undefined ? {} : { reason: resolution.reason }),
    actor: resolution.actor, surface: resolution.surface
  };
  return {
    schema: "omega.approval/v1",
    id: entry.id,
    runId: entry.sessionId,
    ...(entry.threadId === undefined ? {} : { threadId: entry.threadId }),
    kind: "orchestration-script",
    source: "chat",
    title: `Run the orchestration script (sha256 ${entry.subjectSha256.slice(0, 12)})`,
    detail: "A chat session waits for this script; a deny does not run it.",
    risk: "high",
    subject: {
      label: subject.label,
      script: { sha256: entry.subjectSha256, bytes: subject.bytes, lines: subject.lines },
      bytes: subject.bytes, lines: subject.lines,
      ...(subject.text === undefined ? {} : { text: subject.text }),
      ...(subject.textWithheld === undefined ? {} : { textWithheld: subject.textWithheld }),
      ...(subject.name === undefined ? {} : { name: subject.name })
    },
    allowed: scriptApprovalMayApprove(entry, callerId, crossUserApprove) ? ["approve", "deny"] : ["deny"],
    onDeny: "stop_run",
    whoMayDecide: { roles: ["runs:update"] },
    status: entry.status,
    times: {
      requestedAt: new Date(entry.requestedAtMs).toISOString(), expiresAt: new Date(entry.expiresAtMs).toISOString(),
      ...(entry.decidedAtMs === undefined ? {} : { decidedAt: new Date(entry.decidedAtMs).toISOString() })
    },
    ...(resolved === undefined ? {} : { resolution: resolved }),
    ...(entry.withdrawn === undefined ? {} : { withdrawn: entry.withdrawn }),
    subjectSha256: entry.subjectSha256
  };
}

/** The wait answer for an entry: the binding triple (id, nonce, sha) and how the record stands. */
export function scriptApprovalWaitResult(entry: ScriptApprovalEntry, sessionNonce: string): ScriptApprovalWaitResult {
  const record = scriptApprovalRecord(entry, entry.ownerId, false);
  return {
    approvalId: entry.id, sessionNonce, subjectSha256: entry.subjectSha256, status: entry.status,
    ...(record.resolution === undefined ? {} : { resolution: record.resolution }),
    ...(record.withdrawn === undefined ? {} : { withdrawn: record.withdrawn })
  };
}

export class ScriptApprovalStore {
  private readonly entries = new Map<string, ScriptApprovalEntry>();
  private readonly trail: ScriptApprovalAuditEvent[] = [];
  private readonly listeners = new Set<(change: ScriptApprovalChange) => void>();
  private readonly waiters = new Map<string, Set<() => void>>();

  constructor(private readonly clock: () => Date) {}

  /** The audit trail so far: one value-free event per final transition. */
  audit(): readonly ScriptApprovalAuditEvent[] { return this.trail.map((event) => ({ ...event })); }

  subscribe(listener: (change: ScriptApprovalChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Finalizes every record past its expiresAt, then returns the records oldest first (registration order within one instant). */
  list(): ScriptApprovalEntry[] {
    for (const entry of this.entries.values()) this.sweep(entry);
    return [...this.entries.values()].sort((a, b) => a.requestedAtMs - b.requestedAtMs);
  }

  get(id: string): ScriptApprovalEntry | undefined {
    const entry = this.entries.get(id);
    if (entry !== undefined) this.sweep(entry);
    return entry;
  }

  /** Stores a waiting script for `owner`; the nonce is kept as its hash. */
  register(owner: ScriptApprovalCaller, request: ScriptApprovalRegisterRequest): ScriptApprovalEntry {
    const entries = this.list();
    if (entries.filter((entry) => entry.status === "pending" && entry.ownerId === owner.id).length >= SCRIPT_APPROVAL_OWNER_PENDING_LIMIT) {
      throw new StudioProtocolError("rate_limited", `This caller already has ${SCRIPT_APPROVAL_OWNER_PENDING_LIMIT} scripts waiting for approval; decide or withdraw one first`, 400);
    }
    if (entries.length >= SCRIPT_APPROVAL_STORE_LIMIT) {
      // The oldest final record goes; a store full of waiting ones refuses (another owner's waiting record is never evicted).
      const old = entries.find((entry) => entry.status !== "pending");
      if (old === undefined) throw new StudioProtocolError("rate_limited", "The server holds the most scripts waiting for approval it keeps; try again later", 400);
      this.entries.delete(old.id);
      this.waiters.delete(old.id);
    }
    const now = this.clock().getTime();
    let id = newId();
    while (this.entries.has(id)) id = newId();
    const entry: ScriptApprovalEntry = {
      id, sessionId: request.sessionId, threadId: request.threadId, ownerId: owner.id, nonceHash: sha256Of(request.sessionNonce),
      subjectSha256: request.subjectSha256, subject: request.subject, requestedAtMs: now, expiresAtMs: now + request.ttlMs, status: "pending"
    };
    this.entries.set(id, entry);
    this.emit("approval.requested", entry, now);
    // The record is finalized at its expiry even when nobody reads it, so a stream and the audit trail see it.
    const timer = setTimeout(() => { this.get(id); }, Math.min(request.ttlMs + 5, 2_147_000_000));
    timer.unref();
    return entry;
  }

  /** The first decision settles a pending, unexpired record; any other call answers what the record already holds. */
  decide(id: string, input: {
    readonly decision: "approve" | "deny"; readonly reason?: string; readonly actorId: string; readonly actor: ApprovalActor; readonly surface: "console" | "terminal";
  }): ScriptApprovalDecideOutcome {
    const entry = this.get(id);
    if (entry === undefined) return { kind: "missing" };
    if (entry.status === "pending") {
      const now = this.clock().getTime();
      entry.status = "resolved";
      entry.decidedAtMs = now;
      entry.resolution = {
        decision: input.decision, ...(input.reason === undefined ? {} : { reason: input.reason }),
        actorId: input.actorId, actor: input.actor, surface: input.surface
      };
      this.audit1(input.decision === "approve" ? "approved" : "denied", entry, input.actorId, input.surface, now);
      this.emit("approval.resolved", entry, now);
      this.wake(id);
      return { kind: "decided", entry };
    }
    if (entry.status === "withdrawn") return { kind: entry.withdrawn?.reason === "expired" ? "expired" : "withdrawn", entry };
    return { kind: entry.resolution?.decision === input.decision ? "duplicate" : "conflict", entry };
  }

  /** The chat takes a pending record back; it stays withdrawn. A final record is returned as it is. */
  withdraw(id: string, reason: "chat_ended" | "cancelled" | "disconnected"): ScriptApprovalEntry | undefined {
    const entry = this.get(id);
    if (entry === undefined || entry.status !== "pending") return entry;
    this.finalizeWithdrawn(entry, reason, "chat", entry.ownerId, "withdrawn");
    return entry;
  }

  /** Resolves when the record is not pending, after `ms`, or when `signal` aborts; then finalizes an expired record. */
  async settled(entry: ScriptApprovalEntry, ms: number, signal?: AbortSignal): Promise<void> {
    if (this.get(entry.id)?.status !== "pending" || ms <= 0) return;
    const untilExpiry = Math.max(0, entry.expiresAtMs - this.clock().getTime()) + 5;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); const set = this.waiters.get(entry.id); set?.delete(done); if (set?.size === 0) this.waiters.delete(entry.id); resolve(); };
      const timer = setTimeout(done, Math.min(ms, untilExpiry));
      let set = this.waiters.get(entry.id);
      if (set === undefined) { set = new Set(); this.waiters.set(entry.id, set); }
      set.add(done);
      signal?.addEventListener("abort", done, { once: true });
      if (signal?.aborted === true) done();
    });
    this.get(entry.id);
  }

  private sweep(entry: ScriptApprovalEntry): void {
    if (entry.status === "pending" && this.clock().getTime() >= entry.expiresAtMs) this.finalizeWithdrawn(entry, "expired", "server", "server", "expired");
  }

  private finalizeWithdrawn(entry: ScriptApprovalEntry, reason: NonNullable<ScriptApprovalEntry["withdrawn"]>["reason"], surface: "chat" | "server", actorId: string, kind: "withdrawn" | "expired"): void {
    const now = this.clock().getTime();
    entry.status = "withdrawn";
    entry.decidedAtMs = now;
    entry.withdrawn = { reason };
    this.audit1(kind, entry, actorId, surface, now);
    this.emit("approval.withdrawn", entry, now);
    this.wake(entry.id);
  }

  private audit1(kind: ScriptApprovalAuditEvent["kind"], entry: ScriptApprovalEntry, actorId: string, surface: ScriptApprovalAuditEvent["surface"], at: number): void {
    this.trail.push({ kind, approvalId: entry.id, subjectSha256: entry.subjectSha256, actorId, surface, at: new Date(at).toISOString() });
    if (this.trail.length > SCRIPT_APPROVAL_AUDIT_LIMIT) this.trail.splice(0, this.trail.length - SCRIPT_APPROVAL_AUDIT_LIMIT);
  }

  private emit(kind: ApprovalEventKind, entry: ScriptApprovalEntry, at: number): void {
    const change: ScriptApprovalChange = { kind, at: new Date(at).toISOString(), entry };
    for (const listener of [...this.listeners]) { try { listener(change); } catch { /* a broken stream must not undo a decision */ } }
  }

  private wake(id: string): void { for (const done of [...(this.waiters.get(id) ?? [])]) done(); }
}

const stores = new WeakMap<object, ScriptApprovalStore>();
/** The script approvals of a server (or its dev store): one in-memory store each, made on first use. */
export function studioScriptApprovals(source: Pick<StudioServerState, "devStore"> | StudioDevStore): ScriptApprovalStore {
  const store = "devStore" in source ? source.devStore : source;
  let found = stores.get(store);
  if (found === undefined) { found = new ScriptApprovalStore(() => store.clock()); stores.set(store, found); }
  return found;
}
