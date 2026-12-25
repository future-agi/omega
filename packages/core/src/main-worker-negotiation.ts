import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import { createAgentCommitment } from "./agent-communication.js";
import type { AgentCommitment, AgentCommitmentStatus, AgentNegotiationMove, AgentReference } from "./agent-communication.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-main-worker-negotiation/v0` settles a sequence of {@link AgentNegotiationMove}s
 * exchanged between a main orchestrator and a delegated worker into a single, auditable
 * outcome the orchestrator can act on.
 *
 * The agent-communication layer already defines individual negotiation MOVES
 * (ask/offer/counter/accept/reject/clarify/escalate) and commitments. What the terminal
 * code-agent build-order calls "main-worker negotiation" is the aggregate ABOVE those moves:
 * given the move transcript, derive whether the two parties reached agreement (and on what
 * terms), how many offer/counter rounds it took, which questions are still open, and whether
 * it was rejected or escalated. That lets the orchestrator decide deterministically: proceed
 * with the agreed terms, answer the open questions, or escalate.
 *
 * Pure + deterministic: it is a function of the moves + the two participant references, so it
 * is fully unit-testable and identical regardless of transport (mailbox, A2A, local).
 */
export const OMEGA_MAIN_WORKER_NEGOTIATION_PROTOCOL = "omega-main-worker-negotiation/v0" as const;

/** Max stored move-message text (bytes) in the compact projection. */
export const OMEGA_MAIN_WORKER_NEGOTIATION_DEFAULT_MAX_MESSAGE_BYTES = 1_000;

export type OmegaMainWorkerNegotiationStatus = "agreed" | "rejected" | "escalated" | "open";

export type OmegaNegotiationParticipantRole = "main" | "worker" | "other";

export interface OmegaNegotiationMoveProjection {
  readonly id: string;
  readonly kind: AgentNegotiationMove["kind"];
  readonly fromRole: OmegaNegotiationParticipantRole;
  readonly toRole: OmegaNegotiationParticipantRole;
  readonly timestamp: string;
  readonly hasTerms: boolean;
  readonly message?: string;
  readonly messageTruncated?: boolean;
}

export interface OmegaMainWorkerNegotiation {
  readonly protocol: typeof OMEGA_MAIN_WORKER_NEGOTIATION_PROTOCOL;
  readonly negotiationId: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly taskId?: string;
  readonly main: AgentReference;
  readonly worker: AgentReference;
  readonly status: OmegaMainWorkerNegotiationStatus;
  readonly agreedTerms?: JsonObject;
  readonly rounds: number;
  readonly moveCount: number;
  readonly byKind: Record<string, number>;
  readonly openQuestions: readonly string[];
  /** ids that appear in a move but are neither main nor worker (should normally be empty). */
  readonly foreignParticipants: readonly string[];
  readonly moves: readonly OmegaNegotiationMoveProjection[];
  readonly metadata?: JsonObject;
}

export interface CreateOmegaMainWorkerNegotiationInput {
  readonly main: AgentReference;
  readonly worker: AgentReference;
  readonly moves: readonly AgentNegotiationMove[];
  readonly taskId?: string;
  readonly at?: string;
  readonly negotiationId?: string;
  readonly maxMessageBytes?: number;
  readonly metadata?: JsonObject;
}

/**
 * Settle a main↔worker negotiation transcript. Moves are ordered by timestamp (stable).
 * Status is derived from the last terminal move: accept → agreed (with the accepted terms),
 * reject → rejected, escalate → escalated, otherwise open. Open questions are trailing
 * ask/clarify moves with no subsequent offer/counter/accept addressing them.
 */
export function createOmegaMainWorkerNegotiation(
  input: CreateOmegaMainWorkerNegotiationInput
): OmegaMainWorkerNegotiation {
  const maxMessageBytes = input.maxMessageBytes ?? OMEGA_MAIN_WORKER_NEGOTIATION_DEFAULT_MAX_MESSAGE_BYTES;
  // Stable order by timestamp, tie-broken by original index so equal stamps stay deterministic.
  const ordered = input.moves
    .map((move, index) => ({ move, index }))
    .sort((a, b) => (a.move.timestamp < b.move.timestamp ? -1 : a.move.timestamp > b.move.timestamp ? 1 : a.index - b.index))
    .map((entry) => entry.move);

  const role = (ref: AgentReference): OmegaNegotiationParticipantRole =>
    ref.id === input.main.id ? "main" : ref.id === input.worker.id ? "worker" : "other";

  const byKind: Record<string, number> = {};
  const foreign = new Set<string>();
  for (const move of ordered) {
    byKind[move.kind] = (byKind[move.kind] ?? 0) + 1;
    if (role(move.from) === "other") foreign.add(move.from.id);
    if (role(move.to) === "other") foreign.add(move.to.id);
  }

  const rounds = (byKind.offer ?? 0) + (byKind.counter ?? 0);

  const lastTerminalIdx = lastIndexWhere(ordered, (m) => m.kind === "accept" || m.kind === "reject" || m.kind === "escalate");
  let status: OmegaMainWorkerNegotiationStatus = "open";
  let agreedTerms: JsonObject | undefined;
  if (lastTerminalIdx >= 0) {
    const terminal = ordered[lastTerminalIdx]!;
    if (terminal.kind === "accept") {
      status = "agreed";
      agreedTerms = terminal.terms ?? latestOfferTermsBefore(ordered, lastTerminalIdx);
    } else if (terminal.kind === "reject") {
      status = "rejected";
    } else {
      status = "escalated";
    }
  }

  const lastSubstantiveIdx = lastIndexWhere(ordered, (m) => m.kind === "offer" || m.kind === "counter" || m.kind === "accept");
  const openQuestions: string[] = [];
  ordered.forEach((move, index) => {
    if ((move.kind === "ask" || move.kind === "clarify") && index > lastSubstantiveIdx && move.message) {
      openQuestions.push(truncateToBytes(move.message, maxMessageBytes).text);
    }
  });

  const moves: OmegaNegotiationMoveProjection[] = ordered.map((move) => {
    const projected = move.message !== undefined ? truncateToBytes(move.message, maxMessageBytes) : undefined;
    return cleanObject<OmegaNegotiationMoveProjection>({
      id: move.id,
      kind: move.kind,
      fromRole: role(move.from),
      toRole: role(move.to),
      timestamp: move.timestamp,
      hasTerms: move.terms !== undefined,
      ...(projected ? { message: projected.text } : {}),
      ...(projected?.truncated ? { messageTruncated: true } : {})
    });
  });

  const shape = cleanObject({
    protocol: OMEGA_MAIN_WORKER_NEGOTIATION_PROTOCOL,
    ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    main: input.main,
    worker: input.worker,
    status,
    ...(agreedTerms !== undefined ? { agreedTerms } : {}),
    rounds,
    moveCount: ordered.length,
    byKind,
    openQuestions,
    foreignParticipants: [...foreign].sort(),
    moves,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
  const fingerprint = stableFingerprint(shape as JsonValue);

  return cleanObject<OmegaMainWorkerNegotiation>({
    ...(shape as JsonObject),
    negotiationId: input.negotiationId ?? `main-worker-negotiation-${fingerprint.slice(0, 16)}`,
    fingerprint,
    at: input.at ?? nowIso()
  });
}

export interface CommitmentFromNegotiationOptions {
  /** Override the commitment statement; default is derived from the agreed terms. */
  readonly statement?: string;
  /** Initial commitment status; default "active" (the worker now owes the agreed work). */
  readonly status?: AgentCommitmentStatus;
}

/**
 * Make an agreed negotiation actionable: when the negotiation status is "agreed", produce the
 * {@link AgentCommitment} the worker now owes the main orchestrator (from=worker, to=main,
 * statement derived from the agreed terms, status "active"). Returns undefined when the
 * negotiation did not reach agreement, so a commitment is only created for real agreements.
 * Wires the negotiation outcome into the existing commitment primitive — an agreement becomes a
 * tracked obligation the commitment/eval fabric can follow to fulfilment.
 */
export function commitmentFromOmegaMainWorkerNegotiation(
  negotiation: OmegaMainWorkerNegotiation,
  options: CommitmentFromNegotiationOptions = {}
): AgentCommitment | undefined {
  if (negotiation.status !== "agreed") {
    return undefined;
  }
  const statement =
    options.statement ??
    (negotiation.agreedTerms !== undefined
      ? `Deliver agreed terms: ${stableStringify(negotiation.agreedTerms as JsonValue)}`
      : "Deliver the agreed work");
  return createAgentCommitment({
    from: negotiation.worker,
    to: negotiation.main,
    statement,
    status: options.status ?? "active",
    ...(negotiation.taskId !== undefined ? { taskId: negotiation.taskId } : {}),
    metadata: { source: OMEGA_MAIN_WORKER_NEGOTIATION_PROTOCOL, negotiationId: negotiation.negotiationId }
  });
}

export function omegaMainWorkerNegotiationToJson(negotiation: OmegaMainWorkerNegotiation): JsonObject {
  return cleanObject(negotiation);
}

export function summarizeOmegaMainWorkerNegotiation(negotiation: OmegaMainWorkerNegotiation): JsonObject {
  return cleanObject({
    protocol: negotiation.protocol,
    negotiationId: negotiation.negotiationId,
    status: negotiation.status,
    rounds: negotiation.rounds,
    moveCount: negotiation.moveCount,
    openQuestions: negotiation.openQuestions.length,
    hasAgreedTerms: negotiation.agreedTerms !== undefined,
    foreignParticipants: negotiation.foreignParticipants.length
  });
}

export function isOmegaMainWorkerNegotiation(value: unknown): value is OmegaMainWorkerNegotiation {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_MAIN_WORKER_NEGOTIATION_PROTOCOL &&
    typeof value.fingerprint === "string" &&
    typeof value.status === "string"
  );
}

export function parseOmegaMainWorkerNegotiation(value: unknown): OmegaMainWorkerNegotiation {
  if (!isOmegaMainWorkerNegotiation(value)) {
    throw new Error("Value is not a valid omega-main-worker-negotiation/v0 artifact.");
  }
  return value;
}

function lastIndexWhere<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (predicate(items[i]!)) return i;
  }
  return -1;
}

function latestOfferTermsBefore(ordered: readonly AgentNegotiationMove[], beforeIdx: number): JsonObject | undefined {
  for (let i = beforeIdx - 1; i >= 0; i -= 1) {
    const move = ordered[i]!;
    if ((move.kind === "offer" || move.kind === "counter") && move.terms !== undefined) {
      return move.terms;
    }
  }
  return undefined;
}

function truncateToBytes(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: value.length > 0 };
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return { text: value, truncated: false };
  let end = Math.min(value.length, maxBytes);
  while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) end -= 1;
  return { text: textStart(value, end), truncated: true };
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
import { textStart } from "./society-text-cut.js";
