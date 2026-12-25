import {
  OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
  workflowRunApprovalRequests,
  workflowRunRecord,
  type AgentWorkflow,
  type AgentWorkflowRunInput,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type OmegaRuntimeAdapterManifest,
  type WorkflowApprovalRequest,
  type WorkflowRunCreate,
  type WorkflowRunRecord,
  type WorkflowRunStore
} from "@omega/core";

/**
 * An answer to an approval a graph run waits at. It is never read from a job request's metadata: it
 * comes only through the provider's approval call (`provider.approve` in process, or `POST /approvals`
 * with the provider's bearer token), which names the approver and records the decision.
 */
export interface OmegaGraphWorkflowApprovalDecision {
  /** The approval answered: the approval step's `approvalId` (its node id when it has none). */
  readonly approvalId: string;
  /** `true` to approve, `false` to reject; a rejection is applied and recorded the same way. */
  readonly approved: boolean;
  /** Who decided. Required, and recorded as given (not authenticated) on the decision, the approval step and the resumed run. */
  readonly approver: string;
  /** Why, copied to the approval step's output and the recorded decision. */
  readonly reason?: string;
  /** The invocation that returned the waiting run. Give it, or `conversationId` for the conversation's newest run. */
  readonly invocationId?: string;
  /** The conversation whose newest run is answered, when `invocationId` is not given. */
  readonly conversationId?: string;
  /** The checkpoint the run waits at. When given it must be the run's current waiting checkpoint. */
  readonly checkpointId?: string;
}

/** A recorded decision: what was decided, by whom and when, and the wait it answers. */
export interface OmegaGraphWorkflowApproval {
  readonly approvalId: string;
  readonly approved: boolean;
  readonly approver: string;
  readonly reason?: string;
  /** The approval step's node id. */
  readonly nodeId: string;
  readonly checkpointId: string;
  /** The waiting run's id. */
  readonly runId: string;
  /** The invocation that returned the waiting run. */
  readonly invocationId: string;
  /** When the decision was recorded (ISO-8601). */
  readonly decidedAt: string;
}

/** How `submitOmegaGraphWorkflowApproval` reaches the provider: its bearer token, and an optional `fetch` and time limit. */
export interface OmegaGraphWorkflowApprovalSubmitOptions {
  /** The provider's `headers` (its bearer token). */
  readonly headers: Readonly<Record<string, string>>;
  /** The `fetch` that sends the request. Default `globalThis.fetch`. */
  readonly fetch?: typeof fetch;
  /** How long the request may take, in milliseconds. Default `30000`. */
  readonly timeoutMs?: number;
}

const MAX_APPROVER_LENGTH = 256;

/** Check a decision's shape. Throws a message that names the field. */
export function parseGraphWorkflowApprovalDecision(value: unknown): OmegaGraphWorkflowApprovalDecision {
  if (!isJsonObject(value)) {
    throw new Error("Approval decision must be an object with approvalId, approved, approver and invocationId or conversationId.");
  }
  const text = (key: string, required: boolean): string | undefined => {
    const field = value[key];
    if (field === undefined && !required) return undefined;
    if (typeof field !== "string" || field.trim() === "") {
      throw new Error(`Approval decision ${key} must be a non-empty string.`);
    }
    return field.trim();
  };
  const approvalId = text("approvalId", true)!;
  if (typeof value.approved !== "boolean") {
    throw new Error("Approval decision approved must be true or false.");
  }
  const approver = text("approver", true)!;
  if (approver.length > MAX_APPROVER_LENGTH) {
    throw new Error(`Approval decision approver must be at most ${MAX_APPROVER_LENGTH} characters.`);
  }
  const reason = value.reason === undefined ? undefined : typeof value.reason === "string" ? value.reason : undefined;
  if (value.reason !== undefined && reason === undefined) {
    throw new Error("Approval decision reason must be a string.");
  }
  const invocationId = text("invocationId", false);
  const conversationId = text("conversationId", false);
  if (invocationId === undefined && conversationId === undefined) {
    throw new Error("Approval decision must name the waiting run by invocationId or conversationId.");
  }
  const checkpointId = text("checkpointId", false);
  return {
    approvalId,
    approved: value.approved,
    approver,
    ...(reason !== undefined ? { reason } : {}),
    ...(invocationId !== undefined ? { invocationId } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(checkpointId !== undefined ? { checkpointId } : {})
  };
}

/** The approvals a waiting run waits for at its current waiting checkpoint (empty when it waits for none). */
export function pendingGraphWorkflowApprovals(
  workflow: AgentWorkflow,
  input: AgentWorkflowRunInput,
  run: AgentWorkflowRunOutput
): readonly WorkflowApprovalRequest[] {
  return run.status === "waiting" ? workflowRunApprovalRequests(workflowRunRecord({ workflow, input, run })) : [];
}

/**
 * The first `metadata.workflowResumes` entry that names an approval step and no wait step, as
 * `{ key, step }`. A key names a step by its node id or `approvalId` (a wait step by its node id or
 * `resumeKey`), and a step in a child graph the way core scopes the bags: inside a `workflow` step as
 * `<step>/<name>`, inside item `<i>` of a `map` step as `<step>[<i>]/<name>`, at any depth.
 * `workflowResumes` answers wait steps only, so such an entry would answer nothing while the caller
 * believes it approved: the request is refused instead.
 */
export function approvalStepNamedByWorkflowResumes(
  workflow: AgentWorkflow,
  metadata: JsonObject | undefined
): { readonly key: string; readonly step: string } | undefined {
  const resumes = metadata?.workflowResumes;
  if (!isJsonObject(resumes)) {
    return undefined;
  }
  for (const key of Object.keys(resumes)) {
    const named = stepsNamedBy(workflow, key, "", 0);
    if (named.approvalStep !== undefined && !named.waitStep) {
      return { key, step: named.approvalStep };
    }
  }
  return undefined;
}

/** What `key` names in `graph` and, through the scope prefixes core strips, in its child graphs. */
function stepsNamedBy(graph: AgentWorkflow, key: string, scope: string, depth: number): { approvalStep?: string; waitStep: boolean } {
  let approvalStep: string | undefined;
  let waitStep = false;
  for (const node of graph.nodes) {
    const config = isJsonObject(node.config) ? node.config : {};
    if (node.kind === "approval" && (key === node.id || key === configName(config.approvalId))) {
      approvalStep ??= `${scope}${node.id}`;
    } else if (node.kind === "wait" && (key === node.id || key === configName(config.resumeKey))) {
      waitStep = true;
    } else if ((node.kind === "workflow" || node.kind === "map") && depth < 16 && isJsonObject(config.workflow) && Array.isArray(config.workflow.nodes)) {
      const prefix = node.kind === "workflow" ? `${node.id}/` : mapItemScope(node.id, key);
      if (prefix !== undefined && key.startsWith(prefix)) {
        const inner = stepsNamedBy(config.workflow as unknown as AgentWorkflow, key.slice(prefix.length), `${scope}${prefix}`, depth + 1);
        approvalStep ??= inner.approvalStep;
        waitStep ||= inner.waitStep;
      }
    }
  }
  return { ...(approvalStep !== undefined ? { approvalStep } : {}), waitStep };
}

/** An `approvalId` or `resumeKey` as core reads it: a string, trimmed, and absent when blank. */
function configName(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** The scope `<step>[<i>]/` core gives item `i` of map step `stepId`, when `key` starts with one. */
function mapItemScope(stepId: string, key: string): string | undefined {
  const index = key.startsWith(`${stepId}[`) ? /^(0|[1-9]\d*)\]\//.exec(key.slice(stepId.length + 1)) : null;
  return index === null ? undefined : `${stepId}[${index[1]}]/`;
}

/** The `workflowApprovals` bag the runner reads, built only from recorded decisions. */
export function graphWorkflowApprovalsBag(approvals: readonly OmegaGraphWorkflowApproval[]): JsonObject {
  return Object.fromEntries(approvals.map((approval) => [approval.approvalId, {
    approved: approval.approved,
    approvedBy: approval.approver,
    ...(approval.reason !== undefined ? { reason: approval.reason } : {})
  }]));
}

export function graphWorkflowApprovalToJson(approval: OmegaGraphWorkflowApproval): JsonObject {
  return { ...approval } as unknown as JsonObject;
}

/**
 * Recorded decisions, by checkpoint, until the resume that applies them. With a `workflowStore` the
 * store is the only record: a decision is written on the waiting run's record
 * (`metadata.approvalDecisions`) inside one conditional save, and a resume reads it back from there.
 * So `record` resolves only once the store keeps the decision; a write that fails, or a store with no
 * record of the run, rejects and leaves nothing for a resume to apply. A provider started after a crash
 * applies the decisions the store kept. Without a store the decisions are kept in memory.
 */
export class GraphWorkflowApprovalLedger {
  private readonly byCheckpoint = new Map<string, Map<string, OmegaGraphWorkflowApproval>>();

  constructor(private readonly store: WorkflowRunStore | undefined) {}

  async record(
    approval: OmegaGraphWorkflowApproval,
    refuse?: (current: WorkflowRunRecord) => string | undefined,
    refusal?: (holder: string) => string
  ): Promise<void> {
    if (this.store === undefined) {
      const decisions = this.byCheckpoint.get(approval.checkpointId) ?? new Map<string, OmegaGraphWorkflowApproval>();
      decisions.set(approval.approvalId, approval);
      this.byCheckpoint.set(approval.checkpointId, decisions);
      return;
    }
    // Merged from the record read inside the save, so two decisions recorded at once are both kept.
    let refusedBy: string | undefined;
    const build = (current: WorkflowRunRecord | undefined): WorkflowRunCreate | undefined => {
      refusedBy = undefined;
      if (current === undefined) {
        return undefined;
      }
      refusedBy = refuse?.(current);
      if (refusedBy !== undefined) {
        return undefined;
      }
      const decisions = new Map(recordedDecisions(current, approval.checkpointId)
        .map((stored): [string, OmegaGraphWorkflowApproval] => [stored.approvalId, stored]));
      decisions.set(approval.approvalId, approval);
      return {
        workflow: current.workflow,
        input: current.input,
        run: current.run,
        streamEvents: current.streamEvents,
        metadata: { ...(current.metadata ?? {}), approvalDecisions: [...decisions.values()].map(graphWorkflowApprovalToJson) },
        createdAt: current.createdAt
      };
    };
    const saved = this.store.saveIf !== undefined
      ? await this.store.saveIf(approval.runId, build)
      : await saveWithoutSaveIf(this.store, approval.runId, build);
    if (saved === undefined && refusedBy !== undefined) {
      throw new Error(refusal?.(refusedBy) ?? `Checkpoint ${approval.checkpointId} is being resumed by invocation ${refusedBy}.`);
    }
    if (saved === undefined) {
      throw new Error(`Approval ${approval.approvalId} was not recorded: the workflow store has no record of run ${approval.runId}.`);
    }
  }

  /** The decisions recorded for this checkpoint of this run, in the order they were recorded. */
  async decisionsFor(checkpointId: string, runId: string): Promise<OmegaGraphWorkflowApproval[]> {
    if (this.store === undefined) {
      return [...(this.byCheckpoint.get(checkpointId)?.values() ?? [])];
    }
    const current = await this.store.get(runId);
    return current === undefined ? [] : recordedDecisions(current, checkpointId);
  }

  /** Forget a checkpoint's in-memory decisions once a resume has applied them. */
  applied(checkpointId: string): void {
    this.byCheckpoint.delete(checkpointId);
  }
}

/** The decisions a stored run records for one checkpoint, in the order they were recorded. */
function recordedDecisions(record: WorkflowRunRecord, checkpointId: string): OmegaGraphWorkflowApproval[] {
  const stored = record.metadata?.approvalDecisions;
  return Array.isArray(stored)
    ? (stored as unknown[]).filter(isRecordedApproval).filter((approval) => approval.checkpointId === checkpointId)
    : [];
}

/** A store's read-then-save for a store without `saveIf` (not atomic; core documents the same fallback). */
async function saveWithoutSaveIf(
  store: WorkflowRunStore,
  id: string,
  build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined
): Promise<WorkflowRunRecord | undefined> {
  const next = build(await store.get(id));
  return next === undefined ? undefined : store.save(next);
}

/**
 * Send a decision to a graph provider in another process: `POST /approvals` next to the manifest's
 * endpoint, with the provider's bearer token. Resolves with the recorded decision; throws with the
 * provider's reason when it refuses.
 */
export async function submitOmegaGraphWorkflowApproval(
  manifest: OmegaRuntimeAdapterManifest,
  decision: OmegaGraphWorkflowApprovalDecision,
  options: OmegaGraphWorkflowApprovalSubmitOptions
): Promise<OmegaGraphWorkflowApproval> {
  if (manifest.endpoint === undefined) {
    throw new Error(`Runtime adapter ${manifest.id} has no endpoint, so it has no approvals route.`);
  }
  const fetcher = localOnlyFetch(options.fetch ?? globalThis.fetch, "A remote runtime");
  const response = await fetcher(new URL("approvals", manifest.endpoint), {
    method: "POST",
    headers: { ...options.headers, "content-type": "application/json" },
    body: JSON.stringify({ protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL, adapterId: manifest.id, approval: decision }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000)
  });
  const body = await response.json().catch(() => undefined) as { approval?: unknown; output?: unknown } | undefined;
  if (!response.ok || !isRecordedApproval(body?.approval)) {
    throw new Error(`Graph workflow approval was refused (HTTP ${response.status}): ${typeof body?.output === "string" ? body.output : "no reason given"}`);
  }
  return body.approval;
}

function isRecordedApproval(value: unknown): value is OmegaGraphWorkflowApproval {
  return isJsonObject(value) &&
    typeof value.approvalId === "string" &&
    typeof value.approved === "boolean" &&
    typeof value.approver === "string" &&
    typeof value.checkpointId === "string" &&
    typeof value.runId === "string" &&
    typeof value.decidedAt === "string";
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// At the end so that no line above it moves (the docs cite this file by line number).
import { localOnlyFetch } from "@omega/core";
