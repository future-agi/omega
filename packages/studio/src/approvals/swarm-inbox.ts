import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export type SwarmApprovalStatus = "pending" | "approved" | "denied";
export type SwarmApprovalDecision = "approve" | "deny";
export type SwarmApprovalActorKind =
  "human" | "user" | "worker" | "agent" | "bot" | "coordinator" | "system";

/** Who asked for an approval or decided it. Only a person may decide. */
export interface SwarmApprovalActor {
  readonly id: string;
  readonly kind: SwarmApprovalActorKind;
  readonly provenance?: string;
  readonly origin?: string;
  readonly source?: string;
  readonly claimedKind?: string;
  readonly display?: string;
}

/** The permissions of a swarm's workers. Fixed by whoever runs the swarm: a worker's request cannot widen it. */
export interface LockedSwarmPermissionProfile {
  readonly protocol: "omega-swarm-permission-profile/v1";
  readonly name: string;
  readonly swarmId: string;
  readonly locked: true;
  readonly managed: true;
  readonly mode: "managed";
  readonly allowedTools?: readonly string[];
  readonly deniedTools: readonly string[];
  readonly capabilities: readonly string[];
  readonly allowsTurbo: false;
  readonly allowsBypass: false;
}

/** What a worker sends to ask for an approval. Several names are taken for the swarm, the worker, the tool and its arguments. */
export interface SwarmApprovalRequest {
  readonly id?: string;
  readonly swarmId?: string;
  readonly swarm?: string;
  readonly workerId?: string;
  readonly worker?: string;
  readonly role?: string;
  readonly fingerprint?: string;
  readonly groupKey?: string;
  readonly tool?: string;
  readonly toolName?: string;
  readonly arguments?: unknown;
  readonly args?: unknown;
  readonly input?: unknown;
  readonly reason?: string;
  readonly requestedAt?: string | number | Date;
  readonly expiresAt?: string | number | Date;
  readonly ttlMs?: number;
  readonly actor?: SwarmApprovalActor | Record<string, unknown>;
  readonly actorKind?: SwarmApprovalActorKind;
  readonly permissionProfile?: unknown;
  readonly profile?: unknown;
  readonly requestedCapabilities?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly requestedTools?: readonly string[];
  readonly tools?: readonly string[];
  readonly bypass?: boolean;
  readonly turbo?: boolean;
  readonly remote?: boolean;
  readonly request?: unknown;
  readonly [key: string]: unknown;
}

export interface SwarmApprovalResolution {
  readonly decision: SwarmApprovalDecision;
  readonly actor: SwarmApprovalActor;
  readonly reason?: string;
  readonly at: string;
  readonly ruleId?: string;
}

/** One approval as the inbox keeps it, from the request to the decision. */
export interface SwarmApprovalRecord {
  readonly id: string;
  readonly swarmId: string;
  readonly workerId: string;
  readonly role: string;
  readonly fingerprint: string;
  readonly groupKey: string;
  readonly tool: string;
  readonly requested: unknown;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly status: SwarmApprovalStatus;
  readonly permissionProfile: LockedSwarmPermissionProfile;
  readonly resolution?: SwarmApprovalResolution;
}

export interface SwarmApprovalGroup {
  readonly swarmId: string;
  readonly fingerprint: string;
  readonly groupKey: string;
  readonly tool: string;
  readonly status: "pending" | "approved" | "denied" | "mixed";
  readonly count: number;
  readonly pending: number;
  readonly approvalIds: readonly string[];
  readonly workerIds: readonly string[];
  readonly roles: readonly string[];
  readonly records: readonly SwarmApprovalRecord[];
}

export interface SwarmApprovalAuditEntry {
  readonly id: string;
  readonly at: string;
  readonly kind: "requested" | "decided" | "expired" | "batch_decided" | "rule_promoted";
  readonly approvalIds: readonly string[];
  readonly swarmId: string;
  readonly actor?: SwarmApprovalActor;
  readonly decision?: SwarmApprovalDecision;
  readonly reason?: string;
  readonly ruleId?: string;
}

export interface SwarmApprovalRule {
  readonly protocol: "omega-swarm-approval-rules/v1";
  readonly ruleId: string;
  readonly swarmId: string;
  readonly fingerprint: string;
  readonly groupKey: string;
  readonly decision: SwarmApprovalDecision;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly previousMac: string;
  readonly mac: string;
  readonly prevHash: string;
  readonly hash: string;
}

export interface SwarmApprovalQuery {
  readonly swarmId?: string;
  readonly swarm?: string;
  readonly workerId?: string;
  readonly worker?: string;
  readonly status?: SwarmApprovalStatus | readonly SwarmApprovalStatus[];
  readonly fingerprint?: string;
  readonly groupKey?: string;
  readonly expiresAt?: string | number | Date;
  readonly expiresBefore?: string | number | Date;
  readonly expiresAfter?: string | number | Date;
  readonly limit?: number;
}

export interface SwarmApprovalPage {
  readonly approvals: readonly SwarmApprovalRecord[];
  readonly records: readonly SwarmApprovalRecord[];
  readonly total: number;
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export interface SwarmApprovalDecisionOptions {
  readonly reason?: string;
  readonly promoteRule?: boolean;
  readonly ruleTtlMs?: number;
  readonly ttlMs?: number;
  readonly ruleExpiresAt?: string | number | Date;
}

export interface SwarmApprovalDecisionResult extends SwarmApprovalRecord {
  readonly record: SwarmApprovalRecord;
  readonly audit: readonly SwarmApprovalAuditEntry[];
  readonly rule?: SwarmApprovalRule;
}

export interface SwarmApprovalBatchResult {
  readonly records: readonly SwarmApprovalRecord[];
  readonly approvals: readonly SwarmApprovalRecord[];
  readonly approvalIds: readonly string[];
  readonly audit: readonly SwarmApprovalAuditEntry[];
  readonly rule?: SwarmApprovalRule;
}

/** Settings of a {@link SwarmApprovalInbox}: its clock, the key that signs its standing rules, how long a request waits, and the permission profile. */
export interface SwarmApprovalInboxOptions {
  readonly clock?: () => number | Date;
  readonly hmacKey?: string | Uint8Array;
  readonly defaultTtlMs?: number;
  readonly expirySweepMs?: number;
  readonly startExpiryTimer?: boolean;
  readonly profile?: Partial<LockedSwarmPermissionProfile>;
}

/** A request or a decision the inbox refused, with a stable `code` and the HTTP `status` to answer with. */
export class SwarmApprovalError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: string,
    message: string,
    status = 400,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "SwarmApprovalError";
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

type Index = Map<string, Set<string>>;
type Clock = () => number;
type HeapItem = { readonly at: number; readonly id: string };

const PROTOCOL = "omega-swarm-approval-rules/v1" as const;
const GENESIS = "genesis";
const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_SWEEP_MS = 1000;
const HUMAN_KINDS = new Set<SwarmApprovalActorKind>(["human", "user"]);
const REMOTE_KINDS = new Set<SwarmApprovalActorKind>(["worker", "agent", "bot", "coordinator"]);
const PRIVILEGE_WORDS = /(?:turbo|bypass|full[-_ ]?access|unlocked|sudo|root|privilege|escalat)/iu;

const own = (value: object, key: string): unknown =>
  Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

function stable(value: unknown): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  )
    return JSON.stringify(value);
  if (value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map((item) => stable(item)).join(",")}]`;
  if (plain(value))
    return `{${Object.keys(value)
      .sort()
      .filter((key) => own(value, key) !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stable(own(value, key))}`)
      .join(",")}}`;
  return JSON.stringify(String(value));
}

function clone(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map((item) => clone(item));
  if (plain(value))
    return Object.fromEntries(Object.keys(value).map((key) => [key, clone(own(value, key))]));
  return String(value);
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    if (Array.isArray(value)) for (const item of value) freeze(item);
    else for (const key of Object.keys(value)) freeze(own(value as object, key));
  }
  return value;
}

function millis(value: string | number | Date | undefined, fallback: number): number {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : fallback;
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function iso(value: number): string {
  return new Date(value).toISOString();
}
function indexKey(...parts: string[]): string {
  return parts.join("\u0000");
}
function addIndex(index: Index, key: string, id: string): void {
  let ids = index.get(key);
  if (ids === undefined) {
    ids = new Set();
    index.set(key, ids);
  }
  ids.add(id);
}
function removeIndex(index: Index, key: string, id: string): void {
  const ids = index.get(key);
  if (ids === undefined) return;
  ids.delete(id);
  if (ids.size === 0) index.delete(key);
}
function normalizeActor(
  value: unknown,
  fallbackId: string,
  fallbackKind: SwarmApprovalActorKind = "worker",
): SwarmApprovalActor {
  if (!plain(value)) return freeze({ id: fallbackId, kind: fallbackKind });
  const id = text(own(value, "id")) ?? text(own(value, "principal")) ?? fallbackId;
  const kindValue = text(own(value, "kind")) ?? text(own(value, "actorKind")) ?? fallbackKind;
  const kind: SwarmApprovalActorKind =
    kindValue === "human" ||
    kindValue === "user" ||
    kindValue === "worker" ||
    kindValue === "agent" ||
    kindValue === "bot" ||
    kindValue === "coordinator" ||
    kindValue === "system"
      ? kindValue
      : fallbackKind;
  const result: {
    id: string;
    kind: SwarmApprovalActorKind;
    provenance?: string;
    origin?: string;
    source?: string;
    claimedKind?: string;
    display?: string;
  } = { id, kind };
  const provenance = text(own(value, "provenance"));
  if (provenance !== undefined) Object.assign(result, { provenance });
  const origin = text(own(value, "origin"));
  if (origin !== undefined) result.origin = origin;
  const source = text(own(value, "source"));
  if (source !== undefined) result.source = source;
  const claimedKind = text(own(value, "claimedKind"));
  if (claimedKind !== undefined) result.claimedKind = claimedKind;
  const display = text(own(value, "display"));
  if (display !== undefined) result.display = display;
  return freeze(result);
}

function profileValue(profile: unknown): Record<string, unknown> | undefined {
  if (!plain(profile)) return undefined;
  const nested = own(profile, "profile");
  return plain(nested) ? nested : profile;
}

function profileIsLocked(profile: unknown): profile is Partial<LockedSwarmPermissionProfile> {
  const value = profileValue(profile);
  return (
    value !== undefined &&
    own(value, "locked") === true &&
    own(value, "managed") !== false &&
    own(value, "allowsTurbo") !== true &&
    own(value, "allowsBypass") !== true
  );
}

function profileRequestedValues(request: SwarmApprovalRequest): string[] {
  const values = [
    request.tool,
    request.toolName,
    ...(request.requestedCapabilities ?? []),
    ...(request.capabilities ?? []),
    ...(request.requestedTools ?? []),
    ...(request.tools ?? []),
  ];
  return values
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter((value) => value !== "");
}

function validateProfile(
  profile: unknown,
  swarmId: string,
  request: SwarmApprovalRequest,
): LockedSwarmPermissionProfile {
  const value = profileValue(profile);
  const values = profileRequestedValues(request);
  if (
    request.bypass === true ||
    request.turbo === true ||
    values.some((item) => PRIVILEGE_WORDS.test(item))
  )
    throw new SwarmApprovalError(
      "PERMISSION_PROFILE_ESCALATION",
      "Turbo, bypass and privilege escalation are refused for remote workers.",
      403,
    );
  if (value === undefined) return createLockedPermissionProfile(swarmId);
  if (!profileIsLocked(value))
    throw new SwarmApprovalError(
      "PERMISSION_PROFILE_LOCKED",
      "Remote workers must use a locked managed swarm permission profile.",
      403,
    );
  const profileSwarm = text(own(value, "swarmId"));
  if (profileSwarm !== undefined && profileSwarm !== swarmId)
    throw new SwarmApprovalError(
      "PERMISSION_PROFILE_SCOPE",
      "The permission profile belongs to another swarm.",
      403,
    );
  const mode = text(own(value, "mode"));
  if (mode !== undefined && PRIVILEGE_WORDS.test(mode))
    throw new SwarmApprovalError(
      "PERMISSION_PROFILE_ESCALATION",
      "The managed swarm permission profile cannot enable privilege escalation.",
      403,
    );
  const denied = new Set(
    (Array.isArray(own(value, "deniedTools"))
      ? (own(value, "deniedTools") as unknown[])
      : []
    ).filter((item): item is string => typeof item === "string"),
  );
  if (values.some((item) => denied.has(item)))
    throw new SwarmApprovalError(
      "PERMISSION_PROFILE_TOOL_DENIED",
      "The requested tool is denied by the managed swarm profile.",
      403,
    );
  const allowedRaw = own(value, "allowedTools");
  if (Array.isArray(allowedRaw)) {
    const allowed = new Set(allowedRaw.filter((item): item is string => typeof item === "string"));
    if (values.some((item) => item !== "" && !allowed.has(item)))
      throw new SwarmApprovalError(
        "PERMISSION_PROFILE_TOOL_DENIED",
        "The requested tool is not allowed by the managed swarm profile.",
        403,
      );
  }
  return createLockedPermissionProfile(swarmId, value);
}

/** Makes the locked permission profile of a swarm. Turbo and bypass are always off in it. */
export function createLockedPermissionProfile(
  swarmId: string,
  profile: Partial<LockedSwarmPermissionProfile> = {},
): LockedSwarmPermissionProfile {
  const allowed = Array.isArray(profile.allowedTools) ? [...profile.allowedTools] : undefined;
  const denied = Array.isArray(profile.deniedTools) ? [...profile.deniedTools] : [];
  const capabilities = Array.isArray(profile.capabilities) ? [...profile.capabilities] : [];
  return freeze({
    protocol: "omega-swarm-permission-profile/v1" as const,
    name: text(profile.name) ?? `swarm-${swarmId}`,
    swarmId,
    locked: true as const,
    managed: true as const,
    mode: "managed" as const,
    ...(allowed === undefined ? {} : { allowedTools: allowed }),
    deniedTools: denied,
    capabilities,
    allowsTurbo: false as const,
    allowsBypass: false as const,
  });
}

export function isLockedPermissionProfile(value: unknown): value is LockedSwarmPermissionProfile {
  return profileIsLocked(value);
}
export function validateLockedPermissionProfile(
  profile: unknown,
  swarmId: string,
  request: SwarmApprovalRequest = {},
): LockedSwarmPermissionProfile {
  return validateProfile(profile, swarmId, request);
}
export const validateSwarmPermissionProfile = validateLockedPermissionProfile;

function actorCanDecide(actor: SwarmApprovalActor): boolean {
  if (!HUMAN_KINDS.has(actor.kind)) return false;
  const untrusted = ["provenance", "origin", "source", "claimedKind"]
    .map((field) => own(actor, field))
    .filter((item): item is string => typeof item === "string")
    .some(
      (item) =>
        REMOTE_KINDS.has(item as SwarmApprovalActorKind) ||
        /worker|agent|bot|coordinator/iu.test(item),
    );
  return !untrusted;
}

function fingerprintFor(input: SwarmApprovalRequest, tool: string): string {
  if (text(input.fingerprint) !== undefined) return text(input.fingerprint)!;
  const source = plain(input.request) ? input.request : input;
  const excluded = new Set([
    "id",
    "swarmId",
    "swarm",
    "workerId",
    "worker",
    "role",
    "actor",
    "actorKind",
    "requestedAt",
    "expiresAt",
    "ttlMs",
    "fingerprint",
    "groupKey",
    "permissionProfile",
    "profile",
    "remote",
  ]);
  const requested = plain(source)
    ? Object.fromEntries(
        Object.keys(source)
          .filter((key) => !excluded.has(key) && own(source, key) !== undefined)
          .map((key) => [key, clone(own(source, key))]),
      )
    : source;
  return createHash("sha256").update(stable({ tool, requested })).digest("hex");
}

function statusesOf(query: SwarmApprovalQuery): readonly SwarmApprovalStatus[] | undefined {
  const status = own(query, "status") as SwarmApprovalQuery["status"];
  if (status === undefined) return undefined;
  return typeof status === "string" ? [status] : status;
}

function decisionStatus(decision: SwarmApprovalDecision): SwarmApprovalStatus {
  return decision === "approve" ? "approved" : "denied";
}

/** The approvals that a swarm's workers ask for, indexed by swarm, worker, status and expiry. It lives in memory. */
export class SwarmApprovalInbox {
  private readonly recordsById = new Map<string, SwarmApprovalRecord>();
  private readonly swarmIndex: Index = new Map();
  private readonly workerIndex: Index = new Map();
  private readonly statusIndex: Index = new Map();
  private readonly fingerprintIndex: Index = new Map();
  private readonly groupIndex: Index = new Map();
  private readonly expiryIndex: Index = new Map();
  private readonly heap: HeapItem[] = [];
  private readonly auditLog: SwarmApprovalAuditEntry[] = [];
  private readonly rulesBySwarm = new Map<string, SwarmApprovalRule[]>();
  private readonly key: Uint8Array;
  private readonly clock: Clock;
  private readonly defaultTtlMs: number;
  private readonly timer?: ReturnType<typeof setInterval>;

  public constructor(options: SwarmApprovalInboxOptions = {}) {
    this.clock = () => {
      const value = options.clock?.();
      return value instanceof Date ? value.getTime() : (value ?? Date.now());
    };
    this.defaultTtlMs =
      Number.isFinite(options.defaultTtlMs) && (options.defaultTtlMs ?? 0) > 0
        ? options.defaultTtlMs!
        : DEFAULT_TTL_MS;
    this.key =
      typeof options.hmacKey === "string"
        ? new TextEncoder().encode(options.hmacKey)
        : options.hmacKey === undefined
          ? cryptoKey()
          : new Uint8Array(options.hmacKey);
    if (options.startExpiryTimer === true) {
      const delay =
        Number.isFinite(options.expirySweepMs) && (options.expirySweepMs ?? 0) > 0
          ? options.expirySweepMs!
          : DEFAULT_SWEEP_MS;
      const timer = setInterval(() => {
        this.sweepExpired();
      }, delay);
      timer.unref();
      this.timer = timer;
    }
  }

  public close(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
  }
  public dispose(): void {
    this.close();
  }

  public request(input: SwarmApprovalRequest): SwarmApprovalRecord {
    return this.add(input);
  }
  public requestApproval(input: SwarmApprovalRequest): SwarmApprovalRecord {
    return this.add(input);
  }

  public add(input: SwarmApprovalRequest): SwarmApprovalRecord {
    this.sweepExpired();
    const now = this.now();
    const swarmId = text(input.swarmId) ?? text(input.swarm);
    const workerId = text(input.workerId) ?? text(input.worker);
    if (swarmId === undefined)
      throw new SwarmApprovalError("INVALID_SWARM", "swarmId is required.", 400);
    if (workerId === undefined)
      throw new SwarmApprovalError("INVALID_WORKER", "workerId is required.", 400);
    const actor = normalizeActor(own(input, "actor"), workerId, input.actorKind ?? "worker");
    const remote = input.remote === true || REMOTE_KINDS.has(actor.kind);
    const permissionProfile = remote
      ? validateProfile(input.permissionProfile ?? input.profile, swarmId, input)
      : createLockedPermissionProfile(
          swarmId,
          profileValue(input.permissionProfile ?? input.profile) ?? {},
        );
    const tool =
      text(input.tool) ??
      text(input.toolName) ??
      (plain(input.request)
        ? (text(own(input.request, "tool")) ?? text(own(input.request, "toolName")))
        : undefined) ??
      "unknown";
    const fingerprint = fingerprintFor(input, tool);
    const groupKey = text(input.groupKey) ?? fingerprint;
    const id = text(input.id) ?? `approval-${randomUUID()}`;
    if (this.recordsById.has(id))
      throw new SwarmApprovalError("DUPLICATE_APPROVAL", `Approval ${id} already exists.`, 409);
    const requestedAtMs = millis(input.requestedAt, now);
    const ttl =
      Number.isFinite(input.ttlMs) && (input.ttlMs ?? 0) > 0 ? input.ttlMs! : this.defaultTtlMs;
    const expiresAtMs =
      input.expiresAt === undefined
        ? requestedAtMs + ttl
        : millis(input.expiresAt, requestedAtMs + ttl);
    if (expiresAtMs <= now)
      throw new SwarmApprovalError(
        "APPROVAL_EXPIRED",
        "An approval must have an expiry in the future.",
        400,
      );
    const matchedRule = this.activeRule(swarmId, fingerprint, groupKey, now);
    const status: SwarmApprovalStatus =
      matchedRule === undefined ? "pending" : decisionStatus(matchedRule.decision);
    const requested = freeze(
      clone(
        input.request ?? {
          tool,
          arguments: clone(own(input, "arguments") ?? own(input, "args") ?? own(input, "input")),
        },
      ),
    );
    const record = freeze({
      id,
      swarmId,
      workerId,
      role: text(input.role) ?? "worker",
      fingerprint,
      groupKey,
      tool,
      requested,
      requestedAt: iso(requestedAtMs),
      expiresAt: iso(expiresAtMs),
      status,
      permissionProfile,
      ...(matchedRule === undefined
        ? {}
        : {
            resolution: freeze({
              decision: matchedRule.decision,
              actor: freeze({ id: "swarm-rule", kind: "system" as const }),
              at: iso(now),
              ruleId: matchedRule.ruleId,
            }),
          }),
    });
    this.recordsById.set(id, record);
    this.addToIndexes(record);
    this.pushHeap({ at: expiresAtMs, id });
    this.appendAudit({ kind: "requested", approvalIds: [id], swarmId, actor });
    if (matchedRule !== undefined)
      this.appendAudit({
        kind: "decided",
        approvalIds: [id],
        swarmId,
        actor: record.resolution!.actor,
        decision: matchedRule.decision,
        ruleId: matchedRule.ruleId,
      });
    return record;
  }

  public get(id: string): SwarmApprovalRecord | undefined {
    this.sweepExpired();
    return this.recordsById.get(id);
  }
  public getApproval(id: string): SwarmApprovalRecord | undefined {
    return this.get(id);
  }

  public query(query: SwarmApprovalQuery = {}): readonly SwarmApprovalRecord[] {
    this.sweepExpired();
    const ids = this.indexedIds(query);
    const swarmId = text(query.swarmId) ?? text(query.swarm);
    const workerId = text(query.workerId) ?? text(query.worker);
    const wanted = statusesOf(query);
    const statuses = wanted === undefined ? undefined : new Set(wanted);
    const before =
      query.expiresBefore === undefined
        ? undefined
        : millis(query.expiresBefore, Number.POSITIVE_INFINITY);
    const after =
      query.expiresAfter === undefined
        ? undefined
        : millis(query.expiresAfter, Number.NEGATIVE_INFINITY);
    const exactExpiry =
      query.expiresAt === undefined ? undefined : millis(query.expiresAt, Number.NaN);
    const result: SwarmApprovalRecord[] = [];
    for (const id of ids) {
      const record = this.recordsById.get(id);
      if (
        record === undefined ||
        (statuses !== undefined && !statuses.has(record.status)) ||
        (swarmId !== undefined && record.swarmId !== swarmId) ||
        (workerId !== undefined && record.workerId !== workerId) ||
        (query.fingerprint !== undefined && record.fingerprint !== query.fingerprint) ||
        (query.groupKey !== undefined && record.groupKey !== query.groupKey) ||
        (exactExpiry !== undefined &&
          Number.isFinite(exactExpiry) &&
          Date.parse(record.expiresAt) !== exactExpiry) ||
        (before !== undefined && Date.parse(record.expiresAt) >= before) ||
        (after !== undefined && Date.parse(record.expiresAt) <= after)
      )
        continue;
      result.push(record);
    }
    result.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt) || a.id.localeCompare(b.id));
    return result;
  }

  public list(query: SwarmApprovalQuery = {}): readonly SwarmApprovalRecord[] {
    return this.query(query);
  }
  public listApprovals(query: SwarmApprovalQuery = {}): readonly SwarmApprovalRecord[] {
    return this.query(query);
  }

  public page(
    query: SwarmApprovalQuery = {},
    limit = query.limit ?? 200,
    cursor?: string,
  ): SwarmApprovalPage {
    const rows = this.query(query);
    const start = cursor === undefined ? 0 : Math.max(0, Number.parseInt(cursor, 10) || 0);
    const size = Math.max(1, Math.min(1000, Math.trunc(limit)));
    const approvals = rows.slice(start, start + size);
    const hasMore = start + approvals.length < rows.length;
    return {
      approvals,
      records: approvals,
      total: rows.length,
      hasMore,
      ...(hasMore ? { nextCursor: String(start + approvals.length) } : {}),
    };
  }

  public groups(query: SwarmApprovalQuery = {}): readonly SwarmApprovalGroup[] {
    const selected = this.query(query);
    const groups = new Map<string, SwarmApprovalRecord[]>();
    for (const record of selected) {
      const key = indexKey(record.swarmId, record.groupKey);
      const items = groups.get(key);
      if (items === undefined) groups.set(key, [record]);
      else items.push(record);
    }
    return [...groups.values()].map((records) => this.group(records));
  }

  public listGroups(query: SwarmApprovalQuery = {}): readonly SwarmApprovalGroup[] {
    return this.groups(query);
  }
  public getGroup(swarmId: string, groupKey: string): SwarmApprovalGroup | undefined {
    return this.groups({ swarmId, groupKey })[0];
  }

  public decide(
    id: string,
    decision: SwarmApprovalDecision,
    actor: SwarmApprovalActor,
    options?: SwarmApprovalDecisionOptions,
  ): SwarmApprovalDecisionResult;
  public decide(
    id: string,
    request: {
      readonly decision: SwarmApprovalDecision;
      readonly actor: SwarmApprovalActor;
      readonly reason?: string;
      readonly promoteRule?: boolean;
      readonly ruleTtlMs?: number;
      readonly ttlMs?: number;
      readonly ruleExpiresAt?: string | number | Date;
    },
  ): SwarmApprovalDecisionResult;
  public decide(
    id: string,
    decisionOrRequest:
      | SwarmApprovalDecision
      | {
          readonly decision: SwarmApprovalDecision;
          readonly actor: SwarmApprovalActor;
          readonly reason?: string;
          readonly promoteRule?: boolean;
          readonly ruleTtlMs?: number;
          readonly ttlMs?: number;
          readonly ruleExpiresAt?: string | number | Date;
        },
    actor?: SwarmApprovalActor,
    options: SwarmApprovalDecisionOptions = {},
  ): SwarmApprovalDecisionResult {
    this.sweepExpired();
    const request =
      typeof decisionOrRequest === "string"
        ? { decision: decisionOrRequest, actor: actor!, ...options }
        : decisionOrRequest;
    const record = this.requirePending(id);
    this.assertHuman(request.actor);
    const result = this.applyDecision([record], request.decision, request.actor, request);
    return {
      ...result.records[0]!,
      record: result.records[0]!,
      audit: result.audit,
      ...(result.rule === undefined ? {} : { rule: result.rule }),
    };
  }

  public decideGroup(
    groupKey: string,
    decision: SwarmApprovalDecision,
    actor: SwarmApprovalActor,
    options?: SwarmApprovalDecisionOptions & { readonly swarmId?: string },
  ): SwarmApprovalBatchResult {
    return this.batchDecide(groupKey, decision, actor, options);
  }
  public decideApprovals(
    groupOrIds: string | readonly string[],
    decision: SwarmApprovalDecision,
    actor: SwarmApprovalActor,
    options?: SwarmApprovalDecisionOptions & { readonly swarmId?: string },
  ): SwarmApprovalBatchResult {
    return this.batchDecide(groupOrIds, decision, actor, options);
  }
  public approve(
    id: string,
    actor: SwarmApprovalActor,
    options?: SwarmApprovalDecisionOptions,
  ): SwarmApprovalDecisionResult {
    return this.decide(id, "approve", actor, options);
  }
  public deny(
    id: string,
    actor: SwarmApprovalActor,
    options?: SwarmApprovalDecisionOptions,
  ): SwarmApprovalDecisionResult {
    return this.decide(id, "deny", actor, options);
  }
  public batchDecide(
    groupOrIds: string | readonly string[],
    decision: SwarmApprovalDecision,
    actor: SwarmApprovalActor,
    options?: SwarmApprovalDecisionOptions & { readonly swarmId?: string },
  ): SwarmApprovalBatchResult;
  public batchDecide(request: {
    readonly groupKey?: string;
    readonly approvalIds?: readonly string[];
    readonly ids?: readonly string[];
    readonly swarmId?: string;
    readonly decision: SwarmApprovalDecision;
    readonly actor: SwarmApprovalActor;
    readonly reason?: string;
    readonly promoteRule?: boolean;
    readonly ruleTtlMs?: number;
    readonly ttlMs?: number;
    readonly ruleExpiresAt?: string | number | Date;
  }): SwarmApprovalBatchResult;
  public batchDecide(
    groupOrRequest:
      | string
      | readonly string[]
      | {
          readonly groupKey?: string;
          readonly approvalIds?: readonly string[];
          readonly ids?: readonly string[];
          readonly swarmId?: string;
          readonly decision: SwarmApprovalDecision;
          readonly actor: SwarmApprovalActor;
          readonly reason?: string;
          readonly promoteRule?: boolean;
          readonly ruleTtlMs?: number;
          readonly ttlMs?: number;
          readonly ruleExpiresAt?: string | number | Date;
        },
    decision?: SwarmApprovalDecision,
    actor?: SwarmApprovalActor,
    options: SwarmApprovalDecisionOptions & { readonly swarmId?: string } = {},
  ): SwarmApprovalBatchResult {
    this.sweepExpired();
    type BatchRequest = {
      readonly groupKey?: string;
      readonly approvalIds?: readonly string[];
      readonly ids?: readonly string[];
      readonly swarmId?: string;
      readonly decision: SwarmApprovalDecision;
      readonly actor: SwarmApprovalActor;
      readonly reason?: string;
      readonly promoteRule?: boolean;
      readonly ruleTtlMs?: number;
      readonly ttlMs?: number;
      readonly ruleExpiresAt?: string | number | Date;
    };
    const request: BatchRequest =
      typeof groupOrRequest === "object" && !Array.isArray(groupOrRequest)
        ? (groupOrRequest as BatchRequest)
        : { decision: decision!, actor: actor!, ...options };
    this.assertHuman(request.actor);
    const ids =
      typeof groupOrRequest === "string"
        ? this.recordsById.has(groupOrRequest)
          ? [groupOrRequest]
          : [...(this.groupIndex.get(indexKey(request.swarmId ?? "", groupOrRequest)) ?? [])]
        : Array.isArray(groupOrRequest)
          ? [...groupOrRequest]
          : (request.approvalIds ??
            request.ids ??
            (request.groupKey === undefined
              ? []
              : [
                  ...(this.groupIndex.get(indexKey(request.swarmId ?? "", request.groupKey)) ?? []),
                ]));
    const rows = ids
      .map((id) => this.recordsById.get(id))
      .filter(
        (row): row is SwarmApprovalRecord =>
          row !== undefined &&
          row.status === "pending" &&
          (request.swarmId === undefined || row.swarmId === request.swarmId),
      );
    if (rows.length === 0)
      throw new SwarmApprovalError(
        "APPROVAL_NOT_FOUND",
        "No pending approvals matched the decision.",
        404,
      );
    return this.applyDecision(rows, request.decision, request.actor, request);
  }

  public sweepExpired(at = this.now()): readonly SwarmApprovalRecord[] {
    const denied: SwarmApprovalRecord[] = [];
    while (this.heap.length > 0 && this.heap[0]!.at <= at) {
      const item = this.popHeap()!;
      const record = this.recordsById.get(item.id);
      if (record === undefined || record.status !== "pending" || Date.parse(record.expiresAt) > at)
        continue;
      const actor = freeze({ id: "expiry", kind: "system" as const });
      const next = this.replaceRecord(record, "denied", {
        decision: "deny",
        actor,
        at: iso(at),
        reason: "expired",
      });
      denied.push(next);
      this.appendAudit({
        kind: "expired",
        approvalIds: [record.id],
        swarmId: record.swarmId,
        actor,
        decision: "deny",
        reason: "expired",
      });
    }
    return denied;
  }

  public audit(
    query: { readonly swarmId?: string; readonly approvalId?: string } = {},
  ): readonly SwarmApprovalAuditEntry[] {
    return this.auditLog.filter(
      (entry) =>
        (query.swarmId === undefined || entry.swarmId === query.swarmId) &&
        (query.approvalId === undefined || entry.approvalIds.includes(query.approvalId)),
    );
  }
  public getAudit(
    query: { readonly swarmId?: string; readonly approvalId?: string } = {},
  ): readonly SwarmApprovalAuditEntry[] {
    return this.audit(query);
  }
  public rules(swarmId?: string): readonly SwarmApprovalRule[] {
    return [
      ...(swarmId === undefined
        ? [...this.rulesBySwarm.values()].flat()
        : (this.rulesBySwarm.get(swarmId) ?? [])),
    ];
  }
  public getRules(swarmId?: string): readonly SwarmApprovalRule[] {
    return this.rules(swarmId);
  }
  public verifyRuleChain(swarmId: string): boolean {
    let previous = GENESIS;
    for (const rule of this.rulesBySwarm.get(swarmId) ?? []) {
      const { mac: storedMac, prevHash: _prevHash, hash: _hash, ...unsigned } = rule;
      if (
        rule.previousMac !== previous ||
        rule.prevHash !== previous ||
        !safeEqual(storedMac, this.ruleMac(unsigned, rule.previousMac))
      )
        return false;
      previous = rule.mac;
    }
    return true;
  }

  private now(): number {
    return this.clock();
  }
  private assertHuman(actor: SwarmApprovalActor): void {
    if (!actorCanDecide(actor))
      throw new SwarmApprovalError(
        "HUMAN_ONLY_DECISION",
        "Only an authenticated human principal at the hub may decide an approval.",
        403,
        { refusal: "human_only" },
      );
  }
  private requirePending(id: string): SwarmApprovalRecord {
    const record = this.recordsById.get(id);
    if (record === undefined)
      throw new SwarmApprovalError(
        "APPROVAL_NOT_FOUND",
        `No approval has the id ${JSON.stringify(id)}.`,
        404,
      );
    if (record.status !== "pending")
      throw new SwarmApprovalError(
        "APPROVAL_ALREADY_DECIDED",
        "This approval has already been decided.",
        409,
      );
    return record;
  }
  private indexedIds(query: SwarmApprovalQuery): Set<string> {
    const keys: Set<string>[] = [];
    const swarmId = text(query.swarmId) ?? text(query.swarm);
    const workerId = text(query.workerId) ?? text(query.worker);
    if (swarmId !== undefined) keys.push(this.swarmIndex.get(swarmId) ?? new Set());
    if (workerId !== undefined) keys.push(this.workerIndex.get(workerId) ?? new Set());
    if (query.fingerprint !== undefined && swarmId !== undefined)
      keys.push(this.fingerprintIndex.get(indexKey(swarmId, query.fingerprint)) ?? new Set());
    if (query.groupKey !== undefined && swarmId !== undefined)
      keys.push(this.groupIndex.get(indexKey(swarmId, query.groupKey)) ?? new Set());
    if (query.expiresAt !== undefined) {
      const exactExpiry = millis(query.expiresAt, Number.NaN);
      if (Number.isFinite(exactExpiry))
        keys.push(this.expiryIndex.get(iso(exactExpiry)) ?? new Set());
    }
    const statuses = statusesOf(query);
    if (statuses !== undefined) {
      const ids = new Set<string>();
      for (const status of statuses)
        for (const id of this.statusIndex.get(status) ?? []) ids.add(id);
      keys.push(ids);
    }
    if (keys.length === 0) return new Set(this.recordsById.keys());
    const [first, ...rest] = keys;
    return new Set([...first!].filter((id) => rest.every((set) => set.has(id))));
  }
  private addToIndexes(record: SwarmApprovalRecord): void {
    addIndex(this.swarmIndex, record.swarmId, record.id);
    addIndex(this.workerIndex, record.workerId, record.id);
    addIndex(this.statusIndex, record.status, record.id);
    addIndex(this.fingerprintIndex, indexKey(record.swarmId, record.fingerprint), record.id);
    addIndex(this.groupIndex, indexKey(record.swarmId, record.groupKey), record.id);
    addIndex(this.expiryIndex, record.expiresAt, record.id);
  }
  private replaceRecord(
    record: SwarmApprovalRecord,
    status: SwarmApprovalStatus,
    resolution: SwarmApprovalResolution,
  ): SwarmApprovalRecord {
    const next = freeze({ ...record, status, resolution: freeze(resolution) });
    this.recordsById.set(record.id, next);
    removeIndex(this.statusIndex, record.status, record.id);
    addIndex(this.statusIndex, status, record.id);
    return next;
  }
  private group(records: readonly SwarmApprovalRecord[]): SwarmApprovalGroup {
    const first = records[0]!;
    const pending = records.filter((record) => record.status === "pending").length;
    const statuses = new Set(records.map((record) => record.status));
    return {
      swarmId: first.swarmId,
      fingerprint: first.fingerprint,
      groupKey: first.groupKey,
      tool: first.tool,
      status: statuses.size === 1 ? first.status : "mixed",
      count: records.length,
      pending,
      approvalIds: records.map((record) => record.id),
      workerIds: [...new Set(records.map((record) => record.workerId))],
      roles: [...new Set(records.map((record) => record.role))],
      records,
    };
  }
  private applyDecision(
    rows: readonly SwarmApprovalRecord[],
    decision: SwarmApprovalDecision,
    actor: SwarmApprovalActor,
    options: SwarmApprovalDecisionOptions,
  ): SwarmApprovalBatchResult {
    const at = this.now();
    const reason = options.reason;
    const status = decisionStatus(decision);
    const resolutionBase = {
      decision,
      actor: freeze(actor),
      at: iso(at),
      ...(reason === undefined ? {} : { reason }),
    };
    const rule =
      options.promoteRule === true ||
      options.ruleTtlMs !== undefined ||
      options.ttlMs !== undefined ||
      options.ruleExpiresAt !== undefined
        ? this.createRule(rows[0]!, decision, options, at)
        : undefined;
    const records = rows.map((record) =>
      this.replaceRecord(record, status, {
        ...resolutionBase,
        ...(rule === undefined ? {} : { ruleId: rule.ruleId }),
      }),
    );
    const entry = this.appendAudit({
      kind: "decided",
      approvalIds: records.map((record) => record.id),
      swarmId: rows[0]!.swarmId,
      actor,
      decision,
      ...(reason === undefined ? {} : { reason }),
      ...(rule === undefined ? {} : { ruleId: rule.ruleId }),
    });
    const audit = [entry];
    if (records.length > 1)
      audit.push(
        this.appendAudit({
          kind: "batch_decided",
          approvalIds: records.map((record) => record.id),
          swarmId: rows[0]!.swarmId,
          actor,
          decision,
          ...(reason === undefined ? {} : { reason }),
          ...(rule === undefined ? {} : { ruleId: rule.ruleId }),
        }),
      );
    if (rule !== undefined)
      audit.push(
        this.appendAudit({
          kind: "rule_promoted",
          approvalIds: records.map((record) => record.id),
          swarmId: rows[0]!.swarmId,
          actor,
          decision,
          ruleId: rule.ruleId,
        }),
      );
    return {
      records,
      approvals: records,
      approvalIds: records.map((record) => record.id),
      audit,
      ...(rule === undefined ? {} : { rule }),
    };
  }
  private createRule(
    record: SwarmApprovalRecord,
    decision: SwarmApprovalDecision,
    options: SwarmApprovalDecisionOptions,
    at: number,
  ): SwarmApprovalRule {
    const ttl = options.ruleTtlMs ?? options.ttlMs ?? this.defaultTtlMs;
    const expiresAt =
      options.ruleExpiresAt === undefined ? at + ttl : millis(options.ruleExpiresAt, at + ttl);
    const chain = this.rulesBySwarm.get(record.swarmId) ?? [];
    const previousMac = chain.at(-1)?.mac ?? GENESIS;
    const unsigned = {
      protocol: PROTOCOL,
      ruleId: `rule-${randomUUID()}`,
      swarmId: record.swarmId,
      fingerprint: record.fingerprint,
      groupKey: record.groupKey,
      decision,
      createdAt: iso(at),
      expiresAt: iso(expiresAt),
      previousMac,
    };
    const mac = this.ruleMac(unsigned, previousMac);
    const rule = freeze({
      ...unsigned,
      mac,
      prevHash: previousMac,
      hash: mac,
    });
    const next = [...chain, rule];
    this.rulesBySwarm.set(record.swarmId, next);
    return rule;
  }
  private activeRule(
    swarmId: string,
    fingerprint: string,
    groupKey: string,
    at: number,
  ): SwarmApprovalRule | undefined {
    return (this.rulesBySwarm.get(swarmId) ?? []).find(
      (rule) =>
        rule.expiresAt > iso(at) &&
        (rule.fingerprint === fingerprint || rule.groupKey === groupKey),
    );
  }
  private appendAudit(entry: Omit<SwarmApprovalAuditEntry, "id" | "at">): SwarmApprovalAuditEntry {
    const value = freeze({ ...entry, id: `audit-${randomUUID()}`, at: iso(this.now()) });
    this.auditLog.push(value);
    return value;
  }
  private ruleMac(
    rule: Omit<SwarmApprovalRule, "mac" | "hash" | "prevHash">,
    previousMac: string,
  ): string {
    return createHmac("sha256", this.key)
      .update(stable({ ...rule, previousMac }))
      .digest("hex");
  }
  private pushHeap(item: HeapItem): void {
    this.heap.push(item);
    let index = this.heap.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.heap[parent]!.at <= this.heap[index]!.at) break;
      [this.heap[parent], this.heap[index]] = [this.heap[index]!, this.heap[parent]!];
      index = parent;
    }
  }
  private popHeap(): HeapItem | undefined {
    const first = this.heap[0];
    const last = this.heap.pop();
    if (this.heap.length > 0 && last !== undefined) {
      this.heap[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < this.heap.length && this.heap[left]!.at < this.heap[smallest]!.at)
          smallest = left;
        if (right < this.heap.length && this.heap[right]!.at < this.heap[smallest]!.at)
          smallest = right;
        if (smallest === index) break;
        [this.heap[index], this.heap[smallest]] = [this.heap[smallest]!, this.heap[index]!];
        index = smallest;
      }
    }
    return first;
  }
}

function cryptoKey(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}
function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type ApprovalInbox = SwarmApprovalInbox;
export type SwarmInbox = SwarmApprovalInbox;
export type ApprovalInboxRequest = SwarmApprovalRequest;
export type ApprovalInboxRecord = SwarmApprovalRecord;
export type ApprovalActor = SwarmApprovalActor;
export type LockedPermissionProfile = LockedSwarmPermissionProfile;
