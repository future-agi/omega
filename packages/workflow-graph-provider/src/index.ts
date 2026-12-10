import {
  AgentWorkflowRunner,
  InMemoryTraceSink,
  InMemoryWorkflowRunStore,
  OmegaRuntime,
  agentWorkflowStreamEventToJson,
  createOmegaNativeRuntimeSessionRecord,
  createOmegaRuntimeAdapterInvocationRecord,
  evaluateRuntimeSessionCommunication,
  workflowRunStoreToolJournal,
  type AgentSpec,
  type AgentWorkflowCheckpoint,
  type AgentWorkflow,
  type AgentWorkflowRunInput,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStepResult,
  type AgentWorkflowStreamEvent,
  type ContentPart,
  type JsonObject,
  type JsonValue,
  type OmegaNativeRuntimeSessionRecord,
  type OmegaRuntimeAdapterInvocationStatus,
  type OmegaRuntimeAdapterManifest,
  type RuntimeJournalOptions,
  type RuntimeSessionCommunicationEvalResult,
  type TraceEvent,
  type WorkflowRunRecord,
  type WorkflowRunStore
} from "@omega/core";
import {
  createOmegaLocalWorkflowRuntimeAdapterConfig,
  createOmegaLocalWorkflowRuntimeManifest,
  startOmegaLocalWorkflowRuntimeProvider,
  type OmegaLocalWorkflowRuntimeApprovalHandler,
  type OmegaLocalWorkflowRuntimeHandler,
  type OmegaLocalWorkflowRuntimeInvocationRequest,
  type OmegaLocalWorkflowRuntimeInvocationResponse,
  type OmegaLocalWorkflowRuntimeProvider,
  type OmegaLocalWorkflowRuntimeProviderConfig,
  type OmegaLocalWorkflowRuntimeSmokeResult
} from "@omega/workflow-local-provider";
import {
  runOmegaWorkflowRuntimeAdapterConformance,
  runOmegaWorkflowRuntimeProviderConformanceKit
} from "@omega/workflow-runtime-adapter";
import type {
  OmegaWorkflowRuntimeAdapterConformanceDispatchOptions,
  OmegaWorkflowRuntimeAdapterConformanceResumeOptions,
  OmegaWorkflowRuntimeAdapterConformanceResumeSource,
  OmegaWorkflowRuntimeProviderConformanceKitOptions,
  OmegaWorkflowRuntimeProviderConformanceKitResult
} from "@omega/workflow-runtime-adapter";
import {
  GraphWorkflowApprovalLedger,
  approvalStepNamedByWorkflowResumes,
  graphWorkflowApprovalToJson,
  graphWorkflowApprovalsBag,
  parseGraphWorkflowApprovalDecision,
  pendingGraphWorkflowApprovals,
  type OmegaGraphWorkflowApproval,
  type OmegaGraphWorkflowApprovalDecision
} from "./approvals.js";
import { GraphCheckpointOperations } from "./checkpoint-operations.js";
import {
  graphCheckpointReservedBy,
  type GraphCheckpointReservationTakeover,
  releaseGraphCheckpointReservation,
  reserveGraphCheckpoint
} from "./checkpoint-reservations.js";

export { submitOmegaGraphWorkflowApproval } from "./approvals.js";
export { releaseOmegaGraphWorkflowCheckpointReservation } from "./checkpoint-reservations.js";
export type {
  OmegaGraphWorkflowApproval,
  OmegaGraphWorkflowApprovalDecision,
  OmegaGraphWorkflowApprovalSubmitOptions
} from "./approvals.js";

export type OmegaGraphWorkflowRuntimeFactory = () => OmegaRuntime;
export type OmegaGraphWorkflowRuntimeEventHandler = (
  event: AgentWorkflowStreamEvent,
  request: OmegaLocalWorkflowRuntimeInvocationRequest
) => Promise<void> | void;

export interface OmegaGraphWorkflowRuntimeProviderConfig
  extends Omit<OmegaLocalWorkflowRuntimeProviderConfig, "handler" | "metadata" | "approvalHandler"> {
  readonly workflow: AgentWorkflow;
  readonly agents?: readonly AgentSpec[];
  readonly runtime?: OmegaRuntime;
  readonly runtimeFactory?: OmegaGraphWorkflowRuntimeFactory;
  readonly maxSupersteps?: number;
  readonly workflowStore?: WorkflowRunStore;
  /**
   * Opt-in expiry for a checkpoint reservation, in milliseconds. A reservation held by another boot
   * (a different provider process or restart) and older than this is taken over by the next resume;
   * the takeover is recorded on the reservation (`tookOver`, the old holder) and in the resume
   * response's `metadata.checkpointReservationTakeover`. A reservation held by the current boot does
   * not expire by age. A takeover re-runs the steps after the checkpoint: a tool call in an agent step
   * or a tool node is replayed from the tool journal when one is set (the graph provider keeps one beside a file run
   * store), and runs again without one.
   * A finite number greater than 0, or a `TypeError` at construction. Default: unset, so nothing
   * expires by age and a reservation left by a process on another host waits for
   * `releaseOmegaGraphWorkflowCheckpointReservation`. Recommended when set: 24 hours (`86_400_000`),
   * longer than any resume you expect to run, so a slow live resume is not taken over.
   */
  readonly checkpointReservationMaxAgeMs?: number;
  /**
   * Resume a waiting run under a workflow that differs from the one its checkpoint was written under. Default: off, so a
   * resume after the workflow changed fails ("The workflow graph changed since this checkpoint was written") and the
   * checkpoint stays resumable. Set `true` once the change is safe for the steps that already finished: they are not
   * re-run and keep the outputs of the old definition. `true`, `false` or unset, or a `TypeError` at construction.
   */
  readonly allowGraphChange?: boolean;
  /**
   * Resume a waiting run whose checkpoint was written before graph fingerprints (it has no `graphFingerprint`). Default:
   * off, so such a resume fails ("This workflow checkpoint has no graph fingerprint") and the checkpoint stays resumable.
   * Set `true` to accept it unchecked; each such resume logs one warning. `true`, `false` or unset, or a `TypeError` at
   * construction.
   */
  readonly allowUnfingerprintedCheckpoint?: boolean;
  /**
   * The tool journal for `tool` nodes, so a resume does not repeat an effect that already ran. Defaults to the runtime's own `journal`, then the
   * process default (`setDefaultToolJournal`), then a file beside a `FileWorkflowRunStore`; `false` turns it off.
   */
  readonly journal?: RuntimeJournalOptions | false;
  readonly onEvent?: OmegaGraphWorkflowRuntimeEventHandler;
  readonly metadata?: JsonObject;
}

export interface OmegaGraphWorkflowRuntimeProvider extends OmegaLocalWorkflowRuntimeProvider {
  readonly workflow: AgentWorkflow;
  /** `POST` here, with the provider's bearer token, to record an approval decision from another process. */
  readonly approvalsUrl: string;
  /**
   * Record an approval decision for a waiting run, in process. The next `workflow_resume` of that
   * checkpoint applies it. Throws when the run is unknown, not waiting for that approval, or its wait
   * was already resumed.
   */
  approve(decision: OmegaGraphWorkflowApprovalDecision): Promise<OmegaGraphWorkflowApproval>;
}

/** The graph provider's invocation handler, with its approval call for a local provider of your own. */
export interface OmegaGraphWorkflowRuntimeHandler extends OmegaLocalWorkflowRuntimeHandler {
  /** Record an approval decision, as `provider.approve` does. */
  approve(decision: OmegaGraphWorkflowApprovalDecision): Promise<OmegaGraphWorkflowApproval>;
  /** Pass it as the local provider's `approvalHandler`, so `POST /approvals` records decisions. */
  readonly approvalHandler: OmegaLocalWorkflowRuntimeApprovalHandler;
}

/** A decision a resume smoke or kit records, through `approve`, before it sends `workflow_resume`. */
export type OmegaGraphWorkflowRuntimeResumeApproval = Pick<
  OmegaGraphWorkflowApprovalDecision,
  "approvalId" | "approved" | "approver" | "reason"
>;

export interface OmegaGraphWorkflowRuntimeSmokeResult extends OmegaLocalWorkflowRuntimeSmokeResult {
  readonly resume?: unknown;
  readonly resumePoll?: unknown;
}

export interface OmegaGraphWorkflowRuntimeSessionCommunicationSmokeResult extends OmegaGraphWorkflowRuntimeSmokeResult {
  readonly nativeRuntimeSession: unknown;
  readonly communicationEval: RuntimeSessionCommunicationEvalResult;
  readonly workflowEvalResult: RuntimeSessionCommunicationEvalResult["workflowEvalResult"];
}

export interface OmegaGraphWorkflowRuntimeResumeSmokeOptions extends OmegaGraphWorkflowRuntimeProviderConfig {
  readonly input?: string | readonly ContentPart[];
  readonly resumeInput?: string | readonly ContentPart[];
  readonly conversationId?: string;
  readonly resumeMetadata?: JsonObject;
  /**
   * Decisions recorded through the provider's `approve` after the run waits and before the resume is
   * sent, each with its approver. Approval decisions in `resumeMetadata.workflowApprovals` are refused.
   */
  readonly resumeApprovals?: readonly OmegaGraphWorkflowRuntimeResumeApproval[];
}

export interface OmegaGraphWorkflowRuntimeSessionCommunicationSmokeOptions extends OmegaGraphWorkflowRuntimeProviderConfig {
  readonly input?: string | readonly ContentPart[];
  readonly conversationId?: string;
  readonly expectedEvidence?: readonly string[];
  readonly passThreshold?: number;
}

export interface OmegaGraphWorkflowRuntimeProviderKitOptions extends OmegaGraphWorkflowRuntimeResumeSmokeOptions {
  readonly checkedAt?: string;
  readonly expectedEvidence?: readonly string[];
  readonly releaseEvidence?: OmegaWorkflowRuntimeProviderConformanceKitOptions["releaseEvidence"];
  readonly proofReceipt?: OmegaWorkflowRuntimeProviderConformanceKitOptions["proofReceipt"];
  readonly forbiddenSubstrings?: readonly string[];
  readonly runtimeSessionCommunicationProof?: boolean;
  readonly runtimeSessionPassThreshold?: number;
}

export interface OmegaGraphWorkflowRuntimeProviderKitResult extends OmegaWorkflowRuntimeProviderConformanceKitResult {
  readonly nativeRuntimeSession?: OmegaNativeRuntimeSessionRecord;
  readonly communicationEval?: RuntimeSessionCommunicationEvalResult;
  readonly workflowEvalResult?: RuntimeSessionCommunicationEvalResult["workflowEvalResult"];
}

interface StoredGraphWorkflowRun {
  readonly invocationId: string;
  readonly conversationId?: string;
  readonly input: AgentWorkflowRunInput;
  readonly result: AgentWorkflowRunOutput;
  readonly events: readonly JsonObject[];
}

/** The run that answered a checkpoint. `runId` is absent while that resume is still executing. */
interface GraphCheckpointResumer {
  readonly runId?: string;
  readonly invocationId?: string;
}

const DEFAULT_GRAPH_PROVIDER_ID = "omega-graph-workflow-provider";
const DEFAULT_GRAPH_PROVIDER_NAME = "Omega graph workflow provider";
const DEFAULT_GRAPH_EVIDENCE_REF = "eval:omega-graph-workflow-provider-smoke";
const DEFAULT_GRAPH_ROLLBACK_REF = "rollback:omega-graph-workflow-provider";

export async function startOmegaGraphWorkflowRuntimeProvider(
  config: OmegaGraphWorkflowRuntimeProviderConfig
): Promise<OmegaGraphWorkflowRuntimeProvider> {
  const handler = createOmegaGraphWorkflowRuntimeHandler(config);
  const provider = await startOmegaLocalWorkflowRuntimeProvider({
    ...createOmegaGraphWorkflowRuntimeAdapterConfig(config),
    handler,
    approvalHandler: handler.approvalHandler
  });
  return {
    ...provider,
    workflow: config.workflow,
    approvalsUrl: new URL("approvals", provider.url).toString(),
    approve: handler.approve
  };
}

export function createOmegaGraphWorkflowRuntimeAdapterConfig(
  config: OmegaGraphWorkflowRuntimeProviderConfig
): OmegaLocalWorkflowRuntimeProviderConfig {
  return compact({
    id: config.id ?? DEFAULT_GRAPH_PROVIDER_ID,
    name: config.name ?? DEFAULT_GRAPH_PROVIDER_NAME,
    provider: config.provider ?? "workflow-graph-provider",
    port: config.port,
    token: config.token,
    allowedOrigins: config.allowedOrigins,
    maxRequestBytes: config.maxRequestBytes,
    version: config.version ?? "0.1.0",
    runtimeProtocols: config.runtimeProtocols,
    modalities: config.modalities,
    capabilities: config.capabilities,
    credentials: config.credentials,
    credentialLeasePolicy: config.credentialLeasePolicy,
    policyRefs: config.policyRefs ?? ["policy:workflow-runtime-adapter-promotion"],
    evidenceRefs: config.evidenceRefs ?? [DEFAULT_GRAPH_EVIDENCE_REF],
    tags: ["graph-workflow-provider", ...(config.tags ?? [])],
    rollbackRef: config.rollbackRef ?? DEFAULT_GRAPH_ROLLBACK_REF,
    metadata: compact({
      concreteProviderPackage: "@omega/workflow-graph-provider",
      packageBoundary: "AgentWorkflow graph execution maps into neutral Omega runtime-adapter receipts",
      workflowId: config.workflow.id,
      workflowName: config.workflow.name,
      nodeCount: config.workflow.nodes.length,
      edgeCount: config.workflow.edges.length,
      durableWorkflowStore: config.workflowStore !== undefined,
      ...(config.metadata ?? {})
    } as Record<string, unknown>) as JsonObject
  } as Record<string, unknown>) as unknown as OmegaLocalWorkflowRuntimeProviderConfig;
}

export function createOmegaGraphWorkflowRuntimeManifest(
  config: OmegaGraphWorkflowRuntimeProviderConfig,
  baseUrl?: string
): OmegaRuntimeAdapterManifest {
  return createOmegaLocalWorkflowRuntimeManifest(createOmegaGraphWorkflowRuntimeAdapterConfig(config), baseUrl);
}

function readAllowGraphChange(config: OmegaGraphWorkflowRuntimeProviderConfig): boolean | undefined {
  const value: unknown = Object.hasOwn(config, "allowGraphChange") ? config.allowGraphChange : undefined;
  return graphChangeSwitch("allowGraphChange", value);
}

function readAllowUnfingerprintedCheckpoint(config: OmegaGraphWorkflowRuntimeProviderConfig): boolean | undefined {
  const value: unknown = Object.hasOwn(config, "allowUnfingerprintedCheckpoint") ? config.allowUnfingerprintedCheckpoint : undefined;
  return graphChangeSwitch("allowUnfingerprintedCheckpoint", value);
}

function graphChangeSwitch(name: string, value: unknown): boolean | undefined {
  if (value !== undefined && value !== true && value !== false) {
    throw new TypeError(`createOmegaGraphWorkflowRuntimeHandler: ${name} must be true or false.`);
  }
  return value;
}

function readCheckpointReservationMaxAgeMs(config: OmegaGraphWorkflowRuntimeProviderConfig): number | undefined {
  if (!Object.hasOwn(config, "checkpointReservationMaxAgeMs")) {
    return undefined;
  }
  const value: unknown = config.checkpointReservationMaxAgeMs;
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`checkpointReservationMaxAgeMs must be a finite number of milliseconds greater than 0, got ${String(value)}.`);
  }
  return value;
}

/**
 * The provider's invocation handler: `workflow_run` executes the graph, `workflow_resume` continues a
 * waiting run from a checkpoint.
 *
 * A checkpoint is resumed at most once. Resuming it runs every step after it (the approved side
 * effects), so a second `workflow_resume` for a checkpoint that an earlier resume already continued -
 * whether named by id or found again through the conversation - returns a `failed` response
 * ("checkpoint <id> of run <run> was already resumed by run <run>") and runs and stores nothing. The
 * answered and in-flight checkpoints are recorded on the waiting run's stored record through `saveIf`,
 * so providers that share one store resume a checkpoint once. A reservation left by a process that
 * exited on this host is taken over. One left by a process on another host is freed with
 * `releaseOmegaGraphWorkflowCheckpointReservation`, or expires by age when `checkpointReservationMaxAgeMs`
 * is set (the current boot's own reservation never does). Resume the run that continued the checkpoint (its
 * newest waiting checkpoint) instead.
 *
 * Approval decisions are never taken from a request: any request whose `metadata` carries
 * `workflowApprovals` fails and runs nothing. A decision is recorded with its approver through the
 * handler's `approve` (or `approvalHandler`, which serves `POST /approvals`), and the next
 * `workflow_resume` of that checkpoint applies the recorded decisions.
 */
export function createOmegaGraphWorkflowRuntimeHandler(
  config: OmegaGraphWorkflowRuntimeProviderConfig
): OmegaGraphWorkflowRuntimeHandler {
  const reservationMaxAgeMs = readCheckpointReservationMaxAgeMs(config);
  const allowGraphChange = readAllowGraphChange(config);
  const allowUnfingerprintedCheckpoint = readAllowUnfingerprintedCheckpoint(config);
  // A tool node's journal: the one given, none for `false`, else a file beside a file run store. With none, the
  // runner uses the runtime's own `journal` or the process default, or warns once that tool calls re-run on resume.
  const runStoreJournal = config.journal === undefined ? workflowRunStoreToolJournal(config.workflowStore, `workflow-${config.workflow.id}`) : undefined;
  const runs = new Map<string, StoredGraphWorkflowRun>();
  const latestByConversation = new Map<string, string>();
  // Keyed by checkpoint id: ids are minted once per checkpoint, and a resumed run carries the
  // checkpoint it continued in its own history, so the id alone names "this wait was answered".
  const resumedCheckpoints = new Map<string, GraphCheckpointResumer>();
  const approvals = new GraphWorkflowApprovalLedger(config.workflowStore);
  const checkpointOperations = new GraphCheckpointOperations();
  const approve = async (value: OmegaGraphWorkflowApprovalDecision): Promise<OmegaGraphWorkflowApproval> => {
    const decision = parseGraphWorkflowApprovalDecision(value);
    const target = decision.invocationId !== undefined ? `invocation ${decision.invocationId}` : `conversation ${decision.conversationId}`;
    const previous = await resolvePreviousGraphRun(runs, latestByConversation, config.workflowStore, {
      previousInvocationId: decision.invocationId,
      conversationId: decision.conversationId
    });
    if (previous === undefined) {
      throw new Error(`No graph workflow run of ${target} is known to this provider.`);
    }
    const pending = pendingGraphWorkflowApprovals(config.workflow, previous.input, previous.result);
    const checkpointId = pending[0]?.checkpointId;
    if (checkpointId === undefined) {
      throw new Error(`Graph workflow run ${previous.result.id} of ${target} is ${previous.result.status} and waits for no approval.`);
    }
    if (decision.checkpointId !== undefined && decision.checkpointId !== checkpointId) {
      throw new Error(`Graph workflow run ${previous.result.id} waits at checkpoint ${checkpointId}, not ${decision.checkpointId}.`);
    }
    return checkpointOperations.run(checkpointId, async () => {
      // Keep the persisted lookup and approval commit in the same critical section as resume's
      // reservation/read: a successful write must not land on a checkpoint consumed during its await.
      const resumer = resumedCheckpoints.get(checkpointId) ?? await resolvePersistedCheckpointResumer(config.workflowStore, checkpointId);
      if (resumer !== undefined) {
        throw new Error(alreadyResumedCheckpointMessage(checkpointId, previous.result.id, resumer));
      }
      const waiting = pending.find((item) => item.approvalId === decision.approvalId);
      if (waiting === undefined) {
        throw new Error(`Approval ${decision.approvalId} is not waiting at checkpoint ${checkpointId} of run ${previous.result.id} (waiting: ${pending.map((item) => item.approvalId).join(", ")}).`);
      }
      const approval: OmegaGraphWorkflowApproval = {
        approvalId: decision.approvalId,
        approved: decision.approved,
        approver: decision.approver,
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        nodeId: waiting.nodeId,
        checkpointId,
        runId: previous.result.id,
        invocationId: previous.invocationId,
        decidedAt: new Date().toISOString()
      };
      await approvals.record(approval, (current) => graphCheckpointReservedBy(current, checkpointId, { maxAgeMs: reservationMaxAgeMs }), (holder) =>
        alreadyResumedCheckpointMessage(checkpointId, previous.result.id, { invocationId: holder }));
      return approval;
    });
  };
  const handle: OmegaLocalWorkflowRuntimeHandler = async (request) => {
    const events: AgentWorkflowStreamEvent[] = [];
    try {
      if (request.metadata !== undefined && Object.hasOwn(request.metadata, "workflowApprovals")) {
        throw new Error(
          "Graph workflow request metadata.workflowApprovals is not accepted: record each decision with its approver through the provider's approval call (provider.approve, or POST /approvals), then send workflow_resume."
        );
      }
      const namedApproval = approvalStepNamedByWorkflowResumes(config.workflow, request.metadata);
      if (namedApproval !== undefined) {
        throw new Error(
          `Graph workflow request metadata.workflowResumes names approval step ${namedApproval.step} ("${namedApproval.key}"): workflowResumes answers wait steps only. Record an approval with its approver through the provider's approval call (provider.approve, or POST /approvals), then send workflow_resume.`
        );
      }
      const runtime = config.runtimeFactory?.() ?? config.runtime ?? new OmegaRuntime();
      const runner = new AgentWorkflowRunner(compact({
        runtime,
        agents: config.agents,
        maxSupersteps: config.maxSupersteps,
        ...(config.journal !== undefined ? { journal: config.journal } : runStoreJournal === undefined ? {} : { runStoreJournal }),
        onEvent: async (event: AgentWorkflowStreamEvent) => {
          events.push(event);
          await config.onEvent?.(event, request);
        }
      } as Record<string, unknown>) as ConstructorParameters<typeof AgentWorkflowRunner>[0]);
      if (request.operation === "workflow_resume") {
        const previous = await resolvePreviousGraphRun(runs, latestByConversation, config.workflowStore, {
          previousInvocationId: request.parentInvocationId ??
            stringMetadata(request.metadata, "previousInvocationId") ??
            stringMetadata(request.metadata, "resumeFromInvocationId") ??
            stringMetadata(request.metadata, "invocationId"),
          conversationId: request.conversationId
        });
        if (previous === undefined) {
          throw new Error("Graph workflow resume requires a previous invocation id or conversation id with a waiting checkpoint.");
        }
        const checkpoint = resolveResumeCheckpoint(previous.result, request);
        if (checkpoint === undefined) {
          throw new Error(`Graph workflow resume could not find checkpoint for previous invocation ${previous.invocationId}.`);
        }
        let takeover: GraphCheckpointReservationTakeover | undefined;
        const decisions = await checkpointOperations.run(checkpoint.id, async () => {
          const persistedResumer = await resolvePersistedCheckpointResumer(config.workflowStore, checkpoint.id);
          const resumer = resumedCheckpoints.get(checkpoint.id) ?? persistedResumer;
          if (resumer !== undefined) {
            throw new Error(alreadyResumedCheckpointMessage(checkpoint.id, previous.result.id, resumer));
          }
          resumedCheckpoints.set(checkpoint.id, { invocationId: request.id });
          try {
            if (config.workflowStore === undefined) {
              return await approvals.decisionsFor(checkpoint.id, previous.result.id);
            }
            // Once reserved, `approve` is refused for this checkpoint, so the decisions read next cannot change.
            const reservation = await reserveGraphCheckpoint(
              config.workflowStore, previous.result.id, checkpoint.id, request.id, () => undefined, { maxAgeMs: reservationMaxAgeMs }
            );
            takeover = reservation.reserved ? reservation.tookOver : undefined;
            if (reservation.reserved) {
              try {
                return await approvals.decisionsFor(checkpoint.id, previous.result.id);
              } catch (error) {
                await releaseGraphCheckpointReservation(config.workflowStore, previous.result.id, checkpoint.id, request.id).catch(() => false);
                throw error;
              }
            }
            if (reservation.missing === true) {
              return await approvals.decisionsFor(checkpoint.id, previous.result.id);
            }
            resumedCheckpoints.delete(checkpoint.id);
            const completed = await resolvePersistedCheckpointResumer(config.workflowStore, checkpoint.id);
            throw new Error(alreadyResumedCheckpointMessage(
              checkpoint.id, previous.result.id, completed ?? { invocationId: reservation.holder.invocationId }
            ));
          } catch (error) {
            resumedCheckpoints.delete(checkpoint.id);
            throw error;
          }
        });
        // Graph execution is outside the queue. The reservation still rejects late approvals and
        // duplicate resumes, without holding a lock across user event handlers or graph side effects.
        const input = workflowResumeRunInputFromRequest(request, config, previous.input, previous.invocationId, checkpoint.id, decisions);
        const releaseDurableReservation = async (): Promise<void> => {
          if (config.workflowStore !== undefined) {
            await releaseGraphCheckpointReservation(config.workflowStore, previous.result.id, checkpoint.id, request.id).catch(() => false);
          }
        };
        let result: AgentWorkflowRunOutput;
        try {
          result = await runner.resume(config.workflow, input, {
            checkpoint,
            previousSteps: previousStepsForCheckpoint(previous.result.steps, checkpoint),
            previousCheckpoints: previousCheckpointsThrough(previous.result.checkpoints, checkpoint),
            ...(allowGraphChange === true ? { allowGraphChange: true } : {}),
            ...(allowUnfingerprintedCheckpoint === true ? { allowUnfingerprintedCheckpoint: true } : {})
          });
        } catch (error) {
          // Nothing ran to completion and nothing is stored, so the checkpoint is still unanswered.
          resumedCheckpoints.delete(checkpoint.id);
          await releaseDurableReservation();
          throw error;
        }
        resumedCheckpoints.set(checkpoint.id, { runId: result.id, invocationId: request.id });
        approvals.applied(checkpoint.id);
        const approvalDecisions = decisions.length > 0 ? decisions.map(graphWorkflowApprovalToJson) : undefined;
        try {
          await storeGraphWorkflowRun(runs, latestByConversation, config.workflowStore, config.workflow, request, input, result, events, compact({
            resumedFromInvocationId: previous.invocationId,
            // The resumed run is stored as a new record; naming the run it continues lets
            // workflowApprovalQueue drop the approval this resume already answered.
            resumedFromRunId: previous.result.id,
            resumedFromCheckpointId: checkpoint.id,
            // The decisions this resume applied, each with its approver and time.
            approvalDecisions,
            checkpointReservationTakeover: takeover as unknown as JsonObject | undefined
          } as Record<string, unknown>) as JsonObject);
        } catch (error) {
          // Nothing durable says this checkpoint was answered: let a restarted provider replay it. After a
          // successful store the reservation stays; the continuation's resumedFromCheckpointId supersedes it.
          await releaseDurableReservation();
          throw error;
        }
        return workflowResultToProviderResponse(config.workflow, request, input, result, events, compact({
          resumedFromInvocationId: previous.invocationId,
          resumedFromCheckpointId: checkpoint.id,
          approvalDecisions,
          checkpointReservationTakeover: takeover as unknown as JsonObject | undefined
        } as Record<string, unknown>) as JsonObject);
      }
      const input = workflowRunInputFromRequest(request, config);
      const result = await runner.run(config.workflow, input);
      await storeGraphWorkflowRun(runs, latestByConversation, config.workflowStore, config.workflow, request, input, result, events);
      return workflowResultToProviderResponse(config.workflow, request, input, result, events);
    } catch (error) {
      return compact({
        status: "failed",
        output: error instanceof Error ? error.message : String(error),
        artifactRefs: [`workflow:${config.workflow.id}:failed`],
        traceRefs: [],
        expectedEvidence: request.expectedEvidence,
        metadata: compact({
          providerPackage: "@omega/workflow-graph-provider",
          workflowId: config.workflow.id,
          workflowName: config.workflow.name,
          eventCount: events.length,
          error: error instanceof Error ? error.message : String(error),
          resolvedValuesPersisted: false
        } as Record<string, unknown>) as JsonObject
      } as Record<string, unknown>) as unknown as OmegaLocalWorkflowRuntimeInvocationResponse;
    }
  };
  const approvalHandler: OmegaLocalWorkflowRuntimeApprovalHandler = async ({ approval }) => ({
    status: "recorded",
    approval: graphWorkflowApprovalToJson(await approve(approval as unknown as OmegaGraphWorkflowApprovalDecision))
  });
  return Object.assign(handle, { approve, approvalHandler });
}

export async function runOmegaGraphWorkflowRuntimeSmoke(
  config: OmegaGraphWorkflowRuntimeProviderConfig
): Promise<OmegaGraphWorkflowRuntimeSmokeResult> {
  const provider = await startOmegaGraphWorkflowRuntimeProvider(config);
  try {
    const readiness = provider.createReadiness({
      requiredEvidenceRefs: [DEFAULT_GRAPH_EVIDENCE_REF],
      resolvedEvidenceRefs: [DEFAULT_GRAPH_EVIDENCE_REF],
      rollbackRef: DEFAULT_GRAPH_ROLLBACK_REF,
      metadata: {
        smoke: "workflow-graph-provider",
        workflowId: config.workflow.id
      }
    });
    const report = await runOmegaWorkflowRuntimeAdapterConformance({
      manifest: provider.manifest,
      source: "workflow-graph-provider",
      tags: ["workflow-graph-provider", "provider-package"],
      readiness,
      lifecycleStatus: "promoted",
      reviewerId: "workflow-graph-provider-smoke",
      reason: "Graph workflow provider package passed manifest, readiness, dispatch, status polling, and registry checks.",
      evidenceRefs: [DEFAULT_GRAPH_EVIDENCE_REF],
      policyRefs: ["policy:workflow-runtime-adapter-promotion"],
      rollbackRef: DEFAULT_GRAPH_ROLLBACK_REF,
      ...graphProviderRequestChecks(provider, config),
      dispatch: {
        operation: "workflow_run",
        objective: "Run graph workflow provider package smoke.",
        expectedEvidence: [DEFAULT_GRAPH_EVIDENCE_REF],
        metadata: {
          smoke: "workflow-graph-provider",
          workflowId: config.workflow.id
        }
      },
      metadata: {
        smoke: "workflow-graph-provider",
        workflowId: config.workflow.id
      }
    });
    if (!report.registryPayloadValidated || report.status === "failed") {
      throw new Error(`Graph workflow runtime conformance failed: ${report.summary}`);
    }

    return {
      manifest: report.manifest,
      readiness: report.readiness,
      lifecycle: report.lifecycle,
      invocation: report.invocation?.record,
      poll: report.poll?.record,
      registryPayloadValidated: true
    };
  } finally {
    await provider.close();
  }
}

export async function runOmegaGraphWorkflowRuntimeSessionCommunicationSmoke(
  config: OmegaGraphWorkflowRuntimeSessionCommunicationSmokeOptions
): Promise<OmegaGraphWorkflowRuntimeSessionCommunicationSmokeResult> {
  const trace = new InMemoryTraceSink();
  const workflowStore = config.workflowStore ?? new InMemoryWorkflowRunStore();
  const sessionId = config.conversationId ?? `graph-runtime-session-${config.workflow.id}`;
  const expectedEvidence = config.expectedEvidence ?? [DEFAULT_GRAPH_EVIDENCE_REF];
  const provider = await startOmegaGraphWorkflowRuntimeProvider({
    ...config,
    workflowStore,
    runtimeFactory: config.runtimeFactory ?? (() => new OmegaRuntime({ trace }))
  });
  try {
    const readiness = provider.createReadiness({
      requiredEvidenceRefs: [DEFAULT_GRAPH_EVIDENCE_REF],
      resolvedEvidenceRefs: [DEFAULT_GRAPH_EVIDENCE_REF],
      rollbackRef: DEFAULT_GRAPH_ROLLBACK_REF,
      metadata: {
        smoke: "workflow-graph-provider-runtime-session-communication",
        workflowId: config.workflow.id
      }
    });
    const report = await runOmegaWorkflowRuntimeAdapterConformance({
      manifest: provider.manifest,
      source: "workflow-graph-provider-runtime-session",
      tags: ["workflow-graph-provider", "provider-package", "runtime-session-communication"],
      readiness,
      lifecycleStatus: "promoted",
      reviewerId: "workflow-graph-provider-runtime-session-smoke",
      reason: "Graph workflow provider package produced native runtime-session communication proof.",
      evidenceRefs: expectedEvidence,
      policyRefs: ["policy:workflow-runtime-adapter-promotion"],
      rollbackRef: DEFAULT_GRAPH_ROLLBACK_REF,
      ...graphProviderRequestChecks(provider, config),
      dispatch: {
        operation: "workflow_run",
        objective: "Run graph workflow provider runtime-session communication proof.",
        input: config.input ?? "inspect graph runtime communication",
        conversationId: sessionId,
        expectedEvidence,
        metadata: {
          smoke: "workflow-graph-provider-runtime-session-communication",
          workflowId: config.workflow.id
        }
      },
      metadata: {
        smoke: "workflow-graph-provider-runtime-session-communication",
        workflowId: config.workflow.id
      }
    });
    if (report.invocation === undefined || !report.registryPayloadValidated || report.status === "failed") {
      throw new Error(`Graph workflow runtime-session communication smoke failed: ${report.summary}`);
    }

    const workflowRuns = await workflowStore.list();
    const traceEvents = await trace.list();
    const nativeRuntimeSession = createOmegaNativeRuntimeSessionRecord({
      sessionId,
      workflowRuns,
      traceEvents,
      runtimeAdapterInvocations: [
        createOmegaRuntimeAdapterInvocationRecord({
          invocation: report.invocation.record.invocation,
          source: "workflow-graph-provider-runtime-session",
          tags: ["workflow-graph-provider", "runtime-session-communication"]
        })
      ],
      evidenceRefs: expectedEvidence,
      metadata: {
        providerPackage: "@omega/workflow-graph-provider",
        providerId: provider.manifest.id,
        conformanceReportId: report.id,
        smoke: "workflow-graph-provider-runtime-session-communication"
      }
    });
    const communicationEval = evaluateRuntimeSessionCommunication({
      sessionId,
      traceEvents,
      nativeRuntimeSession,
      ...(config.passThreshold !== undefined ? { passThreshold: config.passThreshold } : {}),
      metadata: {
        providerPackage: "@omega/workflow-graph-provider",
        providerId: provider.manifest.id,
        conformanceReportId: report.id,
        nativeRuntimeSessionId: nativeRuntimeSession.id
      }
    });

    return {
      manifest: report.manifest,
      readiness: report.readiness,
      lifecycle: report.lifecycle,
      invocation: report.invocation.record,
      poll: report.poll?.record,
      registryPayloadValidated: true,
      nativeRuntimeSession,
      communicationEval,
      workflowEvalResult: communicationEval.workflowEvalResult
    };
  } finally {
    await provider.close();
  }
}

export async function runOmegaGraphWorkflowRuntimeResumeSmoke(
  config: OmegaGraphWorkflowRuntimeResumeSmokeOptions
): Promise<OmegaGraphWorkflowRuntimeSmokeResult> {
  const provider = await startOmegaGraphWorkflowRuntimeProvider(config);
  try {
    const readiness = provider.createReadiness({
      requiredEvidenceRefs: [DEFAULT_GRAPH_EVIDENCE_REF],
      resolvedEvidenceRefs: [DEFAULT_GRAPH_EVIDENCE_REF],
      rollbackRef: DEFAULT_GRAPH_ROLLBACK_REF,
      metadata: {
        smoke: "workflow-graph-provider-resume",
        workflowId: config.workflow.id
      }
    });
    const conversationId = config.conversationId ?? `workflow-graph-provider-resume-${config.workflow.id}`;
    const report = await runOmegaWorkflowRuntimeAdapterConformance({
      manifest: provider.manifest,
      source: "workflow-graph-provider",
      tags: ["workflow-graph-provider", "provider-package", "resume"],
      readiness,
      lifecycleStatus: "promoted",
      reviewerId: "workflow-graph-provider-resume-smoke",
      reason: "Graph workflow provider package passed checkpoint and resume conformance checks.",
      evidenceRefs: [DEFAULT_GRAPH_EVIDENCE_REF],
      policyRefs: ["policy:workflow-runtime-adapter-promotion"],
      rollbackRef: DEFAULT_GRAPH_ROLLBACK_REF,
      ...graphProviderRequestChecks(provider, config),
      dispatch: compact({
        operation: "workflow_run",
        objective: "Run graph workflow provider package until checkpoint wait.",
        conversationId,
        input: config.input,
        expectedEvidence: [DEFAULT_GRAPH_EVIDENCE_REF],
        metadata: {
          smoke: "workflow-graph-provider-resume",
          workflowId: config.workflow.id
        }
      } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeAdapterConformanceDispatchOptions,
      resume: compact({
        operation: "workflow_resume",
        objective: "Resume graph workflow provider package from checkpoint evidence.",
        conversationId,
        input: config.resumeInput ?? config.input,
        beforeResume: recordResumeApprovals(provider, config.resumeApprovals),
        expectedEvidence: [DEFAULT_GRAPH_EVIDENCE_REF],
        metadata: compact({
          smoke: "workflow-graph-provider-resume",
          workflowId: config.workflow.id,
          ...(config.resumeMetadata ?? {})
        } as Record<string, unknown>) as JsonObject
      } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeAdapterConformanceResumeOptions,
      metadata: {
        smoke: "workflow-graph-provider-resume",
        workflowId: config.workflow.id
      }
    });
    if (!report.registryPayloadValidated || report.status === "failed") {
      throw new Error(`Graph workflow runtime resume conformance failed: ${report.summary}`);
    }

    return compact({
      manifest: report.manifest,
      readiness: report.readiness,
      lifecycle: report.lifecycle,
      invocation: report.invocation?.record,
      poll: report.poll?.record,
      resume: report.resume?.record,
      resumePoll: report.resumePoll?.record,
      registryPayloadValidated: true
    } as Record<string, unknown>) as unknown as OmegaGraphWorkflowRuntimeSmokeResult;
  } finally {
    await provider.close();
  }
}

export async function runOmegaGraphWorkflowRuntimeProviderKit(
  config: OmegaGraphWorkflowRuntimeProviderKitOptions
): Promise<OmegaGraphWorkflowRuntimeProviderKitResult> {
  const runtimeSessionProofEnabled = config.runtimeSessionCommunicationProof === true;
  const trace = runtimeSessionProofEnabled ? new InMemoryTraceSink() : undefined;
  const workflowStore = runtimeSessionProofEnabled
    ? config.workflowStore ?? new InMemoryWorkflowRunStore()
    : config.workflowStore;
  const providerConfig = compact({
    ...config,
    ...(workflowStore !== undefined ? { workflowStore } : {}),
    ...(runtimeSessionProofEnabled && config.runtime === undefined && config.runtimeFactory === undefined && trace !== undefined
      ? { runtimeFactory: () => new OmegaRuntime({ trace }) }
      : {})
  } as Record<string, unknown>) as unknown as OmegaGraphWorkflowRuntimeProviderConfig;
  const provider = await startOmegaGraphWorkflowRuntimeProvider(providerConfig);
  try {
    const expectedEvidence = graphWorkflowEvidenceRefs(config.expectedEvidence ?? config.evidenceRefs);
    const rollbackRef = config.rollbackRef ?? DEFAULT_GRAPH_ROLLBACK_REF;
    const conversationId = config.conversationId ?? `workflow-graph-provider-kit-${config.workflow.id}`;
    const kit = await runOmegaWorkflowRuntimeProviderConformanceKit(compact({
      provider: provider.adapter,
      checkedAt: config.checkedAt,
      source: "workflow-graph-provider-kit",
      tags: ["workflow-graph-provider", "provider-package", "provider-kit", "resume", ...(config.tags ?? [])],
      readinessOptions: {
        requiredEvidenceRefs: expectedEvidence,
        resolvedEvidenceRefs: expectedEvidence,
        rollbackRef,
        metadata: {
          providerKit: "workflow-graph-provider",
          workflowId: config.workflow.id
        }
      },
      lifecycleStatus: "promoted",
      reviewerId: "workflow-graph-provider-kit",
      reason: "Graph workflow provider package passed executable provider-kit admission with checkpoint resume.",
      evidenceRefs: expectedEvidence,
      policyRefs: config.policyRefs ?? ["policy:workflow-runtime-adapter-promotion"],
      rollbackRef,
      ...graphProviderRequestChecks(provider, config),
      dispatch: compact({
        operation: "workflow_run",
        objective: "Run graph workflow provider admission kit until checkpoint evidence is available.",
        conversationId,
        input: config.input,
        expectedEvidence,
        metadata: {
          providerKit: "workflow-graph-provider",
          workflowId: config.workflow.id
        }
      } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeAdapterConformanceDispatchOptions,
      resume: compact({
        operation: "workflow_resume",
        objective: "Resume graph workflow provider admission kit from checkpoint evidence.",
        conversationId,
        input: config.resumeInput ?? config.input,
        beforeResume: recordResumeApprovals(provider, config.resumeApprovals),
        expectedEvidence,
        metadata: compact({
          providerKit: "workflow-graph-provider",
          workflowId: config.workflow.id,
          ...(config.resumeMetadata ?? {})
        } as Record<string, unknown>) as JsonObject
      } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeAdapterConformanceResumeOptions,
      packageId: "@omega/workflow-graph-provider",
      adapterFamily: "workflow-graph-provider",
      releaseEvidence: config.releaseEvidence,
      proofReceipt: config.proofReceipt,
      forbiddenSubstrings: [...(config.forbiddenSubstrings ?? []), provider.token],
      metadata: {
        providerKit: "workflow-graph-provider",
        concreteProviderPackage: "@omega/workflow-graph-provider",
        adapterFamily: "workflow-graph-provider",
        workflowId: config.workflow.id,
        workflowName: config.workflow.name
      }
    } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeProviderConformanceKitOptions);
    if (!runtimeSessionProofEnabled || workflowStore === undefined || trace === undefined) {
      return kit;
    }
    const runtimeSessionProof = await createGraphWorkflowProviderKitRuntimeSessionProof({
      kit,
      config,
      providerId: provider.manifest.id,
      workflowStore,
      traceEvents: await trace.list(),
      conversationId,
      expectedEvidence
    });
    return attachGraphWorkflowProviderKitRuntimeSessionProof(kit, runtimeSessionProof);
  } finally {
    await provider.close();
  }
}

async function createGraphWorkflowProviderKitRuntimeSessionProof(input: {
  readonly kit: OmegaWorkflowRuntimeProviderConformanceKitResult;
  readonly config: OmegaGraphWorkflowRuntimeProviderKitOptions;
  readonly providerId: string;
  readonly workflowStore: WorkflowRunStore;
  readonly traceEvents: readonly TraceEvent[];
  readonly conversationId: string;
  readonly expectedEvidence: readonly string[];
}): Promise<{
  readonly nativeRuntimeSession: OmegaNativeRuntimeSessionRecord;
  readonly communicationEval: RuntimeSessionCommunicationEvalResult;
  readonly workflowEvalResult: RuntimeSessionCommunicationEvalResult["workflowEvalResult"];
}> {
  // Only the kit's own conversation: the request-boundary checks start runs in a conversation of their
  // own, so their runs, and the trace events of those runs and their steps, are left out of the proof.
  const storedRuns = await input.workflowStore.list();
  const workflowRuns = storedRuns.filter((run) => run.input.sessionId === input.conversationId);
  const otherRuns = storedRuns.filter((run) => run.input.sessionId !== input.conversationId);
  const otherTraceIds = new Set(otherRuns.map((run) => run.traceId));
  const otherRunIds = new Set(otherRuns.flatMap((run) => [
    run.id,
    ...run.run.steps.map((step) => step.runtimeRunId).filter((id): id is string => typeof id === "string")
  ]));
  const traceEvents = input.traceEvents.filter((event) => !otherTraceIds.has(event.traceId) && !otherRunIds.has(event.runId));
  const nativeRuntimeSession = createOmegaNativeRuntimeSessionRecord({
    sessionId: input.conversationId,
    workflowRuns,
    traceEvents,
    runtimeAdapterInvocations: input.kit.report.registryPayload.invocations ?? [],
    evidenceRefs: input.expectedEvidence,
    metadata: {
      providerPackage: "@omega/workflow-graph-provider",
      providerId: input.providerId,
      conformanceKitProtocol: input.kit.protocol,
      conformanceReportId: input.kit.report.id,
      proofSource: "workflow-graph-provider-kit"
    }
  });
  const communicationEval = evaluateRuntimeSessionCommunication(compact({
    sessionId: input.conversationId,
    traceEvents,
    nativeRuntimeSession,
    workflow: input.config.workflow,
    ...(input.config.agents !== undefined ? { agents: input.config.agents } : {}),
    ...(input.config.runtimeSessionPassThreshold !== undefined ? { passThreshold: input.config.runtimeSessionPassThreshold } : {}),
    metadata: {
      providerPackage: "@omega/workflow-graph-provider",
      providerId: input.providerId,
      conformanceKitProtocol: input.kit.protocol,
      conformanceReportId: input.kit.report.id,
      nativeRuntimeSessionId: nativeRuntimeSession.id
    }
  } as Record<string, unknown>) as unknown as Parameters<typeof evaluateRuntimeSessionCommunication>[0]);
  return {
    nativeRuntimeSession,
    communicationEval,
    workflowEvalResult: communicationEval.workflowEvalResult
  };
}

function attachGraphWorkflowProviderKitRuntimeSessionProof(
  kit: OmegaWorkflowRuntimeProviderConformanceKitResult,
  proof: {
    readonly nativeRuntimeSession: OmegaNativeRuntimeSessionRecord;
    readonly communicationEval: RuntimeSessionCommunicationEvalResult;
    readonly workflowEvalResult: RuntimeSessionCommunicationEvalResult["workflowEvalResult"];
  }
): OmegaGraphWorkflowRuntimeProviderKitResult {
  const proofSummary = compact({
    protocol: proof.communicationEval.protocol,
    nativeRuntimeSessionId: proof.nativeRuntimeSession.id,
    communicationEvalId: proof.communicationEval.id,
    passed: proof.communicationEval.passed,
    score: proof.communicationEval.score,
    adapterLineageReady: proof.communicationEval.adapterLineageReady,
    workflowRuns: proof.nativeRuntimeSession.workflow.runCount,
    checkpoints: proof.nativeRuntimeSession.workflow.checkpointCount,
    runtimeAdapterInvocations: proof.nativeRuntimeSession.adapters.invocationCount,
    lineageFamilies: proof.nativeRuntimeSession.adapters.lineageFamilyCount,
    lineageEdges: proof.nativeRuntimeSession.adapters.lineageEdgeCount,
    unresolvedChildInvocationRefs: proof.nativeRuntimeSession.adapters.unresolvedChildInvocationRefs.length,
    traceEvents: proof.communicationEval.summary.traceEvents
  } as Record<string, unknown>) as JsonObject;
  return compact({
    ...kit,
    releaseEvidence: compact({
      ...kit.releaseEvidence,
      metadata: compact({
        ...(kit.releaseEvidence.metadata ?? {}),
        runtimeSessionCommunicationProof: proofSummary
      } as Record<string, unknown>) as JsonObject
    } as Record<string, unknown>),
    proofReceipt: compact({
      ...kit.proofReceipt,
      metadata: compact({
        ...(kit.proofReceipt.metadata ?? {}),
        runtimeSessionCommunicationProof: proofSummary
      } as Record<string, unknown>) as JsonObject
    } as Record<string, unknown>),
    summary: compact({
      ...kit.summary,
      runtimeSessionCommunicationProof: proofSummary
    } as Record<string, unknown>) as JsonObject,
    metadata: compact({
      ...(kit.metadata ?? {}),
      runtimeSessionCommunicationProof: proofSummary
    } as Record<string, unknown>) as JsonObject,
    nativeRuntimeSession: proof.nativeRuntimeSession,
    communicationEval: proof.communicationEval,
    workflowEvalResult: proof.workflowEvalResult
  } as Record<string, unknown>) as unknown as OmegaGraphWorkflowRuntimeProviderKitResult;
}

/**
 * What every graph smoke and kit adds to its checks: the provider's bearer token on each call, the
 * request-boundary gates, and a gate that the token appears nowhere in the evidence.
 */
function graphProviderRequestChecks(
  provider: OmegaLocalWorkflowRuntimeProvider,
  config: { readonly maxRequestBytes?: number }
): {
  readonly headers: Readonly<Record<string, string>>;
  readonly requestBoundary: true | { readonly maxRequestBytes: number };
  readonly forbiddenSubstrings: string[];
} {
  return {
    headers: provider.headers,
    requestBoundary: config.maxRequestBytes !== undefined ? { maxRequestBytes: config.maxRequestBytes } : true,
    forbiddenSubstrings: [provider.token]
  };
}

/** The resume step's beforeResume: record each decision through `approve`, against the waiting run. */
function recordResumeApprovals(
  provider: OmegaGraphWorkflowRuntimeProvider,
  decisions: readonly OmegaGraphWorkflowRuntimeResumeApproval[] | undefined
): ((source: OmegaWorkflowRuntimeAdapterConformanceResumeSource) => Promise<void>) | undefined {
  if (decisions === undefined || decisions.length === 0) {
    return undefined;
  }
  return async (source) => {
    for (const decision of decisions) {
      await provider.approve({
        ...decision,
        invocationId: source.previousInvocationId,
        ...(source.checkpointId !== undefined ? { checkpointId: source.checkpointId } : {})
      });
    }
  };
}

function workflowRunInputFromRequest(
  request: OmegaLocalWorkflowRuntimeInvocationRequest,
  config: OmegaGraphWorkflowRuntimeProviderConfig
): AgentWorkflowRunInput {
  return compact({
    input: request.input ?? request.objective,
    sessionId: request.conversationId ?? request.id,
    metadata: compact({
      providerPackage: "@omega/workflow-graph-provider",
      adapterId: request.adapterId,
      operation: request.operation,
      objective: request.objective,
      parentInvocationId: request.parentInvocationId,
      rootInvocationId: request.rootInvocationId,
      childInvocationRefs: request.childInvocationRefs !== undefined ? [...request.childInvocationRefs] : undefined,
      workflowId: config.workflow.id,
      expectedEvidence: request.expectedEvidence !== undefined ? [...request.expectedEvidence] : undefined,
      ...(request.metadata ?? {})
    } as Record<string, unknown>) as JsonObject
  } as Record<string, unknown>) as unknown as AgentWorkflowRunInput;
}

function workflowResumeRunInputFromRequest(
  request: OmegaLocalWorkflowRuntimeInvocationRequest,
  config: OmegaGraphWorkflowRuntimeProviderConfig,
  previous: AgentWorkflowRunInput,
  previousInvocationId: string,
  checkpointId: string,
  decisions: readonly OmegaGraphWorkflowApproval[]
): AgentWorkflowRunInput {
  const earlier = previous.metadata?.workflowApprovals;
  // The only source of workflowApprovals: decisions recorded by the approval call (and the ones an
  // earlier resume of this run applied, carried in its input). Request metadata never supplies one.
  const workflowApprovals = decisions.length > 0
    ? { ...(isJsonObject(earlier) ? earlier : {}), ...graphWorkflowApprovalsBag(decisions) }
    : undefined;
  return compact({
    input: request.input ?? previous.input,
    sessionId: request.conversationId ?? request.id,
    metadata: compact({
      ...(previous.metadata ?? {}),
      ...(request.metadata ?? {}),
      providerPackage: "@omega/workflow-graph-provider",
      adapterId: request.adapterId,
      operation: request.operation,
      objective: request.objective,
      parentInvocationId: request.parentInvocationId,
      rootInvocationId: request.rootInvocationId,
      childInvocationRefs: request.childInvocationRefs !== undefined ? [...request.childInvocationRefs] : undefined,
      workflowId: config.workflow.id,
      previousInvocationId,
      checkpointId,
      expectedEvidence: request.expectedEvidence !== undefined ? [...request.expectedEvidence] : undefined,
      ...(workflowApprovals !== undefined ? { workflowApprovals } : {})
    } as Record<string, unknown>) as JsonObject
  } as Record<string, unknown>) as unknown as AgentWorkflowRunInput;
}

function workflowResultToProviderResponse(
  workflow: AgentWorkflow,
  request: OmegaLocalWorkflowRuntimeInvocationRequest,
  input: AgentWorkflowRunInput,
  result: AgentWorkflowRunOutput,
  events: readonly AgentWorkflowStreamEvent[],
  resumeMetadata: JsonObject | undefined = undefined
): OmegaLocalWorkflowRuntimeInvocationResponse {
  const terminalCheckpoint = result.checkpoints.at(-1);
  const waitingNodeIds = result.status === "waiting" && terminalCheckpoint !== undefined
    ? [...terminalCheckpoint.nextNodeIds]
    : undefined;
  // The approvals the run waits for (empty when it waits only at wait steps): what the approval call answers.
  const waitingApprovalIds = result.status === "waiting"
    ? pendingGraphWorkflowApprovals(workflow, input, result).map((approval) => approval.approvalId)
    : undefined;
  return compact({
    status: workflowRunStatusToInvocationStatus(result.status),
    parentInvocationId: request.parentInvocationId,
    rootInvocationId: request.rootInvocationId,
    childInvocationRefs: request.childInvocationRefs,
    output: workflowOutputToRuntimeOutput(result.output),
    artifactRefs: [
      `workflow:${workflow.id}:run:${result.id}`,
      ...(terminalCheckpoint !== undefined ? [`checkpoint:${terminalCheckpoint.id}`] : [])
    ],
    traceRefs: [`trace:${result.traceId}`],
    expectedEvidence: request.expectedEvidence,
    metadata: compact({
      providerPackage: "@omega/workflow-graph-provider",
      workflowId: workflow.id,
      workflowName: workflow.name,
      workflowRunId: result.id,
      traceId: result.traceId,
      workflowStatus: result.status,
      supersteps: result.supersteps,
      stepCount: result.steps.length,
      checkpointCount: result.checkpoints.length,
      terminalCheckpointId: terminalCheckpoint?.id,
      terminalCheckpointPhase: terminalCheckpoint?.phase,
      waitingNodeIds,
      waitingApprovalIds,
      resumeOperation: result.status === "waiting" ? "workflow_resume" : undefined,
      eventCount: events.length,
      ...(resumeMetadata ?? {}),
      resolvedValuesPersisted: false
    } as Record<string, unknown>) as JsonObject
  } as Record<string, unknown>) as unknown as OmegaLocalWorkflowRuntimeInvocationResponse;
}

async function storeGraphWorkflowRun(
  runs: Map<string, StoredGraphWorkflowRun>,
  latestByConversation: Map<string, string>,
  workflowStore: WorkflowRunStore | undefined,
  workflow: AgentWorkflow,
  request: OmegaLocalWorkflowRuntimeInvocationRequest,
  input: AgentWorkflowRunInput,
  result: AgentWorkflowRunOutput,
  events: readonly AgentWorkflowStreamEvent[],
  resumeMetadata: JsonObject | undefined = undefined
): Promise<StoredGraphWorkflowRun> {
  const eventRecords = events.map((event) => agentWorkflowStreamEventToJson(event));
  const metadata = compact({
    providerPackage: "@omega/workflow-graph-provider",
    adapterId: request.adapterId,
    adapterInvocationId: request.id,
    adapterOperation: request.operation,
    parentInvocationId: request.parentInvocationId,
    rootInvocationId: request.rootInvocationId,
    childInvocationRefs: request.childInvocationRefs !== undefined ? [...request.childInvocationRefs] : undefined,
    conversationId: request.conversationId,
    workflowId: workflow.id,
    workflowName: workflow.name,
    ...(resumeMetadata ?? {})
  } as Record<string, unknown>) as JsonObject;
  const stored = compact({
    invocationId: request.id,
    conversationId: request.conversationId,
    input,
    result,
    events: eventRecords
  } as Record<string, unknown>) as unknown as StoredGraphWorkflowRun;
  runs.set(request.id, compact({
    ...stored
  } as Record<string, unknown>) as unknown as StoredGraphWorkflowRun);
  if (request.conversationId !== undefined) {
    latestByConversation.set(request.conversationId, request.id);
  }
  await workflowStore?.save({
    workflow,
    input,
    run: result,
    streamEvents: eventRecords,
    metadata
  });
  return stored;
}

async function resolvePreviousGraphRun(
  runs: Map<string, StoredGraphWorkflowRun>,
  latestByConversation: Map<string, string>,
  workflowStore: WorkflowRunStore | undefined,
  target: { readonly previousInvocationId?: string | undefined; readonly conversationId?: string | undefined }
): Promise<StoredGraphWorkflowRun | undefined> {
  const { previousInvocationId, conversationId } = target;
  if (previousInvocationId !== undefined) {
    return runs.get(previousInvocationId) ?? await resolvePersistedGraphRunByInvocationId(workflowStore, previousInvocationId);
  }
  if (conversationId === undefined) {
    return undefined;
  }
  if (workflowStore !== undefined) {
    // The store is shared with other providers, so its newest wait outranks this process's memory.
    const persisted = await resolvePersistedGraphRunByConversation(workflowStore, conversationId);
    if (persisted !== undefined) {
      return persisted;
    }
  }
  const latest = latestByConversation.get(conversationId);
  const inMemory = latest !== undefined ? runs.get(latest) : undefined;
  return inMemory ?? await resolvePersistedGraphRunByConversation(workflowStore, conversationId);
}

async function resolvePersistedGraphRunByInvocationId(
  workflowStore: WorkflowRunStore | undefined,
  invocationId: string
): Promise<StoredGraphWorkflowRun | undefined> {
  if (workflowStore === undefined) {
    return undefined;
  }
  const records = await workflowStore.list();
  return records
    .map((record) => storedGraphWorkflowRunFromRecord(record))
    .filter((record): record is StoredGraphWorkflowRun => record !== undefined)
    .find((record) => record.invocationId === invocationId);
}

async function resolvePersistedGraphRunByConversation(
  workflowStore: WorkflowRunStore | undefined,
  conversationId: string
): Promise<StoredGraphWorkflowRun | undefined> {
  if (workflowStore === undefined) {
    return undefined;
  }
  const records = await workflowStore.list();
  const answeredCheckpointIds = new Set(
    records
      .map((record) => stringMetadata(record.metadata, "resumedFromCheckpointId"))
      .filter((checkpointId): checkpointId is string => checkpointId !== undefined)
  );
  const candidates = records
    .filter((record) => stringMetadata(record.metadata, "conversationId") === conversationId)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  // A waiting record whose wait another record already resumed is not waiting any more: picking it
  // would replay the answered checkpoint.
  const waiting = candidates.find((record) => {
    if (record.status !== "waiting") {
      return false;
    }
    const waitingCheckpoint = [...record.run.checkpoints].reverse().find((checkpoint) => checkpoint.phase === "waiting");
    return waitingCheckpoint === undefined || !answeredCheckpointIds.has(waitingCheckpoint.id);
  });
  return storedGraphWorkflowRunFromRecord(waiting ?? candidates[0]);
}

/** The stored run that already resumed this checkpoint, if any (read from its resume metadata). */
async function resolvePersistedCheckpointResumer(
  workflowStore: WorkflowRunStore | undefined,
  checkpointId: string
): Promise<GraphCheckpointResumer | undefined> {
  if (workflowStore === undefined) {
    return undefined;
  }
  const record = (await workflowStore.list())
    .find((candidate) => stringMetadata(candidate.metadata, "resumedFromCheckpointId") === checkpointId);
  if (record === undefined) {
    return undefined;
  }
  const invocationId = stringMetadata(record.metadata, "adapterInvocationId");
  return { runId: record.id, ...(invocationId !== undefined ? { invocationId } : {}) };
}

function alreadyResumedCheckpointMessage(checkpointId: string, runId: string, resumer: GraphCheckpointResumer): string {
  const by = resumer.runId !== undefined
    ? `run ${resumer.runId}${resumer.invocationId !== undefined ? ` (invocation ${resumer.invocationId})` : ""}`
    : `invocation ${resumer.invocationId ?? "unknown"}, which is still running`;
  return `Graph workflow checkpoint ${checkpointId} of run ${runId} was already resumed by ${by}. ` +
    "A checkpoint is resumed once; resume the run that continued it instead.";
}

function storedGraphWorkflowRunFromRecord(record: WorkflowRunRecord | undefined): StoredGraphWorkflowRun | undefined {
  if (record === undefined) {
    return undefined;
  }
  const invocationId = stringMetadata(record.metadata, "adapterInvocationId");
  if (invocationId === undefined) {
    return undefined;
  }
  return compact({
    invocationId,
    conversationId: stringMetadata(record.metadata, "conversationId"),
    input: record.input,
    result: record.run,
    events: [...record.streamEvents]
  } as Record<string, unknown>) as unknown as StoredGraphWorkflowRun;
}

function resolveResumeCheckpoint(
  result: AgentWorkflowRunOutput,
  request: OmegaLocalWorkflowRuntimeInvocationRequest
): AgentWorkflowCheckpoint | undefined {
  const checkpointId = stringMetadata(request.metadata, "checkpointId") ?? stringMetadata(request.metadata, "resumeCheckpointId");
  if (checkpointId !== undefined) {
    return result.checkpoints.find((checkpoint) => checkpoint.id === checkpointId);
  }
  // A failed run's history still carries the checkpoint its resume answered; retry from where it failed.
  if (result.status === "failed") return result.checkpoints.at(-1);
  return [...result.checkpoints].reverse().find((checkpoint) => checkpoint.phase === "waiting") ?? result.checkpoints.at(-1);
}

function previousStepsForCheckpoint(
  steps: readonly AgentWorkflowStepResult[],
  checkpoint: AgentWorkflowCheckpoint
): AgentWorkflowStepResult[] {
  return steps.filter((step) => step.superstep <= checkpoint.superstep);
}

function previousCheckpointsThrough(
  checkpoints: readonly AgentWorkflowCheckpoint[],
  checkpoint: AgentWorkflowCheckpoint
): AgentWorkflowCheckpoint[] {
  const index = checkpoints.findIndex((item) => item.id === checkpoint.id);
  return index >= 0 ? checkpoints.slice(0, index + 1) : [checkpoint];
}

function workflowRunStatusToInvocationStatus(status: AgentWorkflowRunOutput["status"]): OmegaRuntimeAdapterInvocationStatus {
  if (status === "waiting") {
    return "waiting";
  }
  return status === "succeeded" ? "succeeded" : "failed";
}

function workflowOutputToRuntimeOutput(output: JsonValue | ContentPart[]): string | readonly ContentPart[] {
  if (typeof output === "string") {
    return output;
  }
  if (isContentPartArray(output)) {
    return output;
  }
  return JSON.stringify(output);
}

function isContentPartArray(value: JsonValue | ContentPart[]): value is ContentPart[] {
  return Array.isArray(value) && value.every((item) => isJsonObject(item) && typeof item.type === "string");
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringMetadata(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function graphWorkflowEvidenceRefs(values: readonly string[] | undefined): string[] {
  return [...new Set((values !== undefined && values.length > 0 ? values : [DEFAULT_GRAPH_EVIDENCE_REF]).filter((value) => value.trim().length > 0))];
}
