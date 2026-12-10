// Watching a verified task tree as it runs: one concern. `StudioTreeWatch.run` calls core's runVerifiedTaskTree
// with the caller's options and only observes: it adds an `onEvent` (the caller's still gets every event) and
// wraps the solve, certify, decompose and reorganize ports to see each task object and certificate. Each core
// event becomes one StudioTreeEvent, sent at once: the event's task as core reports it (parentId, depth, status,
// verdict, attempt), the certificate's evidence and the output it checked, and every other task that changed since
// the previous event without an event of its own (children a decomposition planned, tasks a discovery pruned or
// revised). Studio adds `solve` (an attempt started) and `end` (the tree returned or stopped). A cancelled run's
// signal stops the tree at its next solve, certify or decompose (a port call already running is not interrupted).
// Text is never cut here: Studio replaces a manifest env value only where it appears whole, so evidence or an output
// too long for an event is left out of it (`evidenceLeftOut` gives the evidence's length); the tree step's output
// keeps both whole.

import {
  runVerifiedTaskTree,
  type CertifyResult, type TaskNode, type TreeEvent, type TreeResult, type VerifiedTaskTreeOptions
} from "@omega/core";
import {
  isJsonValue, STUDIO_TREE_PROTOCOL,
  type JsonValue, type StudioTreeEvent, type StudioTreeNodeSnapshot, type StudioTreeNodeStatus, type StudioTreeVerdict
} from "@omega/studio-protocol";

/** Evidence longer than this is left out of its event, never cut (the step output keeps each task's last evidence whole). */
export const STUDIO_TREE_MAX_EVIDENCE = 8_000;
/** A certified output larger than this (as JSON) is left out of its event. */
export const STUDIO_TREE_MAX_EVENT_OUTPUT = 64 * 1024;
const CERTIFY_KINDS = new Set(["certify", "compose_certify", "recall_rejected"]);

export interface StudioTreeWatchOptions {
  /** Receives each event as it happens (in a run: `emitStudioCustom`). */
  readonly emit: (event: StudioTreeEvent) => void;
  /** Names each tree execution (`<prefix>:1`, `<prefix>:2`, ...). */
  readonly prefix: string;
  readonly signal?: AbortSignal | undefined;
}

/** What the watch saw of one tree execution: its id and each task's last certificate. */
export interface StudioWatchedTree {
  readonly tree: string;
  readonly certificates: ReadonlyMap<string, CertifyResult>;
}

export class StudioTreeWatch {
  private executions = 0;
  private readonly watched = new WeakMap<TreeResult, StudioWatchedTree>();

  constructor(private readonly options: StudioTreeWatchOptions) {}

  /** What this watch saw of the execution that returned `result` (undefined for a tree it did not run). */
  seen(result: TreeResult): StudioWatchedTree | undefined {
    return this.watched.get(result);
  }

  async run(goal: string, options: VerifiedTaskTreeOptions): Promise<TreeResult> {
    this.executions += 1;
    const tree = `${this.options.prefix}:${this.executions}`;
    const execution = new TreeExecution(tree, this.options);
    let result: TreeResult;
    try { result = await runVerifiedTaskTree(goal, execution.wrap(options)); }
    catch (error) {
      execution.end(false, `the tree stopped: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
    execution.end(result.verified, result.reason ?? null);
    this.watched.set(result, { tree, certificates: execution.certificates });
    return result;
  }
}

class TreeExecution {
  readonly certificates = new Map<string, CertifyResult>();
  private readonly live = new Map<string, TaskNode>();
  private readonly sent = new Map<string, string>();
  private seq = 0;

  constructor(private readonly tree: string, private readonly options: StudioTreeWatchOptions) {}

  wrap(options: VerifiedTaskTreeOptions): VerifiedTaskTreeOptions {
    const see = (node: TaskNode) => { this.stopIfCancelled(); this.live.set(node.id, node); return node; };
    return {
      ...options,
      // Core's node fields (TreeEvent) are on only for a run with an identity; a Studio tree always has one.
      ...(options.runId === undefined && options.treeId === undefined ? { runId: `studio:${this.tree}` } : {}),
      onEvent: (event) => {
        this.fromCore(event);
        options.onEvent?.(event);
      },
      solve: (node, context) => {
        see(node);
        this.send("solve", snapshot(node), context.feedback === undefined ? null : "again, with the last certificate's evidence");
        return options.solve(node, context);
      },
      certify: async (node, context) => {
        see(node);
        const certificate = await options.certify(node, context);
        this.certificates.set(node.id, certificate);
        return certificate;
      },
      decompose: (node, context) => options.decompose(see(node), context),
      reorganize: async (input) => {
        await options.reorganize?.(input);
        for (const node of input.nodes) this.live.set(node.id, node);
      }
    };
  }

  end(verified: boolean, reason: string | null): void {
    this.send("end", null, null, { verified, reason });
  }

  private fromCore(event: TreeEvent): void {
    const node = this.live.get(event.nodeId);
    const own: StudioTreeNodeSnapshot = {
      id: event.nodeId,
      parentId: event.parentId ?? node?.parentId ?? null,
      depth: event.depth ?? node?.depth ?? 0,
      goal: event.goal ?? node?.goal ?? "",
      status: (event.status ?? node?.status ?? "pending") as StudioTreeNodeStatus,
      attempts: event.attempt ?? node?.attempts ?? 0,
      assignee: node?.assignee ?? null
    };
    const certified = CERTIFY_KINDS.has(event.kind) && event.verdict !== undefined;
    this.send(event.kind, own, event.detail ?? null, certified ? {
      verdict: event.verdict as StudioTreeVerdict,
      ...boundedEvidence(node?.evidence ?? this.certificates.get(event.nodeId)?.evidence ?? null),
      certificateKind: node?.certificateKind ?? this.certificates.get(event.nodeId)?.certificateKind ?? null,
      output: node?.output
    } : {});
  }

  private send(kind: string, node: StudioTreeNodeSnapshot | null, detail: string | null, extra: {
    readonly verdict?: StudioTreeVerdict; readonly evidence?: string | null; readonly evidenceLeftOut?: number;
    readonly certificateKind?: string | null; readonly output?: unknown; readonly verified?: boolean; readonly reason?: string | null;
  } = {}): void {
    if (node !== null) this.sent.set(node.id, keyOf(node));
    const changes: StudioTreeNodeSnapshot[] = [];
    for (const live of this.live.values()) {
      if (live.id === node?.id) continue;
      const seen = snapshot(live);
      const key = keyOf(seen);
      if (this.sent.get(live.id) === key) continue;
      this.sent.set(live.id, key);
      changes.push(seen);
    }
    this.seq += 1;
    const output = extra.output === undefined ? undefined : boundedOutput(extra.output);
    const event: StudioTreeEvent = {
      protocol: STUDIO_TREE_PROTOCOL, seq: this.seq, tree: this.tree, kind, node, detail,
      verdict: extra.verdict ?? null, evidence: extra.evidence ?? null,
      ...(extra.evidenceLeftOut === undefined ? {} : { evidenceLeftOut: extra.evidenceLeftOut }),
      certificateKind: extra.certificateKind ?? null,
      ...(output === undefined ? {} : { output }),
      changes,
      ...(extra.verified === undefined ? {} : { verified: extra.verified, reason: extra.reason ?? null })
    };
    // A broken sink must never change what the tree decides.
    try { this.options.emit(event); } catch { /* ignored */ }
  }

  private stopIfCancelled(): void {
    const signal = this.options.signal;
    if (signal?.aborted !== true) return;
    throw signal.reason instanceof Error ? signal.reason : new Error("The run was cancelled.");
  }
}

function snapshot(node: TaskNode): StudioTreeNodeSnapshot {
  return {
    id: node.id, parentId: node.parentId ?? null, depth: node.depth, goal: node.goal, status: node.status,
    attempts: node.attempts, assignee: node.assignee ?? null
  };
}

const keyOf = (node: StudioTreeNodeSnapshot) => JSON.stringify([node.parentId, node.depth, node.goal, node.status, node.attempts, node.assignee]);

/**
 * Evidence up to the limit, whole; longer evidence left out with its length. Never a slice: a manifest env value
 * crossing a cut would go out as its first characters, which Studio's redaction (whole values only) cannot see.
 */
function boundedEvidence(text: string | null): { readonly evidence: string | null; readonly evidenceLeftOut?: number } {
  return text === null || text.length <= STUDIO_TREE_MAX_EVIDENCE ? { evidence: text } : { evidence: null, evidenceLeftOut: text.length };
}

function boundedOutput(value: unknown): JsonValue | undefined {
  if (!isJsonValue(value)) return undefined;
  return JSON.stringify(value).length <= STUDIO_TREE_MAX_EVENT_OUTPUT ? value : undefined;
}
