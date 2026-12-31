import { recordInteractionTraceToTraceSink } from "./a2a-client.js";
import { createId } from "./id.js";
import { clipArtifactWithMarker, getAbortedSocietyRunResult, runSociety, SOCIETY_FAILURE_ARTIFACT_MARKERS, type SocietyIntegrationInput, type SocietyRunResult, type SocietyRuntimeOptions } from "./society-runtime.js";
import type { SocietyCandidate } from "./society-emergence.js";
import { deriveRosterRolesFromCandidates } from "./society-roster-roles.js";
import { credentialFreeText, messageOfThrown, namedTeamLead, plainTeamText, plainTimeout, SOCIETY_TEAM_JOIN, TEAM_JOIN_PRESERVATION_RULE, textOfValue, wordsOfThrown, type SocietyTeamJoin, type TeamTrouble } from "./named-team-lead.js";
import type { RuntimeModelStreamEventHandler, ToolApprovalHandler } from "./runtime.js";
import type { JsonObject, ToolApprovalDecision, ToolRiskLevel } from "./types.js";

/** A host-loaded, project-scoped snapshot; this adapter never discovers agents. */
export interface NamedTeamSnapshot {
  /** Team id; must equal the id passed to runNamedTeam. */
  readonly id: string;
  /** Display name. */
  readonly name: string;
  /** Host revision of the team definition, echoed as teamRevision. */
  readonly revision?: string;
  /** Roster; ids must be nonblank and unique. Only roster members may be assigned work. */
  readonly members: readonly SocietyCandidate[];
  /** What the team is for. Read only to find its lead, when no `integrator` is given. */
  readonly description?: string;
  /** Host metadata. An own string `lead` (a member's id or name) says who leads, when no `integrator` is given. */
  readonly metadata?: JsonObject;
}
type WorkerInput = Parameters<NonNullable<SocietyRuntimeOptions["workerExecutor"]>>[0];
type MemberCall = (WorkerInput & { readonly kind: "subtask"; readonly context: { /** The team's whole task, marked as background to this member's part. `runNamedTeam` always sets it. */ readonly wholeRequest?: string } }) | {
  readonly kind: "integration";
  readonly subtaskId: "$integration";
  readonly societyId: string;
  readonly objective: string;
  readonly integration: SocietyIntegrationInput;
  readonly signal: AbortSignal;
};
/** Subtasks retain the runtime's context and deadline signal, and `context.wholeRequest` holds the team's whole task; integration carries all parts.
 * Hand a member `objective` (its part, the thing to do) together with `context`: without `context` it does not see the request's data.
 * `approveTool` is bound to this member, subtask and attempt: forward it as the member runtime's `approveTool`
 * and a tool call that needs approval returns the team run as `waiting` (see resumeNamedTeam).
 * A member that does not forward it keeps its runtime's own approval behaviour.
 */
export type NamedTeamMemberInput = MemberCall & { readonly attempt: number; readonly approveTool: ToolApprovalHandler; /** Pass to the member run as `onModelStreamEvent` to stream its tokens to the team; absent when nobody listens. */ readonly onModelStreamEvent?: RuntimeModelStreamEventHandler };
/** One member attempt at a subtask or at integration, as recorded by runNamedTeam. */
export interface NamedTeamMemberResult {
  /** Roster member that ran the attempt. */
  readonly memberId: string;
  /** Planned subtask id, or "$integration" for the integration step. */
  readonly subtaskId: string;
  /** 1-based attempt number for this member and subtask. */
  readonly attempt: number;
  /** Whether the attempt was a subtask or the integration step. */
  readonly kind: MemberCall["kind"];
  /** Member-reported status, "cancelled" after abort, or "error" when the member threw. */
  readonly status: "completed" | "failed" | "cancelled" | "error";
  /** Member output, when it returned one. */
  readonly output?: string;
  /** Error message for non-completed attempts. */
  readonly error?: string;
}
/** Host hooks and limits for runNamedTeam. */
export interface NamedTeamRunOptions {
  /** Loads the team snapshot; a missing team or id mismatch rejects with TypeError. */
  readonly loadTeam: (teamId: string, input: { readonly signal?: AbortSignal }) => Promise<NamedTeamSnapshot | null | undefined>;
  /** Runs one roster member on a subtask or integration input; a string result counts as completed. */
  readonly executeMember: (memberId: string, input: NamedTeamMemberInput) => Promise<string | { readonly output: string; readonly status: "completed" | "failed" | "cancelled" }>;
  /**
   * The member that leads the team and joins the parts into the one answer. Unset, it is the member the team calls its
   * lead, chair, coordinator or decider (`metadata.lead`, a member's name or id, the team's name or description, a member's
   * capabilities, in that order), else the first of the roster. When the lead's own closing part already joins the
   * others, that text is the answer. When the lead does not finish, one other member that did is asked instead.
   */
  readonly integrator?: string;
  /** How many members work at the same time (a whole number of at least 1; 1 unless set). A part that depends on others still waits for them. */
  readonly maxConcurrentSubtasks?: number;
  /** The host executor's shared spend-ledger proof, forwarded unchanged to runSociety. */
  readonly workerExecutorSpendLedgerId?: string;
  /** Decomposition provider (required) and optional roles passed to the society runtime. */
  readonly planner: {
    readonly decompositionProvider: NonNullable<SocietyRuntimeOptions["decompositionProvider"]>;
    readonly roles?: NonNullable<SocietyRuntimeOptions["roles"]>;
  };
  /** Cancels the run; a mid-run abort returns the partial result with status from the runtime. */
  readonly signal?: AbortSignal;
  /** Passed to runSociety's termination guards. Their defaults stay, except `maxSubtaskRuns`: unset, every planned part of a named team runs. */
  readonly limits?: NonNullable<SocietyRuntimeOptions["termination"]>;
  /** Host correlation id, not the society's execution identity. */
  readonly runId?: string;
  /** Optional trace sink; the trace is recorded under runId, including cancelled runs. */
  readonly recordTo?: NonNullable<SocietyRuntimeOptions["recordTo"]>; /** Hears every member model-stream event, with context `ns` `["member:<memberId>", ...inner]`; the context holds only `turn`, `model` and `ns`. */ readonly onModelStreamEvent?: NamedTeamModelStreamHandler;
}
/** A member tool call waiting for a person's decision. It carries no tool arguments, call ids or reasons. */
export interface NamedTeamPendingApproval {
  /** Assigned by the team; pass it to resumeNamedTeam. */
  readonly approvalId: string;
  /** Requested team id. */
  readonly teamId: string;
  /** The run's id, as in NamedTeamRunResult.runId. */
  readonly runId: string;
  /** Roster member whose tool call is waiting. */
  readonly memberId: string;
  /** Planned subtask id, or "$integration" for the integration step. */
  readonly subtaskId: string;
  /** 1-based attempt number for this member and subtask. */
  readonly attempt: number;
  /** Name of the tool the member called. */
  readonly toolName: string;
  /** The tool's risk annotation, when it is one of low, medium, high or critical. */
  readonly risk?: ToolRiskLevel;
}
/** One envelope per run: partial, failed and cancelled member outcomes are kept. */
export interface NamedTeamRunResult {
  /** Requested team id. */
  readonly teamId: string;
  /** The loaded snapshot's revision, when present. */
  readonly teamRevision?: string;
  /** options.runId, else recordTo.runId, else a generated id. */
  readonly runId: string;
  /** Society run status, or "waiting" while one member tool call needs a decision (see pendingApproval).
   * "partial" also when a planned part could not be used, or when a member the task names has no part and gave no answer; `output` says which. */
  readonly status: SocietyRunResult["status"] | "waiting";
  /** The one approval the run waits on; present only when status is "waiting". */
  readonly pendingApproval?: NamedTeamPendingApproval;
  /** The lead's answer, or the finished parts under their members' names when nobody joined them; then, when something is
   * missing, one plain sentence per part. The merged artifact when cancelled.
   * While waiting, output, planSubstituted and trace are placeholders. */
  readonly output: string;
  /** True when the runtime replaced the planner's decomposition. */
  readonly planSubstituted: boolean;
  /** Planned parts that did not run because another part is the same work: one plain sentence each, with the part's
   * text and the part that answers for both. Absent when there are none. */
  readonly leftOutParts?: readonly string[];
  /** Keys are JSON.stringify([memberId, subtaskId, attempt]); attempts start at 1 per pair. */
  readonly memberResults: Readonly<Record<string, NamedTeamMemberResult>>;
  /** Society interaction trace. */
  readonly trace: SocietyRunResult["trace"];
  /** Message from a failed trace recording of a cancelled run; the run result is still returned. */
  readonly traceRecordError?: string;
}

interface ApprovalEntry {
  readonly pending: NamedTeamPendingApproval;
  readonly resolve: (decision: ToolApprovalDecision) => void;
  readonly release: () => void;
  surfaced: boolean;
  live: boolean;
}
interface ApprovalRun {
  readonly queue: ApprovalEntry[];
  readonly nextEnvelope: () => Promise<NamedTeamRunResult>;
}
const pendingApprovals = new Map<string, { readonly run: ApprovalRun; readonly entry: ApprovalEntry }>();
const riskLevels: readonly string[] = ["low", "medium", "high", "critical"];
const ABORT_REFUSAL: ToolApprovalDecision = { approved: false, reason: "The team run stopped before a decision." };
const EARLIER_REFUSAL: ToolApprovalDecision = { approved: false, reason: "An earlier tool call in this attempt was refused." };
const REFUSED_ERROR = "A tool call that needed approval was refused.";
/** How long a dropped approval stays resumable after its run has settled. */
const DROPPED_APPROVAL_RETENTION_MS = 10 * 60_000;

/** Run a named roster through the existing society runtime, with its lead joining the parts into one answer.
 * Cancellation returns the runtime's partial snapshot when available; earlier aborts still reject.
 * A member tool call that needs approval (through the member call's `approveTool`) returns the run with
 * status "waiting" and one pendingApproval; resumeNamedTeam continues it.
 */
export async function runNamedTeam(teamId: string, task: string, options: NamedTeamRunOptions): Promise<NamedTeamRunResult> {
  if (typeof task !== "string" || !task.trim()) throw new TypeError("A nonblank task is required.");
  if (!options.planner?.decompositionProvider) throw new TypeError("A decomposition planner is required.");
  const team = await options.loadTeam(teamId, options.signal === undefined ? {} : { signal: options.signal });
  if (!team || team.id !== teamId) throw new TypeError("The requested team was not found.");
  if (!Array.isArray(team.members) || team.members.length === 0) throw new TypeError("The team roster is empty.");
  const candidates = team.members.map(({ id, name, capabilities }) => ({ id, name, capabilities }));
  const roster = new Set(candidates.map((member) => member.id));
  if (roster.size !== candidates.length || candidates.some(({ id }) => typeof id !== "string" || !id.trim())) {
    throw new TypeError("Team member ids must be nonblank and unique.");
  }
  const integrator = options.integrator, teamRevision = team.revision;
  if (integrator !== undefined && !roster.has(integrator)) throw new TypeError("The integrator must be a roster member.");
  const leadId = namedTeamLead(team, integrator);
  const societyId = createId("named_team");
  const runId = options.runId ?? options.recordTo?.runId ?? societyId;
  const recordTo = options.recordTo === undefined ? undefined : { ...options.recordTo, runId };
  const startedAt = new Date().toISOString();
  const plan = createNamedTeamPlan(task, candidates);
  const attempts = new Map<string, number>();
  /** Attempts a person refused, and those whose question nobody answered in time, each with the tool's name. */
  const refusedAttempts = new Map<string, string>(), unansweredAttempts = new Map<string, string>();
  /** Attempts the run itself ended, with its reason. */
  const stoppedAttempts = new Map<string, string>(), thrownReasons = new Map<string, string>(); // and what a member threw, as people read it
  const memberResults: Record<string, NamedTeamMemberResult> = {};
  const queue: ApprovalEntry[] = [];
  let wake: (() => void) | undefined;
  const changed = (): void => { const notify = wake; wake = undefined; notify?.(); };
  // Surfaced approvals that an abort or deadline dropped; released DROPPED_APPROVAL_RETENTION_MS after the run settles.
  const dropped: ApprovalEntry[] = [];
  const releaseDropped = (): void => {
    for (const entry of dropped.splice(0)) {
      const id = entry.pending.approvalId;
      setTimeout(() => { if (pendingApprovals.get(id)?.entry === entry) pendingApprovals.delete(id); }, DROPPED_APPROVAL_RETENTION_MS).unref?.();
    }
  };
  const approvalHandler = (memberId: string, subtaskId: string, attempt: number, key: string, signal: AbortSignal | undefined): ToolApprovalHandler =>
    (request) => {
      if (signal?.aborted === true) return { ...ABORT_REFUSAL };
      if (refusedAttempts.has(key)) return { ...EARLIER_REFUSAL };
      const risk = Object.hasOwn(request, "risk") && riskLevels.includes(request.risk as string) ? { risk: request.risk as ToolRiskLevel } : {};
      const toolName = Object.hasOwn(request, "toolName") && typeof request.toolName === "string" ? request.toolName : "";
      const pending: NamedTeamPendingApproval = {
        approvalId: createId("team_approval"), teamId, runId, memberId, subtaskId, attempt, toolName, ...risk,
      };
      return new Promise<ToolApprovalDecision>((resolve) => {
        const drop = (): void => {
          const index = queue.indexOf(entry);
          if (index >= 0) queue.splice(index, 1);
          if (entry.live) { entry.live = false; unansweredAttempts.set(key, toolName); resolve({ ...ABORT_REFUSAL }); }
          if (entry.surfaced) { dropped.push(entry); if (outcome.settled) releaseDropped(); }
          changed();
        };
        const entry: ApprovalEntry = {
          pending, surfaced: false, live: true,
          resolve: (decision) => {
            entry.live = false;
            signal?.removeEventListener("abort", drop);
            // A refusal counts as answered only when the runtime will accept its reviewer response or result
            // (a non-blank response string of at most 16 KiB, sent without arguments; approval-arguments.ts).
            const response = Object.hasOwn(decision, "response") ? decision.response : undefined;
            const answered = (typeof response === "string" && response.trim().length > 0
              && Buffer.byteLength(response, "utf8") <= 16 * 1024 && !Object.hasOwn(decision, "arguments"))
              || (Object.hasOwn(decision, "result") && decision.result !== undefined);
            if (decision.approved === false && !answered) refusedAttempts.set(key, toolName);
            resolve(decision);
          },
          release: () => signal?.removeEventListener("abort", drop),
        };
        signal?.addEventListener("abort", drop, { once: true });
        queue.push(entry);
        changed();
      });
    };
  const nameOf = (memberId: string): string => namedTeamMemberName(plan, memberId);
  const execute = async (memberId: string, input: MemberCall): Promise<string> => {
    if (!roster.has(memberId)) throw new TypeError("Executor assignee is outside the team roster.");
    const pair = JSON.stringify([memberId, input.subtaskId]);
    const attempt = (attempts.get(pair) ?? 0) + 1;
    attempts.set(pair, attempt);
    const key = JSON.stringify([memberId, input.subtaskId, attempt]);
    const row = { memberId, subtaskId: input.subtaskId, attempt, kind: input.kind };
    const onAbort = () => {
      const error = messageOfThrown(input.signal?.reason ?? "aborted");
      stoppedAttempts.set(key, wordsOfThrown(input.signal?.reason));
      memberResults[key] = { ...row, status: "cancelled", error: error as string };
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      input.signal?.throwIfAborted();
      const approveTool = approvalHandler(memberId, input.subtaskId, attempt, key, input.signal);
      const outcome = await options.executeMember(memberId, { ...input, attempt, approveTool, ...integrationStream(options.onModelStreamEvent, memberId, input) });
      if (outcome === undefined || outcome === null) throw new Error("Member returned no result.");
      const { output, status } = typeof outcome === "string" ? { output: outcome, status: "completed" as const } : outcome;
      if (status !== "completed") {
        const error = new Error(`Member returned ${status} status.`);
        memberResults[key] = { ...row, status, output, error: error.message };
        throw error;
      }
      if (refusedAttempts.has(key) && !input.signal?.aborted) {
        const error = new Error(REFUSED_ERROR);
        memberResults[key] = { ...row, status: "failed", output, error: error.message };
        throw error;
      }
      if (!input.signal?.aborted) memberResults[key] = { ...row, status, output }; // as given; the society gets it as text
      return textOfValue(output, "\n");
    } catch (error) {
      memberResults[key] ??= { ...row, status: input.signal?.aborted ? "cancelled" : "error", error: messageOfThrown(error) as string };
      // The society hands what it keeps of an error to the members that work next, so no credential goes with it.
      const words = wordsOfThrown(error), shown = credentialFreeText(words); thrownReasons.set(key, plainTeamText(words, candidates));
      throw shown === messageOfThrown(error) && (error instanceof Error || typeof error !== "object") ? error : Object.assign(new Error(shown), error instanceof Error ? { name: error.name } : {});
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
  };
  // A request may take half of the window known for the planner's model (about 4 characters a token); the rest is the member's.
  const cutToWindow = (text: string): string => clipArtifactWithMarker(text, modelContextWindow(options.planner.decompositionProvider).tokens * 2);
  /** Why the member's last attempt at this part, or at joining, did not finish. */
  const troubleOf = (memberId: string, subtaskId: string): TeamTrouble | undefined => {
    const pair = JSON.stringify([memberId, subtaskId]);
    const key = JSON.stringify([memberId, subtaskId, attempts.get(pair)]), row = memberResults[key];
    const named = (toolName: string | undefined): string => toolName ? ` (${toolName})` : "";
    if (refusedAttempts.has(key)) return { denied: true, reason: `the person who was asked denied a step it needed${named(refusedAttempts.get(key))}` };
    if (row === undefined) return undefined;
    if (row.status === "completed") {
      const text = textOfValue(row.output);
      if (SOCIETY_FAILURE_ARTIFACT_MARKERS.some((marker) => text.startsWith(marker))) return { reason: "its answer reads like the error of a failed call, so it does not count as finished" };
      return text.trim() ? undefined : { reason: `it gave no answer${typeof row.output === "object" && row.output !== null ? " that can be read as text" : ""}` };
    }
    // Only the run's own limit is "did not finish": a time-out inside the member's work is that work's error.
    const late = plainTimeout(stoppedAttempts.get(key) ?? "");
    if (late !== undefined) return { reason: unansweredAttempts.has(key) ? `nobody answered its request to allow a step${named(unansweredAttempts.get(key))}, so it ${late}` : `it ${late}` };
    if (row.status === "error") {
      const error = thrownReasons.get(key);
      return { reason: error ? `it stopped with an error: ${error}` : "it stopped with an error that gives no reason" };
    }
    const said = plainTeamText(row.output, candidates);
    return { reason: `${row.status === "cancelled" ? "it was cancelled" : "it said that its part is not complete"}${said ? ` ("${said}")` : ""}` };
  };
  const teamJoin: SocietyTeamJoin = {
    leadId, memberIds: [...roster], nameOf, troubleOf,
    gaps: () => namedTeamGaps(plan, leadId, Object.values(memberResults)
      .flatMap((row) => row.kind === "subtask" && row.status === "completed" && textOfValue(row.output).trim() ? [row.memberId] : [])),
  };
  const settle = async (): Promise<NamedTeamRunResult> => {
    let result: SocietyRunResult;
    let canceled = false;
    let traceRecordError: string | undefined;
    if (outcome.error !== undefined) {
      const snapshot = getAbortedSocietyRunResult(outcome.error.value, societyId);
      if (snapshot === undefined) throw outcome.error.value;
      result = snapshot;
      canceled = true;
      // runSociety's recordTo wrapper records only fulfilled runs, not abort snapshots.
      if (recordTo !== undefined) {
        try {
          await recordInteractionTraceToTraceSink(result.trace, recordTo.sink, recordTo);
        } catch (recordError) {
          traceRecordError = recordError instanceof Error ? recordError.message : String(recordError);
        }
      }
    } else {
      result = outcome.result as SocietyRunResult;
    }
    return {
      teamId, ...(teamRevision !== undefined ? { teamRevision } : {}), runId, ...leftOutPartsOf(result),
      status: result.status, output: canceled ? result.mergedArtifact : result.finalAnswer ?? result.mergedArtifact,
      planSubstituted: result.planSubstituted === true, memberResults: { ...memberResults }, trace: result.trace,
      ...(traceRecordError !== undefined ? { traceRecordError } : {}),
    };
  };
  const outcome: { settled: boolean; result?: SocietyRunResult; error?: { readonly value: unknown } } = { settled: false };
  const society = withTeamStreamForward(options.onModelStreamEvent, () => runSociety(task, candidates, { societyId }, {
    ...withNamedTeamPlan(plan),
    decompositionProvider: options.planner.decompositionProvider,
    // A named roster already describes the work each member can do. Derive its
    // roles locally instead of paying for a serial role-proposal call.
    roles: options.planner.roles ?? deriveRosterRolesFromCandidates(candidates),
    ...(options.maxConcurrentSubtasks !== undefined ? { maxConcurrentSubtasks: options.maxConcurrentSubtasks } : {}),
    // The lead's plan runs as planned: all of its parts, and a chain as a chain.
    termination: { ...options.limits, maxSubtaskRuns: options.limits?.maxSubtaskRuns ?? Number.MAX_SAFE_INTEGER },
    requireChainReason: false,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(recordTo !== undefined ? { recordTo } : {}),
    // Only the team's own members work: a member that failed is never replaced by a made-up one.
    societyLearning: { survivalPressure: false },
    ...{ [SOCIETY_TEAM_JOIN]: teamJoin },
    workerExecutor: (input) => execute(input.assignee, {
      ...input, kind: "subtask",
      context: { ...input.context, wholeRequest: namedTeamBackground(plan, input.subtaskId, cutToWindow) },
    }),
    ...(options.workerExecutorSpendLedgerId !== undefined ? { workerExecutorSpendLedgerId: options.workerExecutorSpendLedgerId } : {}),
    // A named team's integration is a roster member's own call (`executeMember` with `kind: "integration"`), so its
    // integrating step rewrites the parts whatever the society default (SOCIETY_INTEGRATOR_MODE_DEFAULT) is.
    integratorMode: "rewrite",
    integrate: (input) => {
      return execute(input.memberId, {
        kind: "integration", subtaskId: "$integration", societyId: input.societyId,
        objective: `${namedTeamJoinObjective(plan, input, leadId)}\n\n${TEAM_JOIN_PRESERVATION_RULE}`,
        integration: { ...input, joinedArtifact: namedTeamJoinedArtifact(plan, input) }, signal: input.signal,
      });
    },
  }));
  let settledEnvelope: Promise<NamedTeamRunResult> | undefined;
  // Settle as soon as the society ends, so a cancelled run's trace is recorded even when no one resumes it.
  const onSettled = (): void => {
    outcome.settled = true;
    settledEnvelope ??= settle();
    settledEnvelope.catch(() => undefined);
    releaseDropped();
    changed();
  };
  society.then(
    (result) => { outcome.result = result; onSettled(); },
    (error: unknown) => { outcome.error = { value: error }; onSettled(); },
  );
  const run: ApprovalRun = {
    queue,
    nextEnvelope: async () => {
      for (;;) {
        const head = queue[0];
        if (head !== undefined && !head.surfaced) {
          head.surfaced = true;
          pendingApprovals.set(head.pending.approvalId, { run, entry: head });
          return {
            teamId, ...(teamRevision !== undefined ? { teamRevision } : {}), runId, status: "waiting", output: "", planSubstituted: false,
            memberResults: { ...memberResults }, trace: { id: societyId, endpoints: [], events: [], startedAt },
            pendingApproval: head.pending,
          };
        }
        if (outcome.settled && queue.length === 0 && settledEnvelope !== undefined) return settledEnvelope;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
  };
  return run.nextEnvelope();
}

/** Continue a run that runNamedTeam or an earlier resumeNamedTeam returned as "waiting".
 * Call it once per surfaced approval: it applies `decision` to that member tool call (passed to the member
 * runtime unchanged, which validates edits, `response` and `result`) and returns the next envelope, which is
 * another "waiting" envelope or the settled run. `approved: false` without a `response` or `result` refuses the
 * call and fails only that member's subtask. Rejects with TypeError for an unknown or used id, or for a decision
 * without an own boolean `approved` (the approval stays pending then).
 * The wait lives in this process: a restart loses it. `limits.perSubtaskMs` and `limits.maxWallClockMs` keep
 * counting while a decision is pending, and a deadline or abort drops the approval without applying a later
 * decision. A pending approval's registration stays in memory until it is resumed; one that an abort or deadline
 * dropped stays resumable for 10 minutes after the run settles, then its id is unknown.
 */
export function resumeNamedTeam(approvalId: string, decision: ToolApprovalDecision): Promise<NamedTeamRunResult> {
  const registered = typeof approvalId === "string" ? pendingApprovals.get(approvalId) : undefined;
  if (registered === undefined) return Promise.reject(new TypeError("No pending team approval has this id."));
  if (typeof decision !== "object" || decision === null || Array.isArray(decision) || !Object.hasOwn(decision, "approved")
    || typeof (decision as { approved?: unknown }).approved !== "boolean") {
    return Promise.reject(new TypeError("A decision needs an own boolean approved field."));
  }
  pendingApprovals.delete(approvalId);
  const { run, entry } = registered;
  if (entry.live) {
    const index = run.queue.indexOf(entry);
    if (index >= 0) run.queue.splice(index, 1);
    entry.release();
    entry.resolve(decision);
  }
  return run.nextEnvelope();
}

import { modelContextWindow } from "./model-context-window.js";
import { forwardedModelStreamNamespace, withModelStreamForward } from "./model-stream-forward.js";
import {
  createNamedTeamPlan, namedTeamBackground, namedTeamGaps, namedTeamJoinedArtifact, namedTeamJoinObjective, namedTeamMemberName,
  withNamedTeamPlan,
} from "./named-team-plan.js";
import type { ModelStreamEvent } from "./types.js";

/** What a team run's `onModelStreamEvent` hears: a member's event with its model turn, model and namespace (`["member:<memberId>", ...inner]`). */
export type NamedTeamModelStreamHandler = (event: ModelStreamEvent, context: { readonly turn: number; readonly model: string; readonly ns: readonly string[] }) => void | Promise<void>;

/** Runs the society with the team's listener as the target for its members' forwarded events (ns `["member:<id>", ...inner]`). */
function withTeamStreamForward<T>(handler: NamedTeamModelStreamHandler | undefined, run: () => T): T {
  if (handler === undefined) return withModelStreamForward(undefined, run);
  return withModelStreamForward((event, from) => hearTeamEvent(handler, event, { turn: from.turn, model: from.model, ns: forwardedModelStreamNamespace(from) }), run);
}

/** A listener that throws must not fail the member run that produced the event. */
function hearTeamEvent(handler: NamedTeamModelStreamHandler, event: ModelStreamEvent, context: Parameters<NamedTeamModelStreamHandler>[1]): void | Promise<void> {
  try {
    return Promise.resolve(handler(event, context)).catch(() => undefined);
  } catch { return; }
}

/** The integrating member's stream sink: the society hands a subtask member its own, but not the host's `integrate` step. Only the team's own listener is consulted. */
function integrationStream(handler: NamedTeamModelStreamHandler | undefined, memberId: string, input: { readonly kind: string }): { readonly onModelStreamEvent?: RuntimeModelStreamEventHandler } {
  if (input.kind !== "integration" || handler === undefined) return {};
  return {
    onModelStreamEvent: (event, context) => {
      const inner = context.ns !== undefined && context.ns.length > 0;
      if (context.streaming === false || (event as { metadata?: { synthetic?: unknown } }).metadata?.synthetic === true) return undefined;
      return hearTeamEvent(handler, event, { turn: context.turn, model: context.model, ns: [`member:${memberId}`, ...(inner ? context.ns! : [])] });
    },
  };
}

/** The planner's parts that were left out as repeats of another part, in the runtime's own sentences. None when the plan was replaced: then no planned part ran. */
function leftOutPartsOf(result: SocietyRunResult): { readonly leftOutParts?: readonly string[] } {
  if (result.planSubstituted === true) return {};
  const leftOutParts = (result.decompositionDiagnostics ?? [])
    .filter((diagnostic) => diagnostic.code === "child-rejected-duplicate-objective")
    .map((diagnostic) => diagnostic.message);
  return leftOutParts.length > 0 ? { leftOutParts } : {};
}
