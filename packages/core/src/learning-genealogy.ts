import { createHash } from "node:crypto";
import type { OmegaAdaptationMode } from "./adaptation-selector.js";
import type { OmegaNegativeLearningEntry } from "./negative-learning-store.js";
import type {
  OmegaSelfLearningLoopOutcome,
  OmegaSelfLearningLoopReceipt
} from "./self-learning-loop.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-learning-genealogy/v0` — the Builder-visible improvement genealogy.
 *
 * A five-year-vision moat piece: every promoted (or rejected) adaptation is a typed, reversible,
 * evidence-bearing artifact; the GENEALOGY makes the lineage auditable — which cohort → which
 * selected mode → which promotion (or negative-learning rejection) → rollback ref → superseded-by.
 *
 * The genealogy is a directed acyclic graph with two edge kinds:
 *   - `supersedes`: a later promotion for the same capability replaces an earlier promotion —
 *     the older node's `supersededBy` points to the newer head.
 *   - `derived_from` / `rejected_branch`: a negative-learning archived attempt whose cohort
 *     + base-model fingerprint match a receipt provides the "negative knowledge" edge.
 *
 * Pure + deterministic: a pure function of an ordered sequence of receipts (+ optional negative
 * entries). No I/O, no wall-clock, no Math.random. Default-OFF: nothing in the existing hot paths
 * constructs it (byte-identical to pre-genealogy behavior).
 */
export const OMEGA_LEARNING_GENEALOGY_PROTOCOL = "omega-learning-genealogy/v0" as const;

// ---------------------------------------------------------------------------
// Node types
// ---------------------------------------------------------------------------

/**
 * The terminal outcome category for a genealogy node. Collapsed from the loop's fine-grained
 * outcomes into the four auditable states a Builder-facing view needs.
 */
export type GenealogyNodeOutcome = "promote" | "reject" | "abort" | "lightweight";

/**
 * One node in the genealogy — one adaptation attempt (a loop receipt or a negative-learning
 * archived entry).
 *
 * `isHead` is true iff this is the CURRENT best promotion for its `capability`. Only promoted
 * nodes can be heads, and only one node per capability can be the head at any time.
 *
 * `supersededBy` references the `nodeId` of the later promotion that replaced this one (only
 * set on promoted nodes that were later superseded — not the current head).
 *
 * `supersedes` references the `nodeId` of the earlier promotion this node replaced (i.e., the
 * predecessor head for the same capability that was demoted when this node was promoted).
 *
 * `rejectedBranch` is true when this node came from a negative-learning archived entry rather
 * than a directly-rejected loop outcome. Both a loop `rejected` outcome and a negative-learning
 * entry produce `outcome:"reject"` but only the negative-learning source sets `rejectedBranch`.
 */
export interface GenealogyNode {
  readonly nodeId: string;
  /** Source: `"receipt"` for a loop receipt, `"negative-entry"` for an archived negative entry. */
  readonly source: "receipt" | "negative-entry";
  /** The receipt's `loopId` (or entry's `entryId` for negative entries). */
  readonly loopId: string;
  /** The cohort fingerprint — the stable, derivable identity of the training evidence. */
  readonly cohortFingerprint: string;
  /** The dominant capability cluster this attempt targeted. */
  readonly capability: string;
  /** The adaptation mode chosen by the selector (undefined for early aborts / negative entries). */
  readonly selectedAdaptationMode?: OmegaAdaptationMode;
  /** The terminal outcome for this attempt. */
  readonly outcome: GenealogyNodeOutcome;
  /** The original fine-grained loop outcome (present only for receipt-sourced nodes). */
  readonly loopOutcome?: OmegaSelfLearningLoopOutcome;
  /** The candidate model id that was promoted, rejected, or trained (if any). */
  readonly candidateModelId?: string;
  /** The rollback reference: the base model this candidate was adapted from. */
  readonly rollbackRef: string;
  /** True iff this is the current head (best promotion) for `capability`. */
  readonly isHead: boolean;
  /** nodeId of the later promotion that superseded this one (only set on demoted promotions). */
  readonly supersededBy?: string;
  /** nodeId of the earlier promotion this node replaced (the predecessor head it superseded). */
  readonly supersedes?: string;
  /** True iff this node originated from a negative-learning archived entry. */
  readonly rejectedBranch: boolean;
  /** ISO timestamp from the receipt / entry. */
  readonly at: string;
  /** Free-form provenance metadata forwarded from the receipt. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Genealogy artifact
// ---------------------------------------------------------------------------

/** One entry in the `supersedes` edge list. */
export interface GenealogySupersedgesEdge {
  /** The newer node (the one that won promotion and replaced the predecessor). */
  readonly from: string;
  /** The older promoted node that was superseded (demoted from head). */
  readonly to: string;
  /** The capability both nodes targeted. */
  readonly capability: string;
}

/** A complete, frozen genealogy artifact. Serializable to JSON. */
export interface OmegaLearningGenealogy {
  readonly protocol: typeof OMEGA_LEARNING_GENEALOGY_PROTOCOL;
  /** Stable fingerprint over the ordered node list (pure function of inputs). */
  readonly fingerprint: string;
  /** Total number of receipts + negative entries that were folded in. */
  readonly inputCount: number;
  /** All nodes, in stable input order (promotions before their supersessors within each cohort). */
  readonly nodes: readonly GenealogyNode[];
  /** `supersedes` edges derived from same-capability promotion chains. */
  readonly supersedes: readonly GenealogySupersedgesEdge[];
  /** Capabilities that have at least one promoted head. */
  readonly promotedCapabilities: readonly string[];
  /** The current head node per capability (nodeId, keyed by capability string). */
  readonly heads: Readonly<Record<string, string>>;
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

/** Aggregate counts + current heads — the at-a-glance view for Builder dashboards. */
export interface LearningGenealogySummary {
  readonly promotions: number;
  readonly rejections: number;
  readonly aborts: number;
  readonly lightweightSelections: number;
  readonly capabilitiesImproved: number;
  /** Current head node per capability: { [capability]: nodeId }. */
  readonly currentHeads: Readonly<Record<string, string>>;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Map the loop's fine-grained outcome into the four genealogy-level outcome buckets. */
function toGenealogyOutcome(outcome: OmegaSelfLearningLoopOutcome): GenealogyNodeOutcome {
  if (outcome === "promoted") return "promote";
  if (outcome === "rejected") return "reject";
  if (outcome === "lightweight-mode-selected") return "lightweight";
  // All early governed aborts: not-ready / empty-train-split / empty-holdout / skipped-known-bad
  return "abort";
}

/**
 * Extract the dominant capability from a receipt's readiness block.
 *
 * The loop's cohort reports `readyCapabilities` — the capabilities that met the readiness bar.
 * We pick the first entry alphabetically for stable, deterministic ordering (the loop already
 * sorts capability names when it curates). Falls back to `"unknown"` for early-abort receipts
 * that produced no ready capabilities.
 */
function capabilityFromReceipt(receipt: OmegaSelfLearningLoopReceipt): string {
  const caps = receipt.readiness.readyCapabilities;
  if (!caps || caps.length === 0) return "unknown";
  // Stable: alphabetically first ready capability.
  return [...caps].sort()[0]!;
}

/** Deterministic node id for a receipt-sourced node. */
function receiptNodeId(receipt: OmegaSelfLearningLoopReceipt): string {
  return `gnode-receipt-${receipt.loopId}`;
}

/** Deterministic node id for a negative-entry-sourced node. */
function negativeEntryNodeId(entry: OmegaNegativeLearningEntry): string {
  return `gnode-neg-${entry.entryId}`;
}

/** SHA-256 over a stable JSON representation. */
function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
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

// ---------------------------------------------------------------------------
// Core builder
// ---------------------------------------------------------------------------

export interface BuildLearningGenealogyInput {
  /**
   * Ordered sequence of loop receipts. The ordering matters for `supersedes` edge construction:
   * later receipts for the same capability supersede earlier ones when both are `promoted`.
   * Provide them in chronological order (oldest first) for correct genealogy shape.
   */
  readonly receipts: readonly OmegaSelfLearningLoopReceipt[];
  /**
   * Optional archived negative-learning entries. These become `rejected_branch` nodes in the
   * genealogy. The entries are matched by `cohortFingerprint` to receipts that share the same
   * training evidence, providing the "negative knowledge" edge in the lineage.
   */
  readonly negativeEntries?: readonly OmegaNegativeLearningEntry[];
}

/**
 * Build a typed, deterministic improvement genealogy from an ordered sequence of loop receipts
 * and optional negative-learning archived entries.
 *
 * Pure: identical inputs always produce an identical genealogy (same fingerprint). No I/O,
 * no wall-clock, no Math.random. Safe to call in hot paths — all operations are O(n) in
 * the number of receipts + entries.
 */
export function buildLearningGenealogy(input: BuildLearningGenealogyInput): OmegaLearningGenealogy {
  const receipts = input.receipts ?? [];
  const negativeEntries = input.negativeEntries ?? [];

  // Phase 1: Build mutable node map (nodeId -> draft node). We build receipt-sourced nodes first
  // (in input order), then negative-entry nodes. The final supersedes edges are computed after all
  // nodes exist.

  // Track the current head per capability (nodeId of the latest promoted node). Used to wire
  // `supersedes` / `supersededBy` edges.
  const capabilityHead: Map<string, string> = new Map();

  // We build nodes in two passes: first collect, then freeze with the supersedes wiring.
  type DraftNode = {
    nodeId: string;
    source: "receipt" | "negative-entry";
    loopId: string;
    cohortFingerprint: string;
    capability: string;
    selectedAdaptationMode?: OmegaAdaptationMode;
    outcome: GenealogyNodeOutcome;
    loopOutcome?: OmegaSelfLearningLoopOutcome;
    candidateModelId?: string;
    rollbackRef: string;
    isHead: boolean;
    supersededBy?: string;
    supersedes?: string;
    rejectedBranch: boolean;
    at: string;
    metadata?: JsonObject;
  };

  const draftNodes: Map<string, DraftNode> = new Map();

  // Build receipt-sourced nodes.
  for (const receipt of receipts) {
    const nodeId = receiptNodeId(receipt);
    const capability = capabilityFromReceipt(receipt);
    const genealogyOutcome = toGenealogyOutcome(receipt.outcome);

    const draft: DraftNode = {
      nodeId,
      source: "receipt",
      loopId: receipt.loopId,
      cohortFingerprint: receipt.provenance.cohortFingerprint,
      capability,
      ...(receipt.selectedAdaptationMode !== undefined ? { selectedAdaptationMode: receipt.selectedAdaptationMode } : {}),
      outcome: genealogyOutcome,
      loopOutcome: receipt.outcome,
      ...(receipt.candidateModelId !== undefined ? { candidateModelId: receipt.candidateModelId } : {}),
      rollbackRef: receipt.provenance.rollbackModelId,
      isHead: false,
      rejectedBranch: false,
      at: receipt.at,
      ...(receipt.metadata !== undefined ? { metadata: receipt.metadata } : {})
    };

    // Wire supersedes edges for promotions.
    if (genealogyOutcome === "promote") {
      const priorHeadId = capabilityHead.get(capability);
      if (priorHeadId !== undefined) {
        // This node supersedes the prior head for this capability.
        draft.supersedes = priorHeadId;
        // Demote the prior head: update its supersededBy and mark isHead = false.
        const priorHead = draftNodes.get(priorHeadId);
        if (priorHead !== undefined) {
          priorHead.supersededBy = nodeId;
          priorHead.isHead = false;
        }
      }
      // Mark this node as the new head.
      draft.isHead = true;
      capabilityHead.set(capability, nodeId);
    }

    draftNodes.set(nodeId, draft);
  }

  // Build negative-entry-sourced nodes. These are always `reject` + `rejectedBranch = true`.
  // They are NOT eligible to be heads.
  for (const entry of negativeEntries) {
    const nodeId = negativeEntryNodeId(entry);
    // Negative entries don't carry a capability directly — derive from the cohort fingerprint
    // by looking for a receipt with the same cohortFingerprint. If none found, use "unknown".
    const matchingReceipt = receipts.find(
      (r) => r.provenance.cohortFingerprint === entry.cohortFingerprint && r.baseModel === entry.baseModel
    );
    const capability = matchingReceipt !== undefined ? capabilityFromReceipt(matchingReceipt) : "unknown";

    const entryMeta = isJsonObject(entry.metadata) ? entry.metadata : undefined;
    const draft: DraftNode = {
      nodeId,
      source: "negative-entry",
      loopId: entry.entryId,
      cohortFingerprint: entry.cohortFingerprint,
      capability,
      ...(entry.adaptationMode !== undefined ? { selectedAdaptationMode: entry.adaptationMode } : {}),
      outcome: "reject",
      ...(entry.candidateModelId !== undefined ? { candidateModelId: entry.candidateModelId } : {}),
      rollbackRef: entry.baseModel,
      isHead: false,
      rejectedBranch: true,
      at: entry.recordedAt,
      ...(entryMeta !== undefined ? { metadata: entryMeta } : {})
    };

    draftNodes.set(nodeId, draft);
  }

  // Phase 2: Freeze nodes into readonly shape, in stable order:
  //   1. Receipt-sourced nodes in original input order.
  //   2. Negative-entry-sourced nodes in original input order.
  const orderedReceiptNodeIds = receipts.map(receiptNodeId);
  const orderedNegNodeIds = negativeEntries.map(negativeEntryNodeId);
  const orderedNodeIds = [...orderedReceiptNodeIds, ...orderedNegNodeIds];

  const frozenNodes: GenealogyNode[] = orderedNodeIds
    .map((id) => draftNodes.get(id))
    .filter((d): d is DraftNode => d !== undefined)
    .map((d) =>
      cleanObject<GenealogyNode>({
        nodeId: d.nodeId,
        source: d.source,
        loopId: d.loopId,
        cohortFingerprint: d.cohortFingerprint,
        capability: d.capability,
        selectedAdaptationMode: d.selectedAdaptationMode,
        outcome: d.outcome,
        loopOutcome: d.loopOutcome,
        candidateModelId: d.candidateModelId,
        rollbackRef: d.rollbackRef,
        isHead: d.isHead,
        supersededBy: d.supersededBy,
        supersedes: d.supersedes,
        rejectedBranch: d.rejectedBranch,
        at: d.at,
        metadata: d.metadata
      })
    );

  // Phase 3: Build `supersedes` edge list from the frozen nodes.
  const supersedesEdges: GenealogySupersedgesEdge[] = frozenNodes
    .filter((n) => n.supersedes !== undefined)
    .map((n) => ({
      from: n.nodeId,
      to: n.supersedes!,
      capability: n.capability
    }));

  // Phase 4: Build heads + promotedCapabilities.
  const headsMap: Record<string, string> = {};
  for (const node of frozenNodes) {
    if (node.isHead) {
      headsMap[node.capability] = node.nodeId;
    }
  }
  const promotedCapabilities = Object.keys(headsMap).sort();

  // Phase 5: Stable fingerprint over the node list + edge list.
  const fingerprintInput: JsonValue = {
    protocol: OMEGA_LEARNING_GENEALOGY_PROTOCOL,
    nodes: frozenNodes.map((n) => ({
      nodeId: n.nodeId,
      cohortFingerprint: n.cohortFingerprint,
      capability: n.capability,
      outcome: n.outcome,
      isHead: n.isHead,
      supersededBy: n.supersededBy ?? null,
      supersedes: n.supersedes ?? null,
      rejectedBranch: n.rejectedBranch
    })),
    supersedes: supersedesEdges.map((e) => ({ from: e.from, to: e.to, capability: e.capability }))
  };

  const fingerprint = stableFingerprint(fingerprintInput);

  return {
    protocol: OMEGA_LEARNING_GENEALOGY_PROTOCOL,
    fingerprint,
    inputCount: receipts.length + negativeEntries.length,
    nodes: frozenNodes,
    supersedes: supersedesEdges,
    promotedCapabilities,
    heads: headsMap
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Summarize a genealogy into aggregate counts + current heads. */
export function summarizeLearningGenealogy(genealogy: OmegaLearningGenealogy): LearningGenealogySummary {
  let promotions = 0;
  let rejections = 0;
  let aborts = 0;
  let lightweightSelections = 0;

  for (const node of genealogy.nodes) {
    switch (node.outcome) {
      case "promote":
        promotions += 1;
        break;
      case "reject":
        rejections += 1;
        break;
      case "abort":
        aborts += 1;
        break;
      case "lightweight":
        lightweightSelections += 1;
        break;
    }
  }

  return {
    promotions,
    rejections,
    aborts,
    lightweightSelections,
    capabilitiesImproved: genealogy.promotedCapabilities.length,
    currentHeads: genealogy.heads
  };
}

/** Type guard: true iff `value` is a valid {@link OmegaLearningGenealogy}. */
export function isLearningGenealogy(value: unknown): value is OmegaLearningGenealogy {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_LEARNING_GENEALOGY_PROTOCOL &&
    typeof value.fingerprint === "string" &&
    typeof value.inputCount === "number" &&
    Array.isArray(value.nodes) &&
    Array.isArray(value.supersedes)
  );
}

/** Serialize a genealogy to a plain JSON object (safe for `JSON.stringify`). */
export function learningGenealogyToJson(genealogy: OmegaLearningGenealogy): JsonObject {
  return cleanObject(genealogy);
}
