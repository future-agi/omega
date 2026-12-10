// A deployment's audit events, as `GET {base}/workspace/deployments/{id}/events` answers them
// (listWorkspaceDeploymentEvents in the control plane's customer contract): one page, oldest first, append-only and
// hash-chained, kept after a delete. The contract has no query parameters.
//
// The parser keeps only the fields typed below, so a field the control plane adds later (or a credential in one) never
// reaches a result. A missing required field, a wrong type or a value outside its documented shape makes the whole
// page invalid: the caller reports an invalid response and shows none of it. Enumerated values (action, outcome,
// operation) are kept as identifiers, so a value a newer control plane adds still reads.

/** A tombstone: when, by whom and by which delete operation the deployment was deleted. */
export interface DeploymentEventsDeletion {
  readonly at: string;
  readonly by: string;
  readonly operationId: string;
  readonly quarantined: boolean;
}

/** What an event changed in the deployment's settings: setting and secret names only, never values. */
export interface DeploymentEventChanges {
  readonly env: { readonly added: readonly string[]; readonly removed: readonly string[]; readonly replaced: readonly string[] } | null;
  readonly secretRefs: { readonly added: readonly string[]; readonly removed: readonly string[] } | null;
  readonly size: { readonly from: string | null; readonly to: string | null } | null;
}

/** One audit event. */
export interface DeploymentAuditEvent {
  readonly id: string;
  readonly seq: number;
  readonly at: string;
  readonly recordedAt: string;
  /** The account that asked for it. */
  readonly actor: string;
  /** The actor's current name in the workspace, when known (resolved on read; not hashed). */
  readonly actorDisplayName: string | null;
  /** `deployment.created`, `deployment.revision_live`, `deployment.rolled_back`, `domain.added`, ... */
  readonly action: string;
  /** `succeeded`, `failed` or `cancelled`. */
  readonly outcome: string;
  /** `create`, `deploy`, `rollback`, `token_rotation`, `restart`, `delete`, `scaling` or `domain`. */
  readonly operation: string;
  readonly revision: number | null;
  readonly previousRevision: number | null;
  readonly bundleSha256: string | null;
  /** The Idempotency-Key of the request that started it. */
  readonly requestId: string | null;
  /** The delete operation, on delete events. */
  readonly operationId: string | null;
  readonly message: string | null;
  readonly previousHash: string | null;
  readonly hash: string;
  /** Null when the event reports no change set (or omits it). */
  readonly changes: DeploymentEventChanges | null;
  /** Custom-domain certificate events only. */
  readonly hostname?: string;
  readonly certificate?: string;
  readonly certificateExpiresAt?: string | null;
}

/** The control plane's check of the event chain. */
export interface DeploymentEventsIntegrity {
  readonly count: number;
  readonly headHash: string | null;
  /** Every line parsed, every hash recomputed and every link matched. */
  readonly verified: boolean;
  readonly firstBreak: { readonly seq: number | null; readonly reason: string } | null;
  /** After a delete: whether the log still holds, unchanged, the events its tombstone counted; null before a delete. */
  readonly matchesTombstone: boolean | null;
}

/** A deployment's audit events page. */
export interface DeploymentEvents {
  readonly schemaVersion: string;
  readonly deploymentId: string;
  readonly name: string | null;
  readonly deleted: DeploymentEventsDeletion | null;
  /** Oldest first, as the control plane sent them. */
  readonly events: readonly DeploymentAuditEvent[];
  readonly integrity: DeploymentEventsIntegrity;
}

const SCHEMA_VERSION = "omega-workspace-deployments/v1";

/** Thrown inside the parser only; the caller turns it into its own fixed "invalid response" error. */
class Invalid extends Error {}

/** The typed page, or undefined when `value` is not a valid answer for deployment `id`. */
export function parseDeploymentEvents(value: unknown, id: string): DeploymentEvents | undefined {
  try { return page(value, id); } catch (error) { if (error instanceof Invalid) return undefined; throw error; }
}

function page(value: unknown, id: string): DeploymentEvents {
  const body = object(value);
  if (field(body, "schemaVersion") !== SCHEMA_VERSION) throw new Invalid();
  if (field(body, "deploymentId") !== id) throw new Invalid();
  const listed = field(body, "events");
  if (!Array.isArray(listed)) throw new Invalid();
  const events: DeploymentAuditEvent[] = [];
  for (let index = 0; index < listed.length; index += 1) events.push(event(Object.hasOwn(listed, index) ? listed[index] : undefined));
  return {
    schemaVersion: SCHEMA_VERSION, deploymentId: id, name: nullable(required(body, "name"), (item) => text(item, 40, true)),
    deleted: nullable(required(body, "deleted"), deletion), events, integrity: integrity(field(body, "integrity"))
  };
}

function deletion(value: unknown): DeploymentEventsDeletion {
  const body = object(value);
  return {
    at: dateTime(field(body, "at")), by: text(field(body, "by"), 256, true), operationId: deleteOperation(field(body, "operationId")),
    quarantined: flag(field(body, "quarantined"))
  };
}

function event(value: unknown): DeploymentAuditEvent {
  const body = object(value);
  const result: DeploymentAuditEvent = {
    id: text(field(body, "id"), 160),
    seq: whole(field(body, "seq"), 1),
    at: dateTime(field(body, "at")),
    recordedAt: dateTime(field(body, "recordedAt")),
    actor: text(field(body, "actor"), 256, true),
    actorDisplayName: nullable(required(body, "actorDisplayName"), (item) => text(item, 80, true)),
    action: identifier(field(body, "action")),
    outcome: identifier(field(body, "outcome")),
    operation: identifier(field(body, "operation")),
    revision: nullable(required(body, "revision"), (item) => whole(item, 1)),
    previousRevision: nullable(required(body, "previousRevision"), (item) => whole(item, 1)),
    bundleSha256: nullable(required(body, "bundleSha256"), sha256),
    requestId: nullable(required(body, "requestId"), (item) => text(item, 256, true)),
    operationId: nullable(required(body, "operationId"), deleteOperation),
    message: nullable(required(body, "message"), (item) => text(item, 4096, true)),
    previousHash: nullable(required(body, "previousHash"), sha256),
    hash: sha256(field(body, "hash")),
    changes: Object.hasOwn(body, "changes") ? nullable(field(body, "changes"), changes) : null
  };
  const extra: { hostname?: string; certificate?: string; certificateExpiresAt?: string | null } = {};
  if (Object.hasOwn(body, "hostname")) extra.hostname = text(field(body, "hostname"), 253);
  if (Object.hasOwn(body, "certificate")) extra.certificate = identifier(field(body, "certificate"));
  if (Object.hasOwn(body, "certificateExpiresAt")) extra.certificateExpiresAt = nullable(field(body, "certificateExpiresAt"), dateTime);
  return { ...result, ...extra };
}

function changes(value: unknown): DeploymentEventChanges {
  const body = object(value);
  return {
    env: nullable(required(body, "env"), (item) => {
      const env = object(item);
      return { added: names(field(env, "added")), removed: names(field(env, "removed")), replaced: names(field(env, "replaced")) };
    }),
    secretRefs: nullable(required(body, "secretRefs"), (item) => {
      const refs = object(item);
      return { added: names(field(refs, "added")), removed: names(field(refs, "removed")) };
    }),
    size: nullable(required(body, "size"), (item) => {
      const size = object(item);
      return { from: nullable(required(size, "from"), sizeName), to: nullable(required(size, "to"), sizeName) };
    })
  };
}

function integrity(value: unknown): DeploymentEventsIntegrity {
  const body = object(value);
  return {
    count: whole(field(body, "count"), 0),
    headHash: nullable(required(body, "headHash"), sha256),
    verified: flag(field(body, "verified")),
    firstBreak: nullable(required(body, "firstBreak"), (item) => {
      const fault = object(item);
      return { seq: nullable(required(fault, "seq"), (seq) => whole(seq, 1)), reason: text(field(fault, "reason"), 300, true) };
    }),
    matchesTombstone: nullable(required(body, "matchesTombstone"), flag)
  };
}

// ---- shapes (no regular expressions: their methods can be replaced at run time) -------------------------------------

function object(value: unknown): object {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Invalid();
  return value;
}

/** An own property only: a value a polluted Object.prototype holds never answers. */
function field(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** A field the contract requires even when it may be null. */
function required(value: object, key: string): unknown {
  if (!Object.hasOwn(value, key)) throw new Invalid();
  return (value as Record<string, unknown>)[key];
}

function nullable<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === null ? null : read(value);
}

function text(value: unknown, max: number, empty = false): string {
  if (typeof value !== "string" || value.length > max || (!empty && value.length === 0)) throw new Invalid();
  return value;
}

function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Invalid();
  return value;
}

function whole(value: unknown, least: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < least) throw new Invalid();
  return value;
}

function names(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 128) throw new Invalid();
  const out: string[] = [];
  for (let index = 0; index < value.length; index += 1) out.push(text(Object.hasOwn(value, index) ? value[index] : undefined, Number.POSITIVE_INFINITY));
  return out;
}

function charsIn(value: string, accept: (code: number, index: number) => boolean): boolean {
  for (let index = 0; index < value.length; index += 1) if (!accept(value.charCodeAt(index), index)) return false;
  return true;
}

const digit = (code: number) => code >= 48 && code <= 57;
const lowerHex = (code: number) => digit(code) || (code >= 97 && code <= 102);
const lower = (code: number) => code >= 97 && code <= 122;

function sha256(value: unknown): string {
  if (typeof value !== "string" || value.length !== 64 || !charsIn(value, lowerHex)) throw new Invalid();
  return value;
}

/** `del-` and 16 lowercase hex digits. */
function deleteOperation(value: unknown): string {
  if (typeof value !== "string" || value.length !== 20 || !value.startsWith("del-") || !charsIn(value.slice(4), lowerHex)) throw new Invalid();
  return value;
}

/** A size class name: 1 to 32 of a-z, 0-9 and `-`. */
function sizeName(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 32 || !charsIn(value, (code) => lower(code) || digit(code) || code === 45)) throw new Invalid();
  return value;
}

/** An enumerated value: a lowercase letter, then lowercase letters, digits, `_` and `.`, at most 64. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64 ||
    !charsIn(value, (code, index) => index === 0 ? lower(code) : lower(code) || digit(code) || code === 95 || code === 46)) throw new Invalid();
  return value;
}

/** An RFC 3339 date-time: YYYY-MM-DDTHH:MM:SS, optional fraction, then Z or ±HH:MM; a real calendar time. */
function dateTime(value: unknown): string {
  if (typeof value !== "string" || value.length < 20 || value.length > 40) throw new Invalid();
  const at = (index: number) => value.charCodeAt(index);
  const digits = (from: number, to: number) => { for (let index = from; index < to; index += 1) if (!digit(at(index))) return false; return true; };
  const t = value[10];
  if (!digits(0, 4) || value[4] !== "-" || !digits(5, 7) || value[7] !== "-" || !digits(8, 10) || (t !== "T" && t !== "t") ||
    !digits(11, 13) || value[13] !== ":" || !digits(14, 16) || value[16] !== ":" || !digits(17, 19)) throw new Invalid();
  let index = 19;
  if (value[index] === ".") { index += 1; const start = index; while (index < value.length && digit(at(index))) index += 1; if (index === start) throw new Invalid(); }
  const zone = value.slice(index);
  if (!(zone === "Z" || zone === "z" || (zone.length === 6 && (zone[0] === "+" || zone[0] === "-") && digits(index + 1, index + 3) && zone[3] === ":" && digits(index + 4, index + 6)))) {
    throw new Invalid();
  }
  const month = Number(value.slice(5, 7)), day = Number(value.slice(8, 10)), year = Number(value.slice(0, 4));
  const days = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]! || Number(value.slice(11, 13)) > 23 || Number(value.slice(14, 16)) > 59 ||
    Number(value.slice(17, 19)) > 59 || !Number.isFinite(Date.parse(value))) throw new Invalid();
  return value;
}

/** True when `value` is the RFC 3339 date-time this parser accepts (deployment-runs.ts reads its times the same way). */
export function isDeploymentDateTime(value: unknown): value is string {
  try { dateTime(value); return true; } catch (error) { if (error instanceof Invalid) return false; throw error; }
}
