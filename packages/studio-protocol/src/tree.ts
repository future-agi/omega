// Task trees (an Omega-only view): one concern, the tree's typed projection. A `tree` entry runs a verified task
// tree (`runVerifiedTaskTree` from @omega/core) inside a Studio run; each tree event reaches the run's durable
// log as `custom` data named `omega.tree` (a `StudioTreeEvent`), so a client reads it live from the `custom`
// stream mode and, after a restart, replays it from the same log with the same seqs. `foldStudioTree` turns the
// first N events into the tree as it was then; the step's output is the finished tree (`StudioTreeResult`).
// `defineStudioEntry` declares the entry in a project module.
//
// Browser-safe: no Node or `@omega/core` imports at runtime (core types only).

import type { TreeResult, VerifiedTaskTreeOptions } from "@omega/core";
import { isJsonValue, type JsonObject, type JsonValue } from "./json.js";
import { STUDIO_SOCIETY_ENTRY_KIND, type StudioSocietyEntryDefinition } from "./society.js";

export const STUDIO_TREE_ENTRY_KIND = "tree";
/** The name tree events carry in the `custom` stream mode. */
export const STUDIO_TREE_EVENT_NAME = "omega.tree";
export const STUDIO_TREE_PROTOCOL = "studio-tree/1" as const;

export type StudioTreeNodeStatus = "pending" | "solving" | "decomposed" | "verified" | "abandoned" | "pruned";
export const STUDIO_TREE_NODE_STATUSES: readonly StudioTreeNodeStatus[] = ["pending", "solving", "decomposed", "verified", "abandoned", "pruned"];
/** A certificate's verdict: `insufficient` means the step could not be checked as it is (shown as Uncertain). */
export type StudioTreeVerdict = "pass" | "fail" | "insufficient";
export const STUDIO_TREE_VERDICTS: readonly StudioTreeVerdict[] = ["pass", "fail", "insufficient"];

/** One task as an event saw it. */
export interface StudioTreeNodeSnapshot {
  readonly id: string;
  /** Null on the root. */
  readonly parentId: string | null;
  readonly depth: number;
  readonly goal: string;
  readonly status: StudioTreeNodeStatus;
  /** Solve attempts so far. */
  readonly attempts: number;
  readonly assignee: string | null;
}

/**
 * One tree event. `kind` is core's (`enter`, `certify`, `compose_certify`, `verified`, `abandon`, `decompose`,
 * `tree_add`, ...) or Studio's own: `solve` (an attempt started) and `end` (the tree returned; `node` is null).
 * `node` is the event's task as core reported it; `changes` are other tasks that changed since the previous event
 * without an event of their own (children a decomposition planned, tasks a discovery pruned or revised).
 */
export interface StudioTreeEvent {
  readonly protocol: typeof STUDIO_TREE_PROTOCOL;
  /** 1, 2, 3, ... within one tree execution. */
  readonly seq: number;
  /** The tree execution; a run continued after a crash runs its tree again under a new one. */
  readonly tree: string;
  readonly kind: string;
  readonly node: StudioTreeNodeSnapshot | null;
  readonly detail: string | null;
  /** The certificate's verdict, evidence and kind, and the output it checked, on `certify`, `compose_certify`, `recall_rejected`. */
  readonly verdict: StudioTreeVerdict | null;
  readonly evidence: string | null;
  /**
   * The evidence's length when it was too long for an event and so left out (`evidence` is then null). It is never
   * cut: a manifest env value crossing a cut would go out in part. The tree step's output keeps it whole.
   */
  readonly evidenceLeftOut?: number;
  readonly certificateKind: string | null;
  readonly output?: JsonValue;
  readonly changes: readonly StudioTreeNodeSnapshot[];
  /** On `end`: whether the root verified, and why not. */
  readonly verified?: boolean;
  readonly reason?: string | null;
}

/** A task of the finished tree, as the tree step's output reports it (TreeResult.nodes). */
export interface StudioTreeResultNode extends StudioTreeNodeSnapshot {
  readonly childIds: readonly string[];
  /** The verdict of the node's last certificate; null when it was never checked. */
  readonly verdict: StudioTreeVerdict | null;
  readonly evidence: string | null;
  readonly certificateKind: string | null;
  readonly recalled: boolean;
  readonly output?: JsonValue;
}

/** The tree step's output: the finished tree. */
export interface StudioTreeResult {
  readonly protocol: typeof STUDIO_TREE_PROTOCOL;
  readonly tree: string;
  readonly verified: boolean;
  readonly reason: string | null;
  readonly rootId: string;
  readonly nodes: readonly StudioTreeResultNode[];
}

/** One certificate a task got (the Attempts tab). */
export interface StudioTreeCertificate {
  readonly seq: number;
  readonly attempt: number;
  readonly verdict: StudioTreeVerdict;
  readonly evidence: string | null;
  /** The length of evidence too long for its event (`evidence` is then null). */
  readonly evidenceLeftOut?: number;
  readonly certificateKind: string | null;
  /** A composition certificate over the task's children. */
  readonly composed: boolean;
  readonly output?: JsonValue;
}

export interface StudioTreeFoldNode extends StudioTreeNodeSnapshot {
  readonly verdict: StudioTreeVerdict | null;
  readonly evidence: string | null;
  readonly certificateKind: string | null;
  readonly certificates: readonly StudioTreeCertificate[];
  /** The goal it was first seen with; `revised` when a later event re-aimed it. */
  readonly firstGoal: string;
  readonly revised: boolean;
  /** Seqs of the first and the last event that touched it. */
  readonly firstSeq: number;
  readonly lastSeq: number;
}

/** The tree as the events folded so far describe it; nodes in the order they appeared. */
export interface StudioTreeFold {
  readonly tree: string | null;
  readonly rootId: string | null;
  readonly nodes: readonly StudioTreeFoldNode[];
  /** Events folded (of the current tree execution). */
  readonly events: number;
  readonly ended: boolean;
  readonly verified: boolean | null;
  readonly reason: string | null;
}

/** Folds tree events in order. An event of a new tree execution starts over; one already folded is skipped. */
export function foldStudioTree(events: Iterable<StudioTreeEvent>): StudioTreeFold {
  let tree: string | null = null;
  let lastSeq = 0;
  let nodes = new Map<string, StudioTreeFoldNode>();
  let count = 0;
  let end: StudioTreeEvent | undefined;
  for (const event of events) {
    if (event.tree !== tree) { tree = event.tree; lastSeq = 0; nodes = new Map(); count = 0; end = undefined; }
    if (event.seq <= lastSeq) continue;
    lastSeq = event.seq;
    count += 1;
    for (const change of event.changes) upsert(nodes, change, event.seq);
    if (event.node !== null) {
      const node = upsert(nodes, event.node, event.seq);
      if (event.verdict !== null) {
        const certificate: StudioTreeCertificate = {
          seq: event.seq, attempt: event.node.attempts, verdict: event.verdict, evidence: event.evidence,
          ...(event.evidenceLeftOut === undefined ? {} : { evidenceLeftOut: event.evidenceLeftOut }),
          certificateKind: event.certificateKind, composed: event.kind === "compose_certify",
          ...(event.output === undefined ? {} : { output: event.output })
        };
        nodes.set(node.id, {
          ...node, verdict: event.verdict, evidence: event.evidence, certificateKind: event.certificateKind,
          certificates: [...node.certificates, certificate]
        });
      }
    }
    if (event.kind === "end") end = event;
  }
  const list = [...nodes.values()];
  return {
    tree, rootId: list.find((node) => node.parentId === null)?.id ?? null, nodes: list, events: count, ended: end !== undefined,
    verified: end?.verified ?? null, reason: end?.reason ?? null
  };
}

function upsert(nodes: Map<string, StudioTreeFoldNode>, seen: StudioTreeNodeSnapshot, seq: number): StudioTreeFoldNode {
  const known = nodes.get(seen.id);
  const node: StudioTreeFoldNode = known === undefined
    ? { ...seen, verdict: null, evidence: null, certificateKind: null, certificates: [], firstGoal: seen.goal, revised: false, firstSeq: seq, lastSeq: seq }
    : { ...known, ...seen, revised: known.revised || seen.goal !== known.firstGoal, lastSeq: seq };
  nodes.set(seen.id, node);
  return node;
}

/** The tree event a `custom` mode frame carries, validated; undefined for any other frame or a malformed one. */
export function studioTreeEventOfFrame(frame: { readonly mode: string; readonly data: unknown }): StudioTreeEvent | undefined {
  if (frame.mode !== "custom" || !isRecord(frame.data) || frame.data.name !== STUDIO_TREE_EVENT_NAME) return undefined;
  return parseStudioTreeEvent(frame.data.data);
}

/** A tree event, validated field by field; undefined when the value is not one. */
export function parseStudioTreeEvent(value: unknown): StudioTreeEvent | undefined {
  if (!isRecord(value) || value.protocol !== STUDIO_TREE_PROTOCOL) return undefined;
  const { seq, tree, kind, node, detail, verdict, evidence, evidenceLeftOut, certificateKind, output, changes, verified, reason } = value;
  if (!Number.isSafeInteger(seq) || (seq as number) < 1 || !text(tree) || !text(kind)) return undefined;
  const snapshot = node === null ? null : parseSnapshot(node);
  if (snapshot === undefined || (snapshot === null && kind !== "end")) return undefined;
  if (!Array.isArray(changes)) return undefined;
  const changed = changes.map(parseSnapshot);
  if (changed.some((item) => item === undefined || item === null)) return undefined;
  if (!nullableText(detail) || !nullableText(evidence) || !nullableText(certificateKind)) return undefined;
  if (evidenceLeftOut !== undefined && (evidence !== null || !Number.isSafeInteger(evidenceLeftOut) || (evidenceLeftOut as number) < 1)) return undefined;
  if (verdict !== null && !(STUDIO_TREE_VERDICTS as readonly unknown[]).includes(verdict)) return undefined;
  if (output !== undefined && !isJsonValue(output)) return undefined;
  if (verified !== undefined && typeof verified !== "boolean") return undefined;
  if (reason !== undefined && !nullableText(reason)) return undefined;
  return {
    protocol: STUDIO_TREE_PROTOCOL, seq: seq as number, tree: tree as string, kind: kind as string, node: snapshot,
    detail: detail as string | null, verdict: verdict as StudioTreeVerdict | null, evidence: evidence as string | null,
    ...(evidenceLeftOut === undefined ? {} : { evidenceLeftOut: evidenceLeftOut as number }),
    certificateKind: certificateKind as string | null, ...(output === undefined ? {} : { output: output as JsonValue }),
    changes: changed as StudioTreeNodeSnapshot[],
    ...(verified === undefined ? {} : { verified: verified as boolean }), ...(reason === undefined ? {} : { reason: reason as string | null })
  };
}

function parseSnapshot(value: unknown): StudioTreeNodeSnapshot | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { id, parentId, depth, goal, status, attempts, assignee } = value;
  if (!text(id) || !nullableText(parentId) || typeof goal !== "string" || !nullableText(assignee)) return undefined;
  if (!Number.isSafeInteger(depth) || (depth as number) < 0 || !Number.isSafeInteger(attempts) || (attempts as number) < 0) return undefined;
  if (!(STUDIO_TREE_NODE_STATUSES as readonly unknown[]).includes(status)) return undefined;
  return {
    id: id as string, parentId: parentId as string | null, depth: depth as number, goal, status: status as StudioTreeNodeStatus,
    attempts: attempts as number, assignee: assignee as string | null
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value !== "";
const nullableText = (value: unknown): boolean => value === null || typeof value === "string";

// --- Declaring a tree entry in a project module ---

const STUDIO_ENTRY_BRAND = Symbol.for("omega.studio.entry");

/** What a tree entry's `run` is given. */
export interface StudioTreeRunContext {
  /**
   * Runs `runVerifiedTaskTree(goal, options)` with Studio watching: every tree event becomes a `custom` frame of
   * the run (so the tree grows live on the page and replays after a restart), with each certificate's evidence.
   * Studio adds an `onEvent` and observes the solve, certify, decompose and reorganize ports; it decides nothing.
   */
  runTree(goal: string, options: VerifiedTaskTreeOptions): Promise<TreeResult>;
  /** Aborted when the run is cancelled; a tree run by `runTree` stops at its next solve or certify. */
  readonly signal: AbortSignal | undefined;
}

export interface StudioTreeEntryDefinition<Input extends JsonObject = JsonObject> {
  readonly kind: typeof STUDIO_TREE_ENTRY_KIND;
  /** Shown on the canvas and the entries home (default: the manifest label, else "Task tree"). */
  readonly name?: string;
  readonly description?: string;
  /** Runs one tree for the run's input (a JSON object) and returns its result. */
  readonly run: (input: Input, context: StudioTreeRunContext) => Promise<TreeResult>;
}

export type StudioEntryDefinition = StudioTreeEntryDefinition | StudioSocietyEntryDefinition;

/**
 * Declares a closure entry: `export const tree = defineStudioEntry({ kind: "tree", run })`, listed in
 * omega.studio.json with `"kind": "tree"` (its `inputSchema` there gives the run form, as for every entry).
 * `kind: "society"` declares a society entry the same way (society.ts).
 */
export function defineStudioEntry<Input extends JsonObject = JsonObject>(definition: StudioTreeEntryDefinition<Input>): StudioTreeEntryDefinition<Input>;
export function defineStudioEntry<Input extends JsonObject = JsonObject>(
  definition: StudioSocietyEntryDefinition<Input>
): StudioSocietyEntryDefinition<Input>;
export function defineStudioEntry(definition: StudioEntryDefinition): StudioEntryDefinition {
  if (definition.kind !== STUDIO_TREE_ENTRY_KIND && definition.kind !== STUDIO_SOCIETY_ENTRY_KIND) {
    throw new Error(`defineStudioEntry: kind must be "${STUDIO_TREE_ENTRY_KIND}" or "${STUDIO_SOCIETY_ENTRY_KIND}"`);
  }
  if (typeof definition.run !== "function") throw new Error("defineStudioEntry: run must be a function");
  return Object.freeze(Object.defineProperty({ ...definition }, STUDIO_ENTRY_BRAND, { value: definition.kind, enumerable: false }));
}

/** Whether a module export is a `defineStudioEntry` result of `kind`. */
export function isStudioEntryDefinition(value: unknown, kind: string = STUDIO_TREE_ENTRY_KIND): value is StudioEntryDefinition {
  return isRecord(value) && (value as Record<symbol, unknown>)[STUDIO_ENTRY_BRAND] === kind && typeof value.run === "function";
}
