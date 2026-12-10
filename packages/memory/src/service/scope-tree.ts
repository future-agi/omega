/**
 * 18A memory hierarchy model: a versioned scope tree mirroring `org -> team -> member -> agent -> task`.
 *
 * Pure and deterministic. Nodes are addressed by a canonical path of `kind:id` segments; each node maps
 * to a stable {@link OmegaMemoryScopeRef} (`scope.id === path`) that memory events carry, so the Phase 4
 * translator can project the log for a node set by exact scope-id match. Containment is the tree's own
 * parent/child relation — explicit, not identity-field subsumption — which is what lets the ACL grant an
 * agent exactly a layer set.
 */

import { createMemoryScopeRef, type OmegaMemoryScopeKind, type OmegaMemoryScopeRef } from "../contracts.js";
import { nowIso } from "../internal/id.js";
import type { JsonObject } from "../types.js";
import { fail } from "./errors.js";
import {
  MEMORY_SCOPE_NODE_KINDS,
  MEMORY_SCOPE_NODE_RANK,
  type MemoryScopeNode,
  type MemoryScopeNodeKind,
  type MemoryScopeSegment
} from "./types.js";

/** Options for {@link createMemoryScopeTree}. */
export interface MemoryScopeTreeOptions {
  /** Injected clock for deterministic node timestamps. Defaults to wall-clock. */
  readonly now?: () => string;
}

/** Caller input to {@link MemoryScopeTree.addNode}. `createdAt`/`version` are set on replay only. */
export interface AddScopeNodeInput {
  /**
   * Node path: `/`-separated `kind:id` segments, each kind ranked deeper than the one before, from `org`
   * through `team`, `member` (alias `identity`) and `agent` to `task`. For example
   * `org:acme/team:search/agent:triage`. The parent node must already exist.
   */
  readonly path: string;
  /** Your own JSON data, stored on the node. */
  readonly metadata?: JsonObject;
  /** Preserve the original timestamp when replaying a persisted node. */
  readonly createdAt?: string;
  /** Preserve the original version when replaying a persisted node. */
  readonly version?: number;
}

/** A versioned, pure scope tree. */
export interface MemoryScopeTree {
  /** Add a node. Its parent (if any) must already exist and rank strictly shallower. */
  addNode(input: AddScopeNodeInput): MemoryScopeNode;
  getNode(path: string): MemoryScopeNode | undefined;
  requireNode(path: string): MemoryScopeNode;
  has(path: string): boolean;
  /** All nodes in insertion order. */
  listNodes(): readonly MemoryScopeNode[];
  /** Direct children of a node. */
  children(path: string): readonly MemoryScopeNode[];
  /** All descendants (excludes the node itself), depth-first by path order. */
  descendants(path: string): readonly MemoryScopeNode[];
  /** The node itself plus all descendants. */
  subtree(path: string): readonly MemoryScopeNode[];
  /** Ancestors from the immediate parent up to the root. */
  ancestors(path: string): readonly MemoryScopeNode[];
  /** The scope ref stamped on events at a node. */
  scopeRefFor(path: string): OmegaMemoryScopeRef;
  /** Monotonic tree version; bumps on every successful add. */
  readonly version: number;
}

const KIND_TO_SCOPE: Readonly<Record<MemoryScopeNodeKind, OmegaMemoryScopeKind>> = {
  org: "org",
  team: "workspace",
  member: "user",
  agent: "agent",
  task: "session"
};

/**
 * Accepted segment-kind spellings that normalize onto a canonical kind. The owner named the identity
 * level "member/identity"; both spellings address the same node so the console (18D) and managed-agent
 * grants (Phase 11) cannot diverge on a keyword.
 */
const KIND_ALIASES: Readonly<Record<string, MemoryScopeNodeKind>> = {
  identity: "member"
};

/** Creates an empty in-memory scope tree with an optional timestamp clock; nodes are added explicitly. */
export function createMemoryScopeTree(options: MemoryScopeTreeOptions = {}): MemoryScopeTree {
  return new ScopeTreeImpl(options);
}

class ScopeTreeImpl implements MemoryScopeTree {
  private readonly nodes = new Map<string, MemoryScopeNode>();
  private readonly childIndex = new Map<string, string[]>();
  private readonly insertionOrder: string[] = [];
  private readonly now: () => string;
  private currentVersion = 0;

  constructor(options: MemoryScopeTreeOptions) {
    this.now = options.now ?? nowIso;
  }

  get version(): number {
    return this.currentVersion;
  }

  addNode(input: AddScopeNodeInput): MemoryScopeNode {
    const segments = parsePath(input.path);
    const path = canonicalPath(segments);
    if (this.nodes.has(path)) {
      fail("MMS_NODE_EXISTS", `Scope node already exists: ${path}.`, { path });
    }
    const last = segments[segments.length - 1]!;
    const parentPath = segments.length > 1 ? canonicalPath(segments.slice(0, -1)) : undefined;
    if (parentPath !== undefined && !this.nodes.has(parentPath)) {
      fail("MMS_PARENT_NOT_FOUND", `Parent scope node does not exist: ${parentPath}.`, { path, parentPath });
    }
    const version = input.version ?? this.currentVersion + 1;
    const node: MemoryScopeNode = {
      path,
      kind: last.kind,
      segments,
      ...(parentPath !== undefined ? { parentPath } : {}),
      scopeRef: buildScopeRef(path, segments, last.kind),
      createdAt: input.createdAt ?? this.now(),
      version,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
    };
    this.nodes.set(path, node);
    this.insertionOrder.push(path);
    if (parentPath !== undefined) {
      const siblings = this.childIndex.get(parentPath) ?? [];
      siblings.push(path);
      this.childIndex.set(parentPath, siblings);
    }
    this.currentVersion = Math.max(this.currentVersion, version);
    return node;
  }

  getNode(path: string): MemoryScopeNode | undefined {
    return this.nodes.get(canonicalPath(parsePath(path)));
  }

  requireNode(path: string): MemoryScopeNode {
    const node = this.getNode(path);
    if (node === undefined) {
      fail("MMS_NODE_NOT_FOUND", `Scope node not found: ${path}.`, { path });
    }
    return node;
  }

  has(path: string): boolean {
    return this.nodes.has(canonicalPath(parsePath(path)));
  }

  listNodes(): readonly MemoryScopeNode[] {
    return this.insertionOrder.map((path) => this.nodes.get(path)!);
  }

  children(path: string): readonly MemoryScopeNode[] {
    const key = canonicalPath(parsePath(path));
    return (this.childIndex.get(key) ?? []).map((child) => this.nodes.get(child)!);
  }

  descendants(path: string): readonly MemoryScopeNode[] {
    const root = this.requireNode(path);
    const prefix = `${root.path}/`;
    return this.insertionOrder
      .filter((candidate) => candidate.startsWith(prefix))
      .map((candidate) => this.nodes.get(candidate)!);
  }

  subtree(path: string): readonly MemoryScopeNode[] {
    return [this.requireNode(path), ...this.descendants(path)];
  }

  ancestors(path: string): readonly MemoryScopeNode[] {
    const node = this.requireNode(path);
    const chain: MemoryScopeNode[] = [];
    let current = node.parentPath;
    while (current !== undefined) {
      const parent = this.nodes.get(current);
      if (parent === undefined) {
        break;
      }
      chain.push(parent);
      current = parent.parentPath;
    }
    return chain;
  }

  scopeRefFor(path: string): OmegaMemoryScopeRef {
    return this.requireNode(path).scopeRef;
  }
}

/** Parse + validate a node path into its ordered segments (throws {@link ManagedMemoryError} on any defect). */
function parsePath(raw: string): readonly MemoryScopeSegment[] {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length === 0) {
    fail("MMS_INVALID_PATH", "Scope node path is required.");
  }
  const parts = trimmed.split("/");
  const segments: MemoryScopeSegment[] = [];
  let previousRank = -1;
  for (const part of parts) {
    const colon = part.indexOf(":");
    if (colon <= 0 || colon === part.length - 1) {
      fail("MMS_INVALID_PATH", `Scope path segment must be "kind:id": ${part}.`, { path: trimmed, segment: part });
    }
    const rawKind = part.slice(0, colon).trim();
    const id = part.slice(colon + 1).trim();
    const kind = (KIND_ALIASES[rawKind] ?? rawKind) as MemoryScopeNodeKind;
    if (!MEMORY_SCOPE_NODE_KINDS.includes(kind)) {
      fail("MMS_INVALID_PATH", `Unknown scope node kind "${rawKind}"; expected one of ${MEMORY_SCOPE_NODE_KINDS.join(", ")} (or alias ${Object.keys(KIND_ALIASES).join(", ")}).`, {
        path: trimmed,
        kind: rawKind
      });
    }
    if (id.length === 0 || id.includes(":") || id.includes("/")) {
      fail("MMS_INVALID_PATH", `Scope path segment id is invalid: ${part}.`, { path: trimmed, segment: part });
    }
    const rank = MEMORY_SCOPE_NODE_RANK[kind];
    if (rank <= previousRank) {
      fail("MMS_INVALID_HIERARCHY", `Scope node kind "${kind}" must rank deeper than its parent in ${trimmed}.`, {
        path: trimmed,
        kind
      });
    }
    previousRank = rank;
    segments.push({ kind, id });
  }
  return segments;
}

function canonicalPath(segments: readonly MemoryScopeSegment[]): string {
  return segments.map((segment) => `${segment.kind}:${segment.id}`).join("/");
}

/**
 * Build the scope ref for a node: `id` is the canonical path (the exact-match key reads use) and the
 * hierarchy is mirrored into identity fields for cross-referencing and admin display. Because reads
 * match on `scope.id`, the identity fields never widen visibility.
 */
function buildScopeRef(path: string, segments: readonly MemoryScopeSegment[], kind: MemoryScopeNodeKind): OmegaMemoryScopeRef {
  const byKind = new Map<MemoryScopeNodeKind, string>();
  for (const segment of segments) {
    byKind.set(segment.kind, segment.id);
  }
  const orgId = byKind.get("org");
  const teamId = byKind.get("team");
  const memberId = byKind.get("member");
  const agentId = byKind.get("agent");
  const taskId = byKind.get("task");
  return createMemoryScopeRef({
    id: path,
    scope: KIND_TO_SCOPE[kind],
    ...(orgId !== undefined ? { orgId } : {}),
    ...(teamId !== undefined ? { workspaceId: teamId } : {}),
    ...(memberId !== undefined ? { userId: memberId } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(taskId !== undefined ? { sessionId: taskId } : {})
  });
}
