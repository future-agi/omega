import {
  authorizeOmegaOperation,
  type OmegaAccessPolicy,
  type OmegaOperationAuthorization,
} from "./operation-authorization.js";
import { ownField, regExpReplace } from "./own-fields.js";

/** The protocol id of a compiled channel policy. */
export const SWARM_CHANNEL_POLICY_PROTOCOL = "omega-swarm-channel-policy/v0" as const;
export const OMEGA_SWARM_CHANNEL_POLICY_PROTOCOL = SWARM_CHANNEL_POLICY_PROTOCOL;
export const SWARM_CHANNEL_PUBLIC_BOARD = "board" as const;
export const SWARM_CHANNEL_DM = "dm" as const;
export const SWARM_CHANNEL_MAX_PAYLOAD_BYTES = 64 * 1024;
export const SWARM_CHANNEL_DEFAULT_RATE_LIMIT = 60;
export const SWARM_CHANNEL_DEFAULT_RATE_WINDOW_MS = 60_000;
export const SWARM_CHANNEL_DEFAULT_MAX_FANOUT = 32;

/** What part a member plays in its swarm, which decides whom it may message. */
export type SwarmChannelMemberKind = "worker" | "coordinator" | "verifier" | "member";

/** A member as a swarm plan names it. Its id is read from `id`, `memberId` or `endpoint`. */
export interface SwarmChannelMember {
  readonly [key: string]: unknown;
  readonly id?: string;
  readonly memberId?: string;
  readonly endpoint?: { readonly id?: string; readonly kind?: string };
  readonly role?: string;
  readonly kind?: string;
}

/** A direct line between two workers that a plan allows. */
export interface SwarmChannelEdge {
  readonly [key: string]: unknown;
  readonly fromId?: string;
  readonly toId?: string;
  readonly from?: string;
  readonly to?: string;
  readonly source?: string;
  readonly target?: string;
  readonly bidirectional?: boolean;
}

/** A member of a plan, or only its id. */
export type SwarmChannelMemberInput = SwarmChannelMember | string;

/** The swarm plan that {@link compileSwarmChannelPolicy} reads: its members, who coordinates and verifies, the lines between workers, and the limits. */
export interface SwarmChannelPlan {
  readonly [key: string]: unknown;
  readonly members?: readonly SwarmChannelMemberInput[];
  readonly workers?: readonly SwarmChannelMemberInput[];
  readonly participants?: readonly SwarmChannelMemberInput[];
  readonly coordinatorId?: string;
  readonly coordinatorIds?: readonly string[];
  readonly coordinator?: string | { readonly id?: string };
  readonly verifierIds?: readonly string[];
  readonly verifier?: string | { readonly id?: string };
  readonly allowedWorkerEdges?: readonly SwarmChannelEdge[];
  readonly workerEdges?: readonly SwarmChannelEdge[];
  readonly workerToWorkerEdges?: readonly SwarmChannelEdge[];
  readonly allowedDmEdges?: readonly SwarmChannelEdge[];
  readonly workerDmEdges?: readonly SwarmChannelEdge[];
  readonly workerToWorkerDms?: readonly SwarmChannelEdge[];
  readonly channels?: readonly (
    | string
    | { readonly id?: string; readonly name?: string; readonly kind?: string }
  )[];
  readonly tenantId?: string;
  readonly orgId?: string;
  readonly swarmId?: string;
  readonly role?: string;
  readonly wid?: string;
  readonly policy?: {
    readonly maxMessagesPerWindow?: number;
    readonly rateLimit?: { readonly maxMessages?: number; readonly windowMs?: number };
    readonly maxPayloadBytes?: number;
    readonly maxFanout?: number;
  };
  readonly limits?: {
    readonly maxMessagesPerWindow?: number;
    readonly windowMs?: number;
    readonly maxPayloadBytes?: number;
    readonly maxFanout?: number;
  };
}

/** Limits for a compiled policy: messages per sender and window, payload size and recipients per message. */
export interface SwarmChannelPolicyOptions {
  readonly [key: string]: unknown;
  readonly maxMessagesPerWindow?: number;
  readonly windowMs?: number;
  readonly maxPayloadBytes?: number;
  readonly maxFanout?: number;
}

/** A member of a compiled policy. */
export interface SwarmChannelPolicyMember {
  readonly id: string;
  readonly role: string;
  readonly kind: SwarmChannelMemberKind;
}

/** One direction in which direct messages are allowed. */
export interface SwarmChannelPolicyEdge {
  readonly fromId: string;
  readonly toId: string;
  readonly channel: typeof SWARM_CHANNEL_DM;
}

/** The tenant and swarm that a policy, and every message under it, belong to. */
export interface SwarmChannelAuthorizationScope {
  readonly tenantId?: string;
  readonly swarmId?: string;
  readonly role?: string;
  readonly wid?: string;
}

/** The compiled rules of a swarm plan. Whatever they do not allow is denied. */
export interface SwarmChannelPolicy {
  readonly protocol: typeof SWARM_CHANNEL_POLICY_PROTOCOL;
  readonly members: readonly SwarmChannelPolicyMember[];
  readonly memberIds: readonly string[];
  readonly coordinatorIds: readonly string[];
  readonly verifierIds: readonly string[];
  readonly workerIds: readonly string[];
  readonly channels: readonly string[];
  readonly edges: readonly SwarmChannelPolicyEdge[];
  readonly matrix: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
  readonly limits: {
    readonly maxMessagesPerWindow: number;
    readonly windowMs: number;
    readonly maxPayloadBytes: number;
    readonly maxFanout: number;
  };
  readonly scope: SwarmChannelAuthorizationScope;
  readonly operationPolicy: OmegaAccessPolicy;
}

/** What a message is for. */
export type SwarmChannelMessageKind =
  | "request"
  | "response"
  | "handoff"
  | "delegation"
  | "status"
  | "approval"
  | "control"
  | "credential"
  | "context"
  | "negotiation"
  | "event"
  | (string & {});

/** A message to check. The sender, the recipients and the content may each come under several names. */
export interface SwarmChannelMessage {
  readonly [key: string]: unknown;
  readonly from?: string | { readonly id?: string };
  readonly senderId?: string;
  readonly sender?: string | { readonly id?: string };
  readonly to?: string | { readonly id?: string } | readonly (string | { readonly id?: string })[];
  readonly recipientId?: string;
  readonly recipient?: string | { readonly id?: string };
  readonly channelId?: string;
  readonly recipients?: readonly (string | { readonly id?: string })[];
  readonly channel?: string;
  readonly kind?: SwarmChannelMessageKind;
  readonly messageKind?: string;
  readonly intent?: string;
  readonly content?: unknown;
  readonly payload?: unknown;
  readonly body?: unknown;
  readonly tenantId?: string;
  readonly swarmId?: string;
  readonly role?: string;
  readonly wid?: string;
  readonly at?: number | string;
  readonly atMs?: number;
  readonly timestamp?: string;
}

/** Why a message was refused. */
export type SwarmChannelDenialCode =
  | "unknown_sender"
  | "unknown_recipient"
  | "channel_not_declared"
  | "edge_not_allowed"
  | "broadcast_not_allowed"
  | "forbidden_message_kind"
  | "worker_approval_forbidden"
  | "resource_scope_mismatch"
  | "payload_too_large"
  | "fanout_exceeded"
  | "rate_limit_exceeded"
  | "authorization_denied";

/** A refused message: the reason, who sent it and to whom. Its content is not kept. */
export interface SwarmChannelDenial {
  readonly code: SwarmChannelDenialCode;
  readonly senderId: string;
  readonly channel: string;
  readonly recipientIds: readonly string[];
  readonly messageKind?: string;
  readonly detail?: string;
}

/** What was measured for one message, beside the limits it was held against. */
export interface SwarmChannelMetrics {
  readonly senderId: string;
  readonly senderMessagesInWindow: number;
  readonly rateLimit: number;
  readonly rateWindowMs: number;
  readonly payloadBytes: number;
  readonly maxPayloadBytes: number;
  readonly fanout: number;
  readonly maxFanout: number;
  readonly denied: boolean;
  readonly denialCode?: SwarmChannelDenialCode;
}

/** An allowed message as its recipient gets it: marked untrusted, with where it came from and its secrets redacted. */
export interface SwarmChannelEnvelope {
  readonly trust: "untrusted";
  readonly provenance: {
    readonly senderId: string;
    readonly senderRole: string;
    readonly channel: string;
    readonly policyProtocol: typeof SWARM_CHANNEL_POLICY_PROTOCOL;
  };
  readonly content?: unknown;
  readonly payload?: unknown;
}

/** Whether a message may be sent, with the reason when it may not and the envelope to deliver when it may. */
export interface SwarmChannelDecision {
  readonly allowed: boolean;
  readonly reason?: SwarmChannelDenialCode;
  readonly denial?: SwarmChannelDenial;
  readonly denialReason?: SwarmChannelDenial;
  readonly metrics: SwarmChannelMetrics;
  readonly authorization?: OmegaOperationAuthorization;
  readonly envelope?: SwarmChannelEnvelope;
}

interface RateWindow {
  readonly timestamps: number[];
}

/** How many messages a policy has allowed and denied so far in this process. */
export interface SwarmChannelPolicyMetrics {
  readonly allowed: number;
  readonly denied: number;
  readonly denialsByReason: Readonly<Record<SwarmChannelDenialCode, number>>;
  readonly denialsBySender: Readonly<Record<string, number>>;
}

const rateWindows = new WeakMap<object, Map<string, RateWindow>>();
const aggregateMetrics = new WeakMap<
  object,
  {
    allowed: number;
    denied: number;
    denialsByReason: Map<SwarmChannelDenialCode, number>;
    denialsBySender: Map<string, number>;
  }
>();
const FORBIDDEN_KINDS = new Set([
  "approval",
  "control",
  "credential",
  "credentials",
  "approval_request",
  "control_directive",
  "secret",
  "secrets",
]);
const BOARD_NAMES = new Set(["board", "public", "public-board", "public_board"]);
const RESERVED_IDS = new Set(["__proto__", "prototype", "constructor"]);

function cleanId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return id.length > 0 && !RESERVED_IDS.has(id) ? id : undefined;
}

function identityId(value: unknown): string | undefined {
  return cleanId(
    typeof value === "object" && value !== null ? (value as { readonly id?: unknown }).id : value,
  );
}

function memberIdOf(member: SwarmChannelMemberInput): string | undefined {
  if (typeof member === "string") return cleanId(member);
  return (
    cleanId(member.id) ?? cleanId(member.memberId) ?? cleanId(ownField(member, "endpoint")?.id)
  );
}

function normalizedRole(member: SwarmChannelMemberInput): string {
  if (typeof member === "string") return "worker";
  return cleanId(member.role) ?? cleanId(member.kind) ?? "worker";
}

function roleKind(
  role: string,
  member: SwarmChannelMemberInput,
  coordinatorIds: ReadonlySet<string>,
  verifierIds: ReadonlySet<string>,
): SwarmChannelMemberKind {
  if (typeof member === "string") return "worker";
  const lower = role.toLowerCase();
  const id = memberIdOf(member);
  if (
    (id !== undefined && coordinatorIds.has(id)) ||
    /coordinator|orchestrator|integrator|lead|manager/.test(lower)
  )
    return "coordinator";
  if ((id !== undefined && verifierIds.has(id)) || /verifier|reviewer|critic|judge/.test(lower))
    return "verifier";
  if (
    /worker|agent|executor|remote/.test(lower) ||
    ownField(member, "endpoint")?.kind === "remote_agent"
  )
    return "worker";
  return "worker";
}

function edgeIds(edge: SwarmChannelEdge): { readonly fromId?: string; readonly toId?: string } {
  const fromId = cleanId(edge.fromId) ?? cleanId(edge.from) ?? cleanId(edge.source);
  const toId = cleanId(edge.toId) ?? cleanId(edge.to) ?? cleanId(edge.target);
  return { ...(fromId === undefined ? {} : { fromId }), ...(toId === undefined ? {} : { toId }) };
}

function frozen<T>(value: T): T {
  return Object.freeze(value);
}

function recordMetric(
  policy: SwarmChannelPolicy,
  senderId: string,
  code?: SwarmChannelDenialCode,
): void {
  const current = aggregateMetrics.get(policy) ?? {
    allowed: 0,
    denied: 0,
    denialsByReason: new Map<SwarmChannelDenialCode, number>(),
    denialsBySender: new Map<string, number>(),
  };
  if (code === undefined) current.allowed += 1;
  else {
    current.denied += 1;
    current.denialsByReason.set(code, (current.denialsByReason.get(code) ?? 0) + 1);
    current.denialsBySender.set(senderId, (current.denialsBySender.get(senderId) ?? 0) + 1);
  }
  aggregateMetrics.set(policy, current);
}

/** The counts of messages that `policy` has allowed and denied in this process. */
export function getSwarmChannelPolicyMetrics(
  policy: SwarmChannelPolicy,
): SwarmChannelPolicyMetrics {
  const current = aggregateMetrics.get(policy);
  return frozen({
    allowed: current?.allowed ?? 0,
    denied: current?.denied ?? 0,
    denialsByReason: frozen(
      Object.fromEntries(
        [...(current?.denialsByReason ?? new Map())].sort(([a], [b]) => a.localeCompare(b)),
      ),
    ),
    denialsBySender: frozen(
      Object.fromEntries(
        [...(current?.denialsBySender ?? new Map())].sort(([a], [b]) => a.localeCompare(b)),
      ),
    ),
  });
}

export const swarmChannelPolicyMetrics = getSwarmChannelPolicyMetrics;

function positiveInteger(value: unknown, fallback: number, min = 1): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min
    ? value
    : fallback;
}

function scopeOf(plan: SwarmChannelPlan): SwarmChannelAuthorizationScope {
  const tenantId = cleanId(ownField(plan, "tenantId")) ?? cleanId(ownField(plan, "orgId"));
  const swarmId = cleanId(ownField(plan, "swarmId"));
  const role = cleanId(ownField(plan, "role"));
  const wid = cleanId(ownField(plan, "wid"));
  return frozen({
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(swarmId === undefined ? {} : { swarmId }),
    ...(role === undefined ? {} : { role }),
    ...(wid === undefined ? {} : { wid }),
  });
}

function scopeResource(
  scope: SwarmChannelAuthorizationScope,
  memberRole: string,
  senderId: string,
): string {
  return [
    ownField(scope, "tenantId") ?? "*",
    ownField(scope, "swarmId") ?? "*",
    memberRole,
    ownField(scope, "wid") ?? senderId,
  ].join("/");
}

function buildOperationPolicy(
  members: readonly SwarmChannelPolicyMember[],
  coordinatorIds: ReadonlySet<string>,
  edges: readonly SwarmChannelPolicyEdge[],
  scope: SwarmChannelAuthorizationScope,
): OmegaAccessPolicy {
  const orderedMembers = [...members].sort((a, b) => a.id.localeCompare(b.id));
  const resources = new Map<string, Map<string, Set<string>>>();
  const add = (sender: SwarmChannelPolicyMember, recipient: string): void => {
    const actions = resources.get(sender.role) ?? new Map<string, Set<string>>();
    const ids = actions.get(`post:${recipient}`) ?? new Set<string>();
    ids.add(scopeResource(scope, sender.role, sender.id));
    actions.set(`post:${recipient}`, ids);
    resources.set(sender.role, actions);
  };
  for (const member of orderedMembers) {
    add(member, SWARM_CHANNEL_PUBLIC_BOARD);
    if (coordinatorIds.has(member.id)) {
      for (const recipient of orderedMembers) add(member, recipient.id);
    }
  }
  for (const edge of edges) {
    const sender = members.find((member) => member.id === edge.fromId);
    if (sender !== undefined) add(sender, edge.toId);
  }
  return frozen({
    roles: frozen(
      orderedMembers.map((member) =>
        frozen({
          role: member.role,
          grants: frozen(
            [...(resources.get(member.role)?.entries() ?? [])]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([action, resourceIds]) =>
                frozen({
                  resource: "swarm-channel",
                  actions: frozen([action]),
                  resourceIds: frozen([...resourceIds].sort()),
                }),
              ),
          ),
        }),
      ),
    ),
    defaultDecision: "deny" as const,
  });
}

/** Compiles a swarm plan into default-deny rules for who may message whom, on which channel and how often. */
export function compileSwarmChannelPolicy(
  plan: SwarmChannelPlan,
  options: SwarmChannelPolicyOptions = {},
): SwarmChannelPolicy {
  const nested =
    plan.orchestrationPlan && typeof plan.orchestrationPlan === "object"
      ? (plan.orchestrationPlan as { readonly participants?: readonly SwarmChannelMemberInput[] })
      : undefined;
  const inputMembers = Array.isArray(plan.members)
    ? plan.members
    : Array.isArray(plan.participants)
      ? plan.participants
      : Array.isArray(plan.workers)
        ? plan.workers
        : Array.isArray(nested?.participants)
          ? nested.participants
          : [];
  const explicitCoordinators = new Set<string>(
    [
      ...(Array.isArray(plan.coordinatorIds) ? plan.coordinatorIds : []),
      ...(plan.coordinatorId === undefined ? [] : [plan.coordinatorId]),
      ...(typeof plan.coordinator === "string"
        ? [plan.coordinator]
        : plan.coordinator?.id === undefined
          ? []
          : [plan.coordinator.id]),
    ]
      .map(cleanId)
      .filter((id): id is string => id !== undefined),
  );
  const explicitVerifiers = new Set<string>(
    [
      ...(Array.isArray(plan.verifierIds) ? plan.verifierIds : []),
      ...(typeof plan.verifier === "string"
        ? [plan.verifier]
        : plan.verifier?.id === undefined
          ? []
          : [plan.verifier.id]),
    ]
      .map(cleanId)
      .filter((id): id is string => id !== undefined),
  );
  const members: SwarmChannelPolicyMember[] = [];
  const seen = new Set<string>();
  for (const member of inputMembers) {
    const id = memberIdOf(member);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const role = normalizedRole(member);
    members.push({
      id,
      role,
      kind: roleKind(role, member, explicitCoordinators, explicitVerifiers),
    });
  }
  const coordinators = members
    .filter((member) => member.kind === "coordinator")
    .map((member) => member.id)
    .sort();
  const verifiers = members
    .filter((member) => member.kind === "verifier")
    .map((member) => member.id)
    .sort();
  const workers = members
    .filter((member) => member.kind === "worker")
    .map((member) => member.id)
    .sort();
  const memberIds = members.map((member) => member.id).sort();
  const memberSet = new Set(memberIds);
  const edgeInput = [
    plan.allowedWorkerEdges,
    plan.workerEdges,
    plan.workerToWorkerEdges,
    plan.allowedDmEdges,
    plan.workerDmEdges,
    plan.workerToWorkerDms,
  ].flatMap((edges) => (Array.isArray(edges) ? edges : []));
  const edgeKeys = new Set<string>();
  const edges: SwarmChannelPolicyEdge[] = [];
  for (const raw of edgeInput) {
    const { fromId, toId } = edgeIds(raw);
    if (
      fromId === undefined ||
      toId === undefined ||
      !memberSet.has(fromId) ||
      !memberSet.has(toId)
    )
      continue;
    const fromWorker = workers.includes(fromId);
    const toWorker = workers.includes(toId);
    if (!fromWorker || !toWorker || fromId === toId) continue;
    const add = (from: string, to: string): void => {
      const key = `${from}\u0000${to}`;
      if (edgeKeys.has(key)) return;
      edgeKeys.add(key);
      edges.push({ fromId: from, toId: to, channel: SWARM_CHANNEL_DM });
    };
    add(fromId, toId);
    if (raw.bidirectional === true) add(toId, fromId);
  }
  const baseEdges = new Set<string>();
  for (const from of memberIds) {
    for (const to of memberIds) {
      if (from === to) continue;
      const fromWorker = workers.includes(from);
      const toWorker = workers.includes(to);
      if (
        (coordinators.includes(from) && memberSet.has(to)) ||
        (fromWorker && (coordinators.includes(to) || verifiers.includes(to))) ||
        (coordinators.includes(to) && fromWorker) ||
        (verifiers.includes(from) && toWorker)
      ) {
        baseEdges.add(`${from}\u0000${to}`);
      }
    }
  }
  for (const key of baseEdges) {
    const [fromId, toId] = key.split("\u0000");
    edges.push({ fromId: fromId!, toId: toId!, channel: SWARM_CHANNEL_DM });
  }
  const uniqueEdges = [
    ...new Map(edges.map((edge) => [`${edge.fromId}\u0000${edge.toId}`, edge])).values(),
  ].sort((a, b) => `${a.fromId}\u0000${a.toId}`.localeCompare(`${b.fromId}\u0000${b.toId}`));
  const declaredChannels = (Array.isArray(plan.channels) ? plan.channels : [])
    .map((channel) =>
      typeof channel === "string" ? channel : (channel.name ?? channel.id ?? channel.kind),
    )
    .map(cleanId)
    .filter((channel): channel is string => channel !== undefined);
  const channels = [
    ...new Set([SWARM_CHANNEL_PUBLIC_BOARD, SWARM_CHANNEL_DM, ...declaredChannels]),
  ].sort();
  const matrixMutable: Record<string, Record<string, readonly string[]>> = {};
  for (const from of memberIds) {
    matrixMutable[from] = {};
    for (const to of memberIds) {
      const allowed = [
        SWARM_CHANNEL_PUBLIC_BOARD,
        ...(uniqueEdges.some((edge) => edge.fromId === from && edge.toId === to)
          ? [SWARM_CHANNEL_DM]
          : []),
      ];
      matrixMutable[from]![to] = frozen(allowed);
    }
  }
  const matrix = frozen(
    Object.fromEntries(
      Object.entries(matrixMutable)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([from, row]) => [
          from,
          frozen(Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)))),
        ]),
    ),
  );
  const policyValues = plan.policy ?? {};
  const limitValues = plan.limits ?? {};
  const rate = policyValues.rateLimit ?? {};
  const maxMessagesPerWindow = positiveInteger(
    options.maxMessagesPerWindow ??
      policyValues.maxMessagesPerWindow ??
      rate.maxMessages ??
      limitValues.maxMessagesPerWindow,
    SWARM_CHANNEL_DEFAULT_RATE_LIMIT,
  );
  const windowMs = positiveInteger(
    options.windowMs ?? rate.windowMs ?? limitValues.windowMs,
    SWARM_CHANNEL_DEFAULT_RATE_WINDOW_MS,
  );
  const maxPayloadBytes = positiveInteger(
    options.maxPayloadBytes ?? policyValues.maxPayloadBytes ?? limitValues.maxPayloadBytes,
    SWARM_CHANNEL_MAX_PAYLOAD_BYTES,
  );
  const maxFanout = positiveInteger(
    options.maxFanout ?? policyValues.maxFanout ?? limitValues.maxFanout,
    SWARM_CHANNEL_DEFAULT_MAX_FANOUT,
  );
  const scope = scopeOf(plan);
  const operationPolicy = buildOperationPolicy(members, new Set(coordinators), uniqueEdges, scope);
  return frozen({
    protocol: SWARM_CHANNEL_POLICY_PROTOCOL,
    members: frozen(
      members.sort((a, b) => a.id.localeCompare(b.id)).map((member) => frozen(member)),
    ),
    memberIds: frozen(memberIds),
    coordinatorIds: frozen(coordinators),
    verifierIds: frozen(verifiers),
    workerIds: frozen(workers),
    channels: frozen(channels),
    edges: frozen(uniqueEdges.map((edge) => frozen(edge))),
    matrix,
    limits: frozen({ maxMessagesPerWindow, windowMs, maxPayloadBytes, maxFanout }),
    scope,
    operationPolicy,
  });
}

function valueOfMessage(message: SwarmChannelMessage): unknown {
  if (Object.hasOwn(message, "content")) return message.content;
  if (Object.hasOwn(message, "payload")) return message.payload;
  return message.body;
}

function recipientsOf(message: SwarmChannelMessage): string[] {
  const values: unknown[] = Array.isArray(message.recipients)
    ? [...message.recipients]
    : Array.isArray(message.to)
      ? [...message.to]
      : message.to !== undefined
        ? [message.to]
        : message.recipient !== undefined
          ? [message.recipient]
          : message.recipientId === undefined
            ? []
            : [message.recipientId];
  return [
    ...new Set(
      values
        .map((value) =>
          typeof value === "object" && value !== null
            ? (value as { readonly id?: unknown }).id
            : value,
        )
        .map(cleanId)
        .filter((id): id is string => id !== undefined),
    ),
  ];
}

function scopeMatchesPolicy(policy: SwarmChannelPolicy, message: SwarmChannelMessage): boolean {
  return (Object.keys(policy.scope) as (keyof SwarmChannelAuthorizationScope)[]).every(
    (key) => ownField(message, key) === ownField(policy.scope, key),
  );
}

function byteLength(value: unknown): number {
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? "";
  } catch {
    serialized = String(value);
  }
  return new TextEncoder().encode(serialized).byteLength;
}

function redact(value: unknown): unknown {
  if (typeof value === "string") {
    const named = regExpReplace(
      value,
      /(bearer\s+|api[_-]?key\s*[=:]\s*|secret\s*[=:]\s*|token\s*[=:]\s*)[^\s,;]+/giu,
      "$1[REDACTED_SECRET]",
    );
    return regExpReplace(
      named,
      /\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/gu,
      "[REDACTED_SECRET]",
    );
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (/secret|token|password|credential|api[_-]?key|private[_-]?key/iu.test(key))
        result[key] = "[REDACTED_SECRET]";
      else result[key] = redact(item);
    }
    return result;
  }
  return value;
}

function denial(
  policy: SwarmChannelPolicy,
  message: SwarmChannelMessage,
  code: SwarmChannelDenialCode,
  channel: string,
  recipients: readonly string[],
  payloadBytes: number,
  fanout: number,
  count: number,
  detail?: string,
  authorization?: OmegaOperationAuthorization,
): SwarmChannelDecision {
  const senderId =
    identityId(message.from) ?? cleanId(message.senderId) ?? identityId(message.sender) ?? "";
  recordMetric(policy, senderId, code);
  const record: SwarmChannelDenial = {
    code,
    senderId,
    channel,
    recipientIds: frozen([...recipients]),
    ...((message.kind ?? message.messageKind ?? message.intent)
      ? { messageKind: message.kind ?? message.messageKind ?? message.intent }
      : {}),
    ...(detail === undefined ? {} : { detail }),
  };
  return frozen({
    allowed: false,
    reason: code,
    denial: record,
    denialReason: record,
    metrics: frozen({
      senderId,
      senderMessagesInWindow: count,
      rateLimit: policy.limits.maxMessagesPerWindow,
      rateWindowMs: policy.limits.windowMs,
      payloadBytes,
      maxPayloadBytes: policy.limits.maxPayloadBytes,
      fanout,
      maxFanout: policy.limits.maxFanout,
      denied: true,
      denialCode: code,
    }),
    ...(authorization === undefined ? {} : { authorization }),
  });
}

function policyAuthorization(
  policy: SwarmChannelPolicy,
  sender: SwarmChannelPolicyMember,
  recipient: string,
  message: SwarmChannelMessage,
): OmegaOperationAuthorization {
  const expected = policy.scope;
  const action = recipient === "@board" ? "post:board" : `post:${recipient}`;
  const scopeMatches = (key: keyof SwarmChannelAuthorizationScope): boolean =>
    ownField(expected, key) === undefined || ownField(message, key) === ownField(expected, key);
  if (
    !(
      scopeMatches("tenantId") &&
      scopeMatches("swarmId") &&
      scopeMatches("role") &&
      scopeMatches("wid")
    )
  ) {
    return authorizeOmegaOperation(
      { id: sender.id, roles: [sender.role] },
      { action, resource: "swarm-channel", resourceId: "scope-mismatch" },
      { roles: [], defaultDecision: "deny" },
    );
  }
  return authorizeOmegaOperation(
    { id: sender.id, roles: [sender.role] },
    {
      action,
      resource: "swarm-channel",
      resourceId: scopeResource(expected, sender.role, sender.id),
    },
    policy.operationPolicy,
  );
}

/** Decides on one message under a compiled policy, and counts it against its sender's rate limit. */
export function evaluateChannelMessage(
  policy: SwarmChannelPolicy,
  message: SwarmChannelMessage,
  options: { readonly nowMs?: number; readonly now?: number } = {},
): SwarmChannelDecision {
  const senderId =
    identityId(message.from) ?? cleanId(message.senderId) ?? identityId(message.sender);
  const requestedChannel = cleanId(message.channel ?? message.channelId) ?? SWARM_CHANNEL_DM;
  const channel = BOARD_NAMES.has(requestedChannel) ? SWARM_CHANNEL_PUBLIC_BOARD : requestedChannel;
  let recipients = recipientsOf(message);
  if (
    BOARD_NAMES.has(channel) &&
    recipients.length > 0 &&
    recipients.every((recipient) => BOARD_NAMES.has(recipient))
  )
    recipients = [];
  const payloadBytes = byteLength(valueOfMessage(message));
  const fanout = recipients.includes("@all") ? policy.memberIds.length : recipients.length;
  const windows = rateWindows.get(policy) ?? new Map<string, RateWindow>();
  rateWindows.set(policy, windows);
  const messageTime =
    message.atMs ??
    (typeof message.at === "number"
      ? message.at
      : typeof message.at === "string"
        ? Date.parse(message.at)
        : typeof message.timestamp === "string"
          ? Date.parse(message.timestamp)
          : undefined);
  const nowMs = Number.isFinite(options.nowMs ?? options.now)
    ? (options.nowMs ?? options.now)!
    : Number.isFinite(messageTime)
      ? messageTime!
      : Date.now();
  const window = windows.get(senderId ?? "") ?? { timestamps: [] };
  const live = window.timestamps.filter((timestamp) => nowMs - timestamp < policy.limits.windowMs);
  const count = live.length;
  if (senderId === undefined || !policy.memberIds.includes(senderId))
    return denial(
      policy,
      message,
      "unknown_sender",
      channel,
      recipients,
      payloadBytes,
      fanout,
      count,
    );
  const sender = policy.members.find((member) => member.id === senderId)!;
  if (recipients.length === 0 && !BOARD_NAMES.has(channel))
    return denial(
      policy,
      message,
      "unknown_recipient",
      channel,
      recipients,
      payloadBytes,
      fanout,
      count,
    );
  if (!policy.channels.includes(channel))
    return denial(
      policy,
      message,
      "channel_not_declared",
      channel,
      recipients,
      payloadBytes,
      fanout,
      count,
    );
  const kind = (message.kind ?? message.messageKind ?? message.intent ?? "event").toLowerCase();
  if (FORBIDDEN_KINDS.has(kind) || /approval|control|credential|secret/iu.test(kind)) {
    return denial(
      policy,
      message,
      sender.kind === "worker" && kind === "approval"
        ? "worker_approval_forbidden"
        : "forbidden_message_kind",
      channel,
      recipients,
      payloadBytes,
      fanout,
      count,
    );
  }
  if (recipients.includes("@all")) {
    if (sender.kind !== "coordinator" || channel !== SWARM_CHANNEL_PUBLIC_BOARD)
      return denial(
        policy,
        message,
        "broadcast_not_allowed",
        channel,
        recipients,
        payloadBytes,
        fanout,
        count,
      );
  } else if (recipients.some((recipient) => !policy.memberIds.includes(recipient))) {
    return denial(
      policy,
      message,
      "unknown_recipient",
      channel,
      recipients,
      payloadBytes,
      fanout,
      count,
    );
  }
  if (BOARD_NAMES.has(channel)) {
    if (payloadBytes > policy.limits.maxPayloadBytes)
      return denial(
        policy,
        message,
        "payload_too_large",
        channel,
        recipients,
        payloadBytes,
        fanout,
        count,
      );
    if (fanout > policy.limits.maxFanout)
      return denial(
        policy,
        message,
        "fanout_exceeded",
        channel,
        recipients,
        payloadBytes,
        fanout,
        count,
      );
    if (count >= policy.limits.maxMessagesPerWindow)
      return denial(
        policy,
        message,
        "rate_limit_exceeded",
        channel,
        recipients,
        payloadBytes,
        fanout,
        count,
      );
    const authorization = policyAuthorization(policy, sender, "@board", message);
    if (!scopeMatchesPolicy(policy, message))
      return denial(
        policy,
        message,
        "resource_scope_mismatch",
        channel,
        recipients,
        payloadBytes,
        fanout,
        count,
      );
    if (authorization.decision !== "allow")
      return denial(
        policy,
        message,
        "authorization_denied",
        channel,
        recipients,
        payloadBytes,
        fanout,
        count,
        authorization.reasons.join("; "),
        authorization,
      );
    live.push(nowMs);
    windows.set(senderId, { timestamps: live });
    recordMetric(policy, senderId);
    const envelope = frozen({
      trust: "untrusted" as const,
      provenance: frozen({
        senderId,
        senderRole: sender.role,
        channel,
        policyProtocol: SWARM_CHANNEL_POLICY_PROTOCOL,
      }),
      ...(message.content !== undefined ? { content: redact(message.content) } : {}),
      ...(message.payload !== undefined ? { payload: redact(message.payload) } : {}),
      ...(message.body !== undefined ? { content: redact(message.body) } : {}),
    });
    return frozen({
      allowed: true,
      metrics: frozen({
        senderId,
        senderMessagesInWindow: live.length,
        rateLimit: policy.limits.maxMessagesPerWindow,
        rateWindowMs: policy.limits.windowMs,
        payloadBytes,
        maxPayloadBytes: policy.limits.maxPayloadBytes,
        fanout,
        maxFanout: policy.limits.maxFanout,
        denied: false,
      }),
      authorization,
      envelope,
    });
  }
  for (const recipient of recipients) {
    if (recipient === "@all") continue;
    if (!policy.matrix[senderId]?.[recipient]?.includes(SWARM_CHANNEL_DM))
      return denial(
        policy,
        message,
        "edge_not_allowed",
        channel,
        recipients,
        payloadBytes,
        fanout,
        count,
      );
    if (!scopeMatchesPolicy(policy, message))
      return denial(
        policy,
        message,
        "resource_scope_mismatch",
        channel,
        recipients,
        payloadBytes,
        fanout,
        count,
      );
    const authorization = policyAuthorization(policy, sender, recipient, message);
    if (authorization.decision !== "allow")
      return denial(
        policy,
        message,
        "authorization_denied",
        channel,
        recipients,
        payloadBytes,
        fanout,
        count,
        authorization.reasons.join("; "),
        authorization,
      );
  }
  if (payloadBytes > policy.limits.maxPayloadBytes)
    return denial(
      policy,
      message,
      "payload_too_large",
      channel,
      recipients,
      payloadBytes,
      fanout,
      count,
    );
  if (fanout > policy.limits.maxFanout)
    return denial(
      policy,
      message,
      "fanout_exceeded",
      channel,
      recipients,
      payloadBytes,
      fanout,
      count,
    );
  if (count >= policy.limits.maxMessagesPerWindow)
    return denial(
      policy,
      message,
      "rate_limit_exceeded",
      channel,
      recipients,
      payloadBytes,
      fanout,
      count,
    );
  live.push(nowMs);
  windows.set(senderId, { timestamps: live });
  recordMetric(policy, senderId);
  const envelope = frozen({
    trust: "untrusted" as const,
    provenance: frozen({
      senderId,
      senderRole: sender.role,
      channel,
      policyProtocol: SWARM_CHANNEL_POLICY_PROTOCOL,
    }),
    ...(message.content !== undefined ? { content: redact(message.content) } : {}),
    ...(message.payload !== undefined ? { payload: redact(message.payload) } : {}),
    ...(message.body !== undefined ? { content: redact(message.body) } : {}),
  });
  return frozen({
    allowed: true,
    metrics: frozen({
      senderId,
      senderMessagesInWindow: live.length,
      rateLimit: policy.limits.maxMessagesPerWindow,
      rateWindowMs: policy.limits.windowMs,
      payloadBytes,
      maxPayloadBytes: policy.limits.maxPayloadBytes,
      fanout,
      maxFanout: policy.limits.maxFanout,
      denied: false,
    }),
    authorization: policyAuthorization(policy, sender, recipients[0]!, message),
    envelope,
  });
}

/** The policy as a `restrict` function of a mesh bus: the reason a direct message is blocked, or undefined. It sees no content. */
export function createSwarmChannelPolicyRestriction(
  policy: SwarmChannelPolicy,
): (from: string, to: string) => string | undefined {
  return (from, to) => {
    const decision = evaluateChannelMessage(policy, {
      from,
      to,
      channel: SWARM_CHANNEL_DM,
      kind: "event",
      content: "",
      ...policy.scope,
    });
    return decision.allowed ? undefined : (decision.reason ?? "channel_denied");
  };
}

export const swarmChannelRestriction = createSwarmChannelPolicyRestriction;
export const swarmChannelPolicyToRestriction = createSwarmChannelPolicyRestriction;
export const authorizeSwarmChannelMessage = evaluateChannelMessage;
export const compileSwarmChannelRules = compileSwarmChannelPolicy;
