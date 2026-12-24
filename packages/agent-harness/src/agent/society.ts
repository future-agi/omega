// Society mode — one concern: run one task as a SOCIETY whose members all execute through the SAME
// composed harness runner (organs, toolkit, sandbox, governance identical to the single-agent path).
//
// Seam (audited): core's `runSociety(goal, candidates, policy, options)` accepts
// `options.workerExecutor` — the pluggable member executor (society-runtime.ts:794). There is no
// "pass a runtime in" API; sharing the composed agent happens by CLOSING OVER the harness runner
// here. Decomposition/merging stay core's; each member subtask becomes one `runTask` call whose
// artifact text is the member's terminal answer. Members one at a time share the task workdir; members at the same
// time each work in core's copy of it; sessionIds, one per member (per part at a width above 1), keep memory scopes apart.

import { mkdir, rmdir } from "node:fs/promises";
import { resolve } from "node:path";
import { completionContractReceiptToJson, createCapabilityScorerProvider, createSocietyExecutorAskTools, createSocietyPhaseTiming, dedupeSubtasksByObjective, getAbortedSocietyRunResult, keepInternalCallsOnGenerate, LocalSandbox, priceTokensUsd, resolveFanOutConcurrency, runSociety, SOCIETY_INTEGRATOR_MODE_DEFAULT, societyExecutorAskNote, societyRequiredOutputsVerifier, type ModelProvider, type ModelRequest, type ModelResponse, type OmegaSpendBudgetLedger, type SocietyCandidate, type SocietyCompletionCheckDecision, type SocietyCompletionCheckInput, type SocietyIntegrationInput, type SocietyIntegrationPart, type SocietyIntegrationVerifier, type SocietyIntegratorMode, type SocietyMemberApproval, type SocietyRunResult, type SocietyRunTelemetry, type SocietyTelemetryFigure, type SocietyTelemetrySpend, type SocietyWorkDirectoryReport, type ToolDefinition } from "@omega/core";
import type { AgentRunner, AgentSeedFile, AgentSocietyTelemetry, AgentSocietyTelemetrySpend, AgentSocietyWork, AgentTaskCheckReceipt, AgentTaskCompletionCheck, AgentTaskCompletionVerdict, AgentTaskInput, AgentTaskResult, AgentUsage } from "./contract.js";
import type { SocietyConfig } from "./profiles.js";
import { JsonlFileTraceSink } from "./trace.js";
import { createRemoteA2aMemberRunner, type RemoteA2aMember, type RemoteA2aMemberOptions, type SocietyMember } from "./remote-a2a-member.js";
import { plannerTurns, taskHistory, withEarlierTurns } from "./task-history.js";

/**
 * The default three-role roster, one candidate per role of core's fixed set (`FIXED_SOCIETY_ROLES`: researcher,
 * implementer, critic). A society run on it keeps those roles (`roleSource: "fixed"`): core would otherwise spend a
 * model call per task proposing roles from the goal that this roster was not built for.
 */
export const DEFAULT_SOCIETY_CANDIDATES: readonly SocietyCandidate[] = [
  { id: "harness:researcher", name: "Researcher", capabilities: "Investigates, reads, gathers evidence, verifies facts." },
  { id: "harness:implementer", name: "Implementer", capabilities: "Executes changes: writes files, runs commands, builds artifacts." },
  { id: "harness:critic", name: "Critic", capabilities: "Adversarially reviews work, finds flaws, verifies against the goal." }
];

/**
 * Society clocks sized for harness members. Core's defaults (60 s for the whole run, 180 s per subtask)
 * assume one model call per subtask, but a harness member is a whole agent loop of up to `maxTurns`
 * model and tool turns. On gemini-3.5-flash one member took 30–77 s on small MBPP tasks, so core's 60 s
 * clock stopped the society before its second member finished (`terminatedBy: "maxWallClockMs:60000"`).
 * The task's AbortSignal, threaded into the society below, still ends a run sooner.
 *
 * A member's deadline defaults to the run clock. A deadline cannot stop a member mid-loop (the runner only
 * marks its result canceled), and core dispatches the next independent subtask once a timed-out member is
 * marked abandoned. A member deadline shorter than the run clock therefore let a second member start in
 * the shared workdir while the first was still writing there. With equal clocks a member's deadline comes
 * only when the run's does, and core then dispatches nothing more.
 */
export const HARNESS_SOCIETY_MAX_WALL_CLOCK_MS = 30 * 60_000;
export const HARNESS_SOCIETY_PER_SUBTASK_MS = HARNESS_SOCIETY_MAX_WALL_CLOCK_MS;

export interface RunSocietyTaskOptions {
  /** The composed single-agent runner every member executes through. */
  readonly runner: AgentRunner;
  /**
   * The same runner, with tools to add to the member's toolkit for that run only. With it, a member of a society
   * whose `config.askMember` is not `false` gets `ask_member` (the society's `context.askMember`); without it, the member
   * runs through `runner` and its goal says, in one line, that it cannot ask.
   */
  readonly memberRunner?: (task: AgentTaskInput, memberTools: readonly ToolDefinition[]) => Promise<AgentTaskResult>;
  /** Provider for decomposition/merging (the society's own model calls). */
  readonly provider: ModelProvider;
  readonly config: SocietyConfig;
  readonly spendLedger?: OmegaSpendBudgetLedger;
  readonly candidates?: readonly SocietyCandidate[];
  /** Host-owned mixed roster: existing local candidates or remote A2A members, each remote one running one part at a time. Use instead of candidates. */
  readonly members?: readonly SocietyMember[];
  /** Host-only transport and credential admission; never passed to a local worker or the planner. */
  readonly remoteA2aDeps?: Omit<RemoteA2aMemberOptions, "deadlineAtMs" | "maxWallClockMs">;
  /**
   * The society's `memberApproval` (core's `SocietyRuntimeOptions.memberApproval`). A member's `ask_member` call
   * (its `context.askMember`) waits for these settings when they require approval for it, before the addressee
   * runs; a refusal is the tool's failed result. Unset, the asks need none; the member's own tools still run under
   * the profile's governance. `createHarnessAgent` sets none.
   */
  readonly memberApproval?: SocietyMemberApproval;
  /**
   * Lets core run a member again to revise its draft with a peer's reply (core's `peerReviewExecutorRevision`). Only
   * then does `config.maxPeerRounds` reach `runSociety`: without a revision the reply cannot change the member's
   * artifact, so no peer is asked and, if a round was asked for, `transcriptRef.peerReview` says why. `createHarnessAgent` sets none.
   */
  readonly peerReviewExecutorRevision?: boolean;
}

/**
 * Run one bench/CLI task as a society. Returns an AgentTaskResult in the SAME contract shape as the
 * single-agent path, so the bench scores it as just another arm (`--profile society`); it also lists the
 * members' composition attestations. Member stats are aggregated honestly: turns/toolCalls/usage are SUMS
 * across members; status is completed iff the society produced a merged artifact and the team's spend budget or call
 * limit refused no call and no member's start (then budget_exhausted), and canceled when the task's signal aborted the run (the work is kept).
 * When members work in their own copies of the task's workdir (a width above 1 with a workdir), the answer is core's final
 * answer and the run is completed when core's run is, or would be but for core's own fallback lanes (societyWork.planSubstituted);
 * else it fails, its error the sentence (openConflictError) on a path members changed differently and the integrating run did not
 * settle, also in its answer unless a cancel or a limit ended the run first, or else core's line for each part not done (notDoneError).
 */
export async function runSocietyTask(task: AgentTaskInput, options: RunSocietyTaskOptions): Promise<AgentTaskResult> {
  // At most 32 members at the same time (core's OMEGA_FAN_OUT_MAX_CONCURRENCY), the cap the chat's society lanes have:
  // resolveFanOutConcurrency refuses any other value with a RangeError that says the range, before the society plans
  // or calls a model. Checked only when set: unset, core's default of 1 runs the members one after another.
  const maxConcurrentSubtasks = options.config.maxConcurrentSubtasks === undefined
    ? undefined
    : resolveFanOutConcurrency(options.config.maxConcurrentSubtasks, "maxConcurrentSubtasks");
  const startedAtMs = Date.now();
  // The task's earlier turns (a multi-turn caller's history): the planner plans with them in view, and every local
  // member run, the integrating run too, starts from them, as a single run does (core's RunInput.history). A remote A2A
  // member's runner sends its goal only (remote-a2a-member.ts).
  const history = taskHistory(task), carriedHistory = history !== undefined ? { history: [...history] } : {};
  const memberResults: AgentTaskResult[] = [], memberRuns: SocietyMemberRun[] = [], fixRuns = new Set<SocietyMemberRun>();
  let memberSeq = 0;
  const societyId = `harness-society-${task.taskId}`;
  const traceFile = task.metadata?.["traceFile"];
  const phaseSink = typeof traceFile === "string" ? new JsonlFileTraceSink(traceFile) : undefined;
  const timing = createSocietyPhaseTiming(phaseSink, societyId), endTask = timing.start("task");
  let integrationAttempt = 0;
  try {
  const maxWallClockMs = options.config.maxWallClockMs ?? HARNESS_SOCIETY_MAX_WALL_CLOCK_MS;
  if (options.members !== undefined && options.candidates !== undefined) throw new TypeError("Use members or candidates, not both.");
  // A new session per remote member per society invocation, even when the caller reuses task/session ids; one part at a time.
  const remoteRunners = new Map<string, AgentRunner>(), memberIds = new Set<string>();
  const candidates = options.members?.map((member): SocietyCandidate => {
    const claim = (id: string) => {
      if (!id.trim() || memberIds.has(id)) throw new TypeError("Society members require nonempty, unique ids (duplicate member identity).");
      memberIds.add(id);
    };
    // A type guard narrows the SocietyMember union in both branches (an aliased or negated && check does not).
    if (!isRemoteA2aMember(member)) { claim(member.id); return member; }
    const id = member.name;
    claim(id);
    remoteRunners.set(id, onePartAtATime(createRemoteA2aMemberRunner(member, {
      ...options.remoteA2aDeps, deadlineAtMs: startedAtMs + maxWallClockMs,
      maxWallClockMs: options.config.perSubtaskMs ?? maxWallClockMs
    })));
    return { id, name: member.name, capabilities: member.description };
  }) ?? options.candidates, roster = rosterOf(options.config, candidates); // the passed roster, or SocietyConfig.seats
  // A peer round with no revision would cost its wait and leave the member's artifact as it was.
  const revisionWired = options.peerReviewExecutorRevision === true;
  // Core's own check on the count, made here too: a count withheld from runSociety never reaches it.
  const maxPeerRounds = options.config.maxPeerRounds ?? 0;
  if (!Number.isSafeInteger(maxPeerRounds) || maxPeerRounds < 0) throw new RangeError(`maxPeerRounds must be a non-negative integer, got ${String(options.config.maxPeerRounds)}.`);
  const verifierOnly = integratorModeOf(options.config) === "verifier-only"; // core's SOCIETY_INTEGRATOR_MODE_DEFAULT unless the config sets it

  let result: SocietyRunResult | undefined, abortReason: string | undefined;
  const width = societyWidthOf(options, maxConcurrentSubtasks);
  // The caller's parts (SocietyConfig.parts) are the team's whole plan, checked here, before anything is seeded, planned or
  // asked of a model; unset, the planner plans.
  const givenPlan = givenPartsPlan(Object.getOwnPropertyDescriptor(options.config, "parts")?.value as SocietyConfig["parts"], roster ?? defaultRoster(width), societyMaxSubtaskRuns(options.config));
  // Members that run at the same time with a task workdir: core gives each part of a wave of two or more its own copy
  // of the workdir and merges the copies after the wave (core's `workDirectory`). Undefined at a width of 1, held or not.
  const workDirectory = task.workdir !== undefined && ranTogether(width) ? task.workdir : undefined;
  // The team's share and limit (SocietyConfig.memberTurnShares, maxModelCalls), checked before the society plans.
  const memberTurnShares = wholeCountOf(options.config.memberTurnShares, "memberTurnShares");
  const maxModelCalls = wholeCountOf(options.config.maxModelCalls, "maxModelCalls");
  const taskTurns = task.maxTurns ?? options.defaultMaxTurns;
  if (memberTurnShares !== undefined && taskTurns === undefined) throw new RangeError("memberTurnShares needs the task's turns: set the task's maxTurns, or defaultMaxTurns.");
  // With copies, the task's seed files go into its workdir before any copy is made, so every copy holds them, and no
  // member run writes them. At a width of 1 the first member run writes them, as before.
  const endSeed = workDirectory === undefined ? undefined : timing.start("seed");
  if (workDirectory !== undefined && task.seedFiles !== undefined && task.seedFiles.length > 0 && !(await seedWorkdir(workDirectory, task.seedFiles))) {
    return {
      taskId: task.taskId, status: "failed", output: "", turns: 0, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [],
      startedAtMs, endedAtMs: Date.now(), error: "workspace seeding failed", ...memberRunFields(width, [])
    };
  }
  // With copies, the folder beside the task's workdir that core makes the copies and keeps the members' versions in.
  const beside = workDirectory !== undefined ? await besideWorkdir(workDirectory) : undefined;
  endSeed?.("success");
  // The society's own model calls, counted and their usage summed, when the result reports them or a share or limit needs them.
  const meter = options.societyOwnUsage === true || memberTurnShares !== undefined || maxModelCalls !== undefined ? meterSocietyCalls(options.provider) : undefined;
  const societyProvider = meter?.provider ?? options.provider;
  // Core's dispatch admission, only for a team with a spend budget or a call limit: no member starts once either is used up.
  const block = options.spendLedger !== undefined || maxModelCalls !== undefined
    ? teamWorkBlock(options.spendLedger, maxModelCalls === undefined ? undefined : { limit: maxModelCalls, calls: options.modelCalls ?? meter!.calls, ...(options.modelCallRefused !== undefined ? { refused: options.modelCallRefused } : {}) })
    : undefined;
  let memberTurns: number | undefined; // A member run's maxTurns: the task's, or its share, worked out when the first member starts.
  // With copies, core's integrating step is one harness run in the merged workdir, as the member core names, told the
  // parts, the parts not done and the paths not merged; the task's completion check reads that run's receipt for the
  // task's required outputs (core's completion contract, which the runner applies to a task's requiredOutputs).
  let integrating: IntegratingRun | undefined;
  // The integrating runs, the verifier's calls (verifier-only) and the required outputs its latest call checked, for the telemetry.
  let rewriteCalls = 0, verifyCalls = 0, checksRun = 0;
  const integrate = async (input: SocietyIntegrationInput): Promise<string> => {
    rewriteCalls += 1;
    integrating = { parts: input.parts };
    const memberTask: AgentTaskInput & { readonly sessionId: string } = {
      taskId: `${task.taskId}/${INTEGRATING_RUN}`,
      goal: integratingGoal(input),
      ...(input.workDirectory !== undefined ? { workdir: input.workDirectory } : {}),
      ...(task.allowedTools !== undefined ? { allowedTools: task.allowedTools } : {}),
      ...(memberTurns !== undefined ? { maxTurns: memberTurns } : {}),
      ...(task.requiredOutputs !== undefined ? { requiredOutputs: task.requiredOutputs } : {}),
      ...carriedHistory,
      sessionId: memberSessionId(task, input.memberId, INTEGRATING_RUN, width),
      signal: input.signal,
      metadata: { ...(task.metadata ?? {}), societyMember: input.memberId, subtaskId: INTEGRATING_RUN, ...(phaseSink !== undefined ? { societyId, societyRunId: timing.runId, societyAttempt: ++integrationAttempt } : {}) }
    };
    // Core may name an idle remote member; workspace integration and its output receipt still need the local runner.
    const run = await options.runner(memberTask);
    memberResults.push(run);
    memberRuns.push(memberRunRow(INTEGRATING_RUN, input.memberId, memberTask.sessionId, run));
    integrating = { parts: input.parts, ...(run.completionContract !== undefined ? { receipt: run.completionContract } : {}) };
    return run.output;
  };
  // Verifier-only (`config.integratorMode`): core makes no integrating run, joins the parts and calls this, which checks
  // the task's required outputs in the merged workdir with no model call; its receipt is the one the completion check reads.
  const checkRequiredOutputs = societyRequiredOutputsVerifier(task.requiredOutputs ?? []);
  const integrationVerifier: SocietyIntegrationVerifier = async (input) => {
    verifyCalls += 1;
    integrating = { parts: input.parts };
    checksRun = 0; // This call's own count, also when the check throws or is aborted.
    const verdict = await checkRequiredOutputs(input);
    checksRun = verdict.checksRun ?? 0;
    integrating = { parts: input.parts, ...(verdict.receipt !== undefined ? { receipt: completionContractReceiptToJson(verdict.receipt) } : {}) };
    return verdict;
  };
  const checksRequiredOutputs = task.requiredOutputs !== undefined && task.requiredOutputs.length > 0;
  // A task that names no required outputs: the check passes only when the integrating run settled every conflict, by
  // core's own rule on its record of that run's writes (settledByIntegratingRun); with required outputs, theirs decides.
  const ownCheck = checksRequiredOutputs ? () => requiredOutputsCheck(integrating) : settledByIntegratingRun, teamCheck = teamTaskCheckFor(task), completionCheck = teamCompletionCheck(workDirectory !== undefined ? ownCheck : undefined, teamCheck); // and the task's own check, at any width (teamCompletionCheck)
  try {
    result = await runSociety(
      task.goal,
      roster ?? defaultRoster(width),
      { societyId },
      {
        ...(phaseSink !== undefined ? { phaseTrace: { sink: phaseSink, runId: timing.runId } } : {}),
        ...(block !== undefined ? { getWorkBlockReason: block.check } : {}),
        workerProvider: societyProvider,
        // The planner's request carries the task's earlier turns between its instructions and the goal (withEarlierTurns).
        decompositionProvider: givenPlan ?? withEarlierTurns(societyProvider, plannerTurns(history)), ...(givenPlan !== undefined ? { decompositionAuthority: "fixed" as const } : {}),
        // The default roster is the fixed role set; a host's own candidates get roles proposed from the goal.
        ...(roster === undefined ? { roleSource: "fixed" as const } : seatFormation(options.config)),
        termination: {
          maxWallClockMs,
          perSubtaskMs: options.config.perSubtaskMs ?? maxWallClockMs, ...(Object.getOwnPropertyDescriptor(options.config, "maxSubtaskRuns")?.value !== undefined ? { maxSubtaskRuns: societyMaxSubtaskRuns(options.config) } : {})
        },
        ...(task.signal !== undefined ? { signal: task.signal } : {}),
        ...(options.spendLedger !== undefined ? { workerExecutorSpendLedgerId: options.spendLedger.id } : {}),
        ...(revisionWired ? { peerReviewExecutorRevision: true, ...(options.config.maxPeerRounds !== undefined ? { maxPeerRounds: options.config.maxPeerRounds } : {}) } : {}),
        // Core's default: members can ask each other (bounded: 2 asks per subtask, 60 s a reply); `society.askMember: false` turns it off.
        ...(options.config.askMember !== undefined ? { askMember: options.config.askMember } : {}),
        // Members of one wave working at the same time, at the width that runs (societyWidthOf); unset, core runs them one after another.
        ...(width !== undefined ? { maxConcurrentSubtasks: width.ran } : {}), ...(options.config.requireChainReason !== undefined ? { requireChainReason: options.config.requireChainReason } : {}), // above a width of 1 core refuses a chain without its reason and runs its fallback lanes; `society.requireChainReason: false` runs it as a team, each step on its member in chain order
        // Members at the same time with a task workdir: each part in core's copy, made beside the workdir and merged after
        // its wave, then integrated by one harness run and checked. Never at a width of 1.
        ...(workDirectory !== undefined
          // The mode this team resolved, stated either way: core's own default would turn an unstated rewrite into verifier-only.
          ? { workDirectory, memberWorkDirectories: { parentDirectory: beside!.path }, integrate,
            integratorMode: verifierOnly ? "verifier-only" as const : "rewrite" as const, ...(verifierOnly ? { integrationVerifier } : {}) }
          : {}), ...(completionCheck !== undefined ? { completionCheck } : {}),
        ...(options.memberApproval !== undefined ? { memberApproval: options.memberApproval } : {}),
        // The harness is an ablation surface, so both society planes stay off here although core turns them on by
        // default: the control arm runs without learning or the capability plane, as before. Survival pressure is
        // the one arm: societyLearning is enabled ONLY to reach it, with role optimization, tool need and
        // specialization turned off. It differs from the control in survival pressure and in what learning still
        // does with those off: it scores each wave onto the result and trace, and adds a weak-task line to an
        // underperforming member's later instructions.
        capabilityPlane: { enabled: false },
        ...(options.config.survivalPressure !== undefined
          ? {
              societyLearning: {
                enabled: true as const,
                applyRoleOptimization: false,
                applyToolNeed: false,
                applySpecialization: false,
                survivalPressure: {
                  enabled: true as const,
                  carryingCapacity: options.config.survivalPressure.carryingCapacity
                }
              }
            }
          : { societyLearning: { enabled: false } }),
        workerExecutor: async ({ subtaskId, objective, assignee, meshInbox, context, signal, attempt }) => {
          const remoteRunner = remoteRunners.get(assignee); if (teamCheck !== undefined && !teamCheck.parts.has(subtaskId)) teamCheck.parts.set(subtaskId, objective); // the plan's parts, for the task's check
          if (remoteRunner === undefined) memberSeq += 1; // Remote turns cannot seed a local workspace.
          memberTurns ??= memberTurnShares === undefined ? task.maxTurns : Math.max(1, Math.floor((taskTurns! - meter!.calls()) / memberTurnShares));
          // ask_member: the society's ask, added to this member's toolkit for its run. A member that cannot ask
          // is told why in one line of its goal.
          const askTools = remoteRunner === undefined && options.memberRunner !== undefined ? createSocietyExecutorAskTools(context) : [];
          const askNote = societyExecutorAskNote(context, askTools.length > 0, "this member's runner does not offer the ask_member tool");
          const memberTask: AgentTaskInput & { readonly sessionId: string } = {
            taskId: `${task.taskId}/${subtaskId}`,
            goal: composeMemberGoal(objective, meshInbox, context.dependencyContext, askNote),
            // The part's own copy while its wave runs parts at the same time, else the task's workdir (core's context).
            ...(task.workdir !== undefined ? { workdir: context.workDirectory ?? task.workdir } : {}),
            ...(remoteRunner === undefined && task.seedFiles !== undefined && memberSeq === 1 && workDirectory === undefined ? { seedFiles: task.seedFiles } : {}),
            ...(task.allowedTools !== undefined ? { allowedTools: [...task.allowedTools, ...askTools.map((tool) => tool.name)] } : {}),
            ...(memberTurns !== undefined ? { maxTurns: memberTurns } : {}),
            ...carriedHistory,
            sessionId: memberSessionId(task, assignee, subtaskId, width),
            // Core's member signal: the task's signal plus this member's own deadline.
            ...(signal !== undefined ? { signal } : task.signal !== undefined ? { signal: task.signal } : {}),
            metadata: { ...(task.metadata ?? {}), societyMember: assignee, subtaskId, ...(phaseSink !== undefined ? { societyId, societyRunId: timing.runId, societyAttempt: attempt ?? 1 } : {}) }
          };
          const memberResult = remoteRunner !== undefined
            ? await remoteRunner(memberTask)
            : options.memberRunner !== undefined
              ? await options.memberRunner(memberTask, askTools)
              : await options.runner(memberTask);
          memberResults.push(memberResult);
          const row = memberRunRow(subtaskId, assignee, memberTask.sessionId, memberResult);
          memberRuns.push(row);
          // A fix call (core's one fix round, context.fixRound) is an ordinary member run; its row is in no wave.
          if (context.fixRound !== undefined) fixRuns.add(row);
          // Empty output ⇒ the member did NOT complete (the runner's status mapping guarantees this).
          // Use core's own `worker-error:<subtask>:<member>:<message>` convention so classifyArtifact
          // records a real failure — a bracketed prose marker would classify as "done", making every
          // member look successful to society-learning/survival-pressure fitness no matter what happened.
          return memberResult.output.length > 0
            ? memberResult.output
            : `worker-error:${subtaskId}:${assignee}:member ended ${memberResult.status}${memberResult.error !== undefined ? `: ${memberResult.error}` : ""}`;
        }
      }
    );
  } catch (error) {
    // Core rejects an aborted run; that is its documented contract. The only signal passed in is this task's,
    // so its abort is this runner's to absorb: resolve canceled with the members' recorded work and core's
    // snapshot, as the AgentRunner contract asks, instead of losing every member's turns, tokens and output.
    if (task.signal?.aborted !== true) throw error;
    result = getAbortedSocietyRunResult(error, societyId);
    abortReason = error instanceof Error ? error.message : String(error);
  } finally {
    block?.dispose();
    // Core removes every copy; a folder of the members' versions keeps the folder beside the workdir, else it goes.
    const endCleanup = timing.start("cleanup");
    if (beside?.made === true) await rmdir(beside.path).catch((error: unknown) => endCleanup(typeof error === "object" && error !== null && (error as { readonly code?: unknown }).code === "ENOTEMPTY" ? "success" : "failure"));
    endCleanup("success");
  }
  const endedAtMs = Date.now();
  const mergedArtifact = result?.mergedArtifact ?? "";
  const report = workDirectory !== undefined ? result?.workDirectory : undefined;
  // Conflicts the integrating run settled on a task with no required outputs: counted, and said in the answer's line.
  const settled = report !== undefined && !checksRequiredOutputs ? settledWithoutCheck(report) : [];
  // With copies the answer is core's final answer: the integrated answer, with a note for each part not done, each path
  // not merged and a completion check that did not pass, and the line on conflicts settled without a check.
  const output = workDirectory !== undefined ? withSettledLine(result?.finalAnswer ?? mergedArtifact, report, settled) : mergedArtifact;
  // Stopped at the team's spend budget or call limit (core's terminatedBy is the admission's reason), or a call refused at
  // either during the run: budget_exhausted, never completed, with the work done kept in the output and the rows.
  const stoppedError = block?.stoppedError(result?.terminatedBy);
  const conflictError = report !== undefined && !settledButForTaskCheck(teamCheck, result) ? openConflictError(report, options.taskFolderMadeByRun === true) : undefined, notDone = workDirectory !== undefined && task.signal?.aborted !== true ? notDoneError(result) : undefined, checkError = teamCheckError(teamCheck, result);
  const memberExecutionCompositionAttestations = memberResults.flatMap((member) =>
    member.executionCompositionAttestation === undefined ? [] : [member.executionCompositionAttestation]
  );

  const ledgerSpend = options.spendLedger?.snapshot();
  const societyOwnUsage = meter?.usage();
  const usageTotals = memberResults.reduce(
    (acc, r) => ({
      inputTokens: acc.inputTokens + (r.usage?.inputTokens ?? 0),
      outputTokens: acc.outputTokens + (r.usage?.outputTokens ?? 0),
      totalTokens: acc.totalTokens + (r.usage?.totalTokens ?? 0),
      known: acc.known || r.usage !== undefined
    }),
    { inputTokens: 0, outputTokens: 0, totalTokens: 0, known: false }
  );
  // Only when members ran at the same time (a width above 1): a result at a width of 1, or held at 1, is as it was.
  const societyTelemetry = ranTogether(width)
    ? teamTelemetryOf(memberRuns, result?.telemetry, options.provider.id, remoteRunners, verifierOnly && workDirectory !== undefined
      ? { verifyCalls, rewriteCalls, checksRun, conflictPaths: new Set((report?.conflicts ?? []).filter((conflict) => conflict.resolved !== true).map((conflict) => conflict.path)).size }
      : undefined)
    : undefined;

  const taskResult: AgentTaskResult = {
    taskId: task.taskId,
    status: abortReason !== undefined ? "canceled" : stoppedError !== undefined ? "budget_exhausted"
      : (workDirectory !== undefined ? result?.status === "completed" || completedButForSubstitution(result) : mergedArtifact.length > 0 && result?.completionCheck?.passed !== false) ? "completed" : task.signal?.aborted === true ? "canceled" : "failed",
    output: conflictError === undefined || abortReason !== undefined || stoppedError !== undefined ? output : output.length > 0 ? `${output}\n\n${conflictError}` : conflictError,
    ...(abortReason !== undefined ? { error: `society aborted: ${abortReason}` } : stoppedError !== undefined ? { error: stoppedError } : conflictError !== undefined ? { error: withCheckError(conflictError, checkError) } : notDone !== undefined ? { error: withCheckError(notDone, checkError) } : checkError !== undefined ? { error: capitalized(checkError), failureCode: TASK_CHECK_FAILED_CODE } : {}),
    turns: memberResults.reduce((s, r) => s + r.turns, 0),
    toolCalls: memberResults.reduce((s, r) => s + r.toolCalls, 0),
    toolsUsed: [...new Set(memberResults.flatMap((r) => r.toolsUsed))],
    toolFailures: memberResults.reduce((s, r) => s + r.toolFailures, 0),
    ...(ledgerSpend !== undefined
      ? {
          usage: {
            inputTokens: ledgerSpend.inputTokens,
            outputTokens: ledgerSpend.outputTokens,
            totalTokens: ledgerSpend.totalTokens,
            costUsd: ledgerSpend.usd
          }
        }
      : usageTotals.known
      ? {
          usage: {
            inputTokens: usageTotals.inputTokens,
            outputTokens: usageTotals.outputTokens,
            totalTokens: usageTotals.totalTokens
          }
        }
      : {}),
    ...(societyOwnUsage !== undefined ? { societyOwnUsage } : {}),
    ...(societyTelemetry !== undefined ? { societyTelemetry } : {}),
    artifacts: memberResults.flatMap((r) => r.artifacts),
    startedAtMs,
    endedAtMs,
    ...memberRunFields(width, workDirectory !== undefined ? memberRunsWithWork(memberRuns, fixRuns, result) : memberRuns),
    ...(workDirectory !== undefined ? { societyWork: societyWorkOf(result, settled.length) } : {}), ...(teamCheck !== undefined && (teamCheck.checks > 0 || result?.completionCheck !== undefined) ? { taskCheck: teamCheckReceipt(teamCheck, result) } : {}),
    ...(memberExecutionCompositionAttestations.length > 0
      ? { societyMemberExecutionCompositionAttestations: memberExecutionCompositionAttestations }
      : {}),
    transcriptRef: {
      society: result ?? null,
      members: memberResults.map((r) => r.transcriptRef),
      ...(!revisionWired && maxPeerRounds > 0 ? { peerReview: { type: "society-peer-review-not-run", reason: "noRevisionExecutor", maxPeerRounds } } : {})
    }
  };
  if (societyTelemetry !== undefined) timing.report("society.task-spend", societyTelemetry);
  endTask(taskResult.status === "canceled" ? "abort" : taskResult.status === "completed" ? "success" : "failure");
  return taskResult;
  } finally { timing.close(task.signal?.aborted ? "abort" : "failure"); }
}

/**
 * `societyTelemetry`: each member run's tokens and dollars from its own result's usage, the integrating runs' summed, the
 * society's own coordination calls from core (`SocietyRunResult.telemetry.coordination`), and their total. A run whose
 * result reports no usage is `"unknown"`, never 0; a cost a local run does not report is priced from its tokens at
 * `modelId`'s built-in price (`priceTokensUsd`), else `"unknown"` (a remote member's model is not known here). The
 * harness's own completion check makes no model call; judge calls core counted (`verifier`) are carried and added in.
 * Verifier-only (`wiring`), the integrator entry is there whether or not the step ran: its figures are the integrating
 * runs' (there are none, and the required-outputs check makes no model call, so they are a known 0) and it says which
 * path ran (`SocietyIntegratorWiring`), with the verifier's and the integrating runs' counts taken where they are made,
 * and how many distinct paths members changed differently were left unsettled (`memberConflictPaths`, a count only).
 */
function teamTelemetryOf(runs: readonly SocietyMemberRun[], core: SocietyRunTelemetry | undefined, modelId: string, remote: ReadonlyMap<string, AgentRunner>,
  wiring?: { readonly verifyCalls: number; readonly rewriteCalls: number; readonly checksRun: number; readonly conflictPaths: number }): AgentSocietyTelemetry {
  const spendOf = (usage: AgentUsage | undefined, priceAs: string | undefined): AgentSocietyTelemetrySpend => {
    if (usage === undefined) return { tokens: { input: "unknown", output: "unknown", total: "unknown" }, costUsd: "unknown" };
    const estimate = usage.costUsd === undefined && priceAs !== undefined ? priceTokensUsd(usage.inputTokens, usage.outputTokens, priceAs) : undefined;
    const costUsd = usage.costUsd ?? estimate;
    return {
      tokens: { input: usage.inputTokens, output: usage.outputTokens, total: usage.totalTokens },
      costUsd: costUsd ?? "unknown",
      ...(costUsd !== undefined && costUsd > 0 ? { costSource: estimate !== undefined ? "estimated" as const : "reported" as const } : {}),
    };
  };
  const attempts = new Map<string, number>();
  const members = runs.filter((run) => run.subtaskId !== INTEGRATING_RUN).map((run) => {
    const attempt = (attempts.get(run.subtaskId) ?? 0) + 1;
    attempts.set(run.subtaskId, attempt);
    return { partId: run.subtaskId, memberId: run.memberId, attempt, status: run.status, ...spendOf(run.usage, remote.has(run.memberId) ? undefined : modelId) };
  });
  const integrating = runs.filter((run) => run.subtaskId === INTEGRATING_RUN);
  const integrator = wiring !== undefined
    ? {
        memberId: core?.integrator?.memberId ?? integrating.at(-1)?.memberId ?? "unknown",
        runs: core?.integrator?.runs ?? wiring.verifyCalls,
        ...addTeamTelemetry(integrating.map((run) => spendOf(run.usage, modelId))),
        integratorMode: "verifier-only" as const,
        integratorRan: core?.integrator?.integratorRan ?? wiring.verifyCalls > 0,
        integratorVerifyCalls: wiring.verifyCalls,
        integratorRewriteCalls: wiring.rewriteCalls,
        memberConflict: wiring.conflictPaths > 0,
        memberConflictPaths: wiring.conflictPaths,
        // Verified only when the verifier checked at least one of the task's required outputs.
        // Core's figures for the last pass when it reports them (it resets them per pass and knows whether the pass
        // integrated); the harness's own count of its verifier's last call otherwise.
        integratorVerified: core?.integrator?.integratorVerified ?? wiring.checksRun > 0,
        integratorChecksRun: core?.integrator?.integratorChecksRun ?? wiring.checksRun,
      }
    : integrating.length === 0 ? undefined
    : { memberId: integrating.at(-1)!.memberId, runs: integrating.length, ...addTeamTelemetry(integrating.map((run) => spendOf(run.usage, modelId))) };
  const fromCore = (spend: SocietyTelemetrySpend): AgentSocietyTelemetrySpend =>
    ({ tokens: { ...spend.tokens }, costUsd: spend.costUsd, ...(spend.costSource !== undefined ? { costSource: spend.costSource } : {}) });
  const coordination: AgentSocietyTelemetrySpend = core === undefined
    ? { tokens: { input: "unknown", output: "unknown", total: "unknown" }, costUsd: "unknown" }
    : fromCore(core.coordination);
  // Judge calls core counted (a debate's, a criterion check's); "unknown" there makes the total unknown.
  const verifier = core?.verifier !== undefined && core.verifier.modelCalls > 0 ? fromCore(core.verifier) : undefined;
  return {
    members,
    ...(integrator !== undefined ? { integrator } : {}),
    ...(verifier !== undefined ? { verifier } : {}),
    coordination,
    totals: addTeamTelemetry([...members, ...(integrator !== undefined ? [integrator] : []), ...(verifier !== undefined ? [verifier] : []), coordination]),
  };
}

/** Telemetry figures added up: a figure is `"unknown"` when it is in any part. */
function addTeamTelemetry(parts: readonly AgentSocietyTelemetrySpend[]): AgentSocietyTelemetrySpend {
  const sum = (pick: (part: AgentSocietyTelemetrySpend) => SocietyTelemetryFigure): SocietyTelemetryFigure =>
    parts.reduce<SocietyTelemetryFigure>((total, part) => {
      const figure = pick(part);
      return total === "unknown" || figure === "unknown" ? "unknown" : total + figure;
    }, 0);
  const costUsd = sum((part) => part.costUsd);
  const sources = new Set(parts.map((part) => part.costSource));
  const costSource = sources.has("estimated") ? "estimated" as const : sources.has("reported") ? "reported" as const : sources.has("ledger") ? "ledger" as const : undefined;
  return {
    tokens: { input: sum((part) => part.tokens.input), output: sum((part) => part.tokens.output), total: sum((part) => part.tokens.total) },
    costUsd,
    ...(typeof costUsd === "number" && costUsd > 0 && costSource !== undefined ? { costSource } : {}),
  };
}

function composeMemberGoal(objective: string, meshInbox: string, dependencyContext: string, askNote: string): string {
  const parts = [objective];
  if (dependencyContext.length > 0) parts.push(`\n\nPrior subtask outputs:\n${dependencyContext}`);
  if (meshInbox.length > 0) parts.push(`\n\nMessages from peers:\n${meshInbox}`);
  parts.push(`\n\n${askNote}`);
  return parts.join("");
}

/** `membersShareWorkspace`, merged into the `RunSocietyTaskOptions` declared above (declared here so the cited lines keep their numbers). */
export interface RunSocietyTaskOptions {
  /**
   * The members work in one shared workspace, with or without a task `workdir`, as in a host sandbox that may be one
   * container, so they cannot work in copies. They then run one at a time whatever `config.maxConcurrentSubtasks`
   * asks, and the result's `societyWidth` says so. `createHarnessAgent` sets it when it has a `sandboxFor`.
   */
  readonly membersShareWorkspace?: boolean;
}

type SocietyWidth = NonNullable<AgentTaskResult["societyWidth"]>;
type SocietyMemberRun = NonNullable<AgentTaskResult["societyMemberRuns"]>[number];
function isRemoteA2aMember(member: SocietyMember): member is RemoteA2aMember {
  return "kind" in member && member.kind === "remote-a2a";
}

/**
 * The width a society runs at when its `maxConcurrentSubtasks` is set (`asked`). Members that run at the same time with
 * a task workdir each work in their own copy of it, which core makes and merges (`workDirectory`), so the width asked
 * runs. Members in a workspace the caller declares shared cannot have copies: two at once would write over each
 * other's files, so they run one at a time. The guard keys on the workspace, never on the tools a member holds.
 */
function societyWidthOf(options: RunSocietyTaskOptions, asked: number | undefined): SocietyWidth | undefined {
  if (asked === undefined) return undefined;
  return options.membersShareWorkspace === true && asked > 1 ? { asked, ran: 1, reason: "sharedWorkdir" } : { asked, ran: asked };
}

/** Whether the members ran at the same time: a width above 1 reached core. */
function ranTogether(width: SocietyWidth | undefined): boolean {
  return width !== undefined && width.ran > 1;
}

/**
 * The default roster as the planner sees it. When members run at the same time each role's capabilities say that
 * any member can do any kind of work, so the planner gives parts to members rather than chain them by role; at a
 * width of 1 it is `DEFAULT_SOCIETY_CANDIDATES` itself.
 */
function defaultRoster(width: SocietyWidth | undefined): readonly SocietyCandidate[] {
  const anyWork = "Every member can do every kind of work; a member's role is a point of view, not a limit.";
  return ranTogether(width)
    ? DEFAULT_SOCIETY_CANDIDATES.map((candidate) => ({ ...candidate, capabilities: `${candidate.capabilities} ${anyWork}` }))
    : DEFAULT_SOCIETY_CANDIDATES;
}

/**
 * A member run's session. At a width of 1 it is the member's, as before: two subtasks of one member then run one after
 * another in it. When members run at the same time each part (subtask) gets a session of its own.
 */
function memberSessionId(task: AgentTaskInput, assignee: string, subtaskId: string, width: SocietyWidth | undefined): string {
  const memberSession = `${(Object.hasOwn(task, "sessionId") ? task.sessionId : undefined) ?? task.taskId}:${assignee}`;
  return ranTogether(width) ? `${memberSession}:${subtaskId}` : memberSession;
}

/** A member run's row of the result, from that member's own result. */
function memberRunRow(subtaskId: string, memberId: string, sessionId: string, run: AgentTaskResult): SocietyMemberRun {
  return {
    subtaskId,
    memberId,
    sessionId,
    startedAtMs: run.startedAtMs,
    endedAtMs: run.endedAtMs,
    status: run.status,
    turns: run.turns,
    ...(run.usage !== undefined ? { usage: run.usage } : {})
  };
}

/** The result's member-run rows, by start time then subtask id, and its width when the society was given one. */
function memberRunFields(width: SocietyWidth | undefined, runs: readonly SocietyMemberRun[]): Pick<AgentTaskResult, "societyWidth" | "societyMemberRuns"> {
  return {
    societyMemberRuns: [...runs].sort((a, b) => a.startedAtMs - b.startedAtMs || (a.subtaskId < b.subtaskId ? -1 : a.subtaskId > b.subtaskId ? 1 : 0)),
    ...(width !== undefined ? { societyWidth: width } : {})
  };
}

/** `societyOwnUsage`, `modelCalls`, `modelCallRefused` and `defaultMaxTurns`, merged into the `RunSocietyTaskOptions` declared above. */
export interface RunSocietyTaskOptions {
  /**
   * Count the society's own model calls (the planner's, and any role proposal, peer reply or `ask_member` answer core
   * sends through `provider`) and give their usage as the result's `societyOwnUsage`. Core then gets a layer over
   * `provider` that reads every other property through to it. On too when `config.memberTurnShares` or
   * `config.maxModelCalls` is set. `createHarnessAgent` sets it.
   */
  readonly societyOwnUsage?: boolean;
  /**
   * The team's model calls so far, for `config.maxModelCalls`. `createHarnessAgent` counts the society's calls and every
   * member's here, and refuses a call past the limit. Unset, only the calls sent through `provider` are counted.
   */
  readonly modelCalls?: () => number;
  readonly modelCallRefused?: () => boolean; // Whether that limit refused a call, which ends the run budget_exhausted; `createHarnessAgent` sets it.
  /** The turns a member run may take when the task sets no `maxTurns` (the profile's), for `config.memberTurnShares`. `createHarnessAgent` sets it. */
  readonly defaultMaxTurns?: number;
}

/** A count a `SocietyConfig` field sets: a whole number from 1 up, or unset. */
function wholeCountOf(value: number | undefined, name: string): number | undefined {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new RangeError(`${name} must be a positive integer, got ${String(value)}.`);
  return value;
}

/**
 * The society's own model calls: a layer over `provider` that counts every call sent through it and sums the usage of
 * every reply, as a member run's own usage is summed (create-harness-agent.ts). Every other property is read through to
 * `provider`, as model-call-labels.ts layers one, so core sees the same id, declarations and spend-ledger binding.
 */
function meterSocietyCalls(provider: ModelProvider): { readonly provider: ModelProvider; readonly calls: () => number; readonly usage: () => AgentUsage | undefined } {
  let calls = 0;
  let sum: AgentUsage | undefined;
  const add = (usage: ModelResponse["usage"]): void => {
    if (usage === undefined) return;
    const inputTokens = usage.inputTokens ?? 0;
    // Reasoning is generated output, as a member run's usage counts it.
    const outputTokens = (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0);
    const costUsd = usage.costUsd === undefined ? sum?.costUsd : (sum?.costUsd ?? 0) + usage.costUsd;
    sum = {
      inputTokens: (sum?.inputTokens ?? 0) + inputTokens,
      outputTokens: (sum?.outputTokens ?? 0) + outputTokens,
      totalTokens: (sum?.totalTokens ?? 0) + (usage.totalTokens ?? inputTokens + outputTokens),
      ...(costUsd !== undefined ? { costUsd } : {})
    };
  };
  async function* tallied(events: ReturnType<NonNullable<ModelProvider["stream"]>>) {
    for await (const event of events) {
      if (event.kind === "model.stream.completed") add(event.response?.usage);
      yield event;
    }
  }
  const metered = keepInternalCallsOnGenerate(provider, Object.create(provider, {
    generate: {
      value: async (request: ModelRequest) => {
        calls += 1;
        const response = await provider.generate(request);
        add(response.usage);
        return response;
      }
    },
    ...(provider.stream !== undefined
      ? { stream: { value: (request: ModelRequest) => { calls += 1; return tallied(provider.stream!(request)); } } }
      : {})
  }) as ModelProvider);
  return { provider: metered, calls: () => calls, usage: () => sum };
}

/**
 * Core's dispatch admission (`getWorkBlockReason`) for a team with a spend budget or a call limit: the reason no further
 * member may start, kept once found so that it is the run's `terminatedBy`; undefined while one may. The budget is spent
 * once committed spend leaves no room for the smallest call the ledger could reserve, one input and one output token
 * (spend-budget.ts, `reserve`): fewer than 2 tokens left, or the dollar limit reached; or once the ledger has refused a
 * call that passes a limit on committed spend alone. A refusal before a call is sent also counts siblings' calls in
 * flight, whose reservations are freed as they settle, so it is judged net of them. The call limit is reached once
 * `calls()` is at `limit`. Every refusal at a limit, by the ledger or by the call limit (`refused`), ends the run budget_exhausted.
 */
function teamWorkBlock(ledger: OmegaSpendBudgetLedger | undefined, callLimit: { readonly limit: number; readonly calls: () => number; readonly refused?: () => boolean } | undefined) {
  const policy = ledger?.policy;
  let refused: "tokens" | "usd" | undefined, spentBy: "tokens" | "usd" | undefined; // Any refusal at a limit; the first on committed spend alone.
  const unsubscribe = ledger?.subscribe((event) => {
    if (event.kind !== "blocked") return;
    const { dimension, limit, projected } = event.decision;
    const by = dimension === "tokens" && limit === policy?.maxRunTokens ? "tokens" : dimension === "usd" && limit === policy?.maxRunUsd ? "usd" : undefined;
    if (by === undefined || limit === undefined || projected === undefined || projected <= limit) return;
    refused ??= by;
    // reserve() emits a refusal before it awaits anything and this observer is the ledger's first: these are the reservations it counted.
    const held = event.phase === "preflight" ? ledger!.reservedSnapshot() : undefined;
    if (projected - (held === undefined ? 0 : by === "tokens" ? held.totalTokens : held.usd) > limit) spentBy ??= by;
  });
  let stop: { readonly reason: string; readonly by: "calls" | "tokens" | "usd" } | undefined;
  const reasonOf = (by: "calls" | "tokens" | "usd"): string => by === "calls" ? `maxModelCalls:${callLimit!.limit}` : by === "tokens" ? `spendBudget:maxRunTokens:${policy!.maxRunTokens}` : `spendBudget:maxRunUsd:${policy!.maxRunUsd}`;
  const check = (): string | undefined => {
    if (stop !== undefined) return stop.reason;
    const spent = ledger?.snapshot();
    const by = callLimit !== undefined && callLimit.calls() >= callLimit.limit ? "calls"
      : spent !== undefined && policy?.maxRunTokens !== undefined && (spentBy === "tokens" || policy.maxRunTokens - spent.totalTokens < 2) ? "tokens"
      : spent !== undefined && policy?.maxRunUsd !== undefined && (spentBy === "usd" || spent.usd >= policy.maxRunUsd) ? "usd" : undefined;
    if (by !== undefined) stop = { reason: reasonOf(by), by };
    return stop?.reason;
  };
  return {
    check,
    dispose: (): void => unsubscribe?.(),
    /** The run's error, in one sentence, when core stopped it with this admission's reason or a limit refused a call during it; else undefined. */
    stoppedError: (terminatedBy: string | undefined): string | undefined => {
      const by = stop !== undefined && terminatedBy === stop.reason ? stop.by : callLimit?.refused?.() === true ? "calls" : refused;
      if (by === undefined) return undefined;
      const spent = ledger?.snapshot(), reason = reasonOf(by);
      if (by === "calls") return `society stopped at its model-call limit: ${callLimit!.calls()} of ${callLimit!.limit} calls made (${reason})`;
      if (by === "usd") return `society stopped at its spend budget: $${spent!.usd.toFixed(4)} of $${policy!.maxRunUsd!.toFixed(4)} spent (${reason})`;
      return `society stopped at its spend budget: ${spent!.totalTokens} of ${policy!.maxRunTokens!} tokens spent (${reason})`;
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Members in their own copies of the task's workdir (core's `workDirectory`): seeds, the integrating run, the completion
// check, the members' kept versions of a conflicted path, and what the result records.
// ---------------------------------------------------------------------------------------------------------------------

/** The integrating run's subtask id, in its member task's metadata and its member-run row: no plan subtask has it. */
const INTEGRATING_RUN = "(integrate)";

/** The folder beside a task's workdir, `<workdir>.society`, that core makes its copies and its folder of versions in. */
const BESIDE_SUFFIX = ".society";

/** The start of core's one line of the answer that names the folder the members' versions of conflicted paths are in. */
const VERSIONS_LINE = "The members' versions of these paths are saved in ";

/** How the completion check's reason starts on a task with no required outputs (settledByIntegratingRun). */
const NO_REQUIRED_OUTPUTS = "the task names no required outputs";

/** What a member-run row says for a copy cost core's merge record does not give. */
const NOT_RECORDED = "not recorded" as const;

/** The characters of the parts' results the integrating run is given, shared between the parts (core's handoff budget). */
const INTEGRATION_RESULT_CHARS = 24_000;

/** The parts the integrating run was given, and its completion receipt once it has answered. */
interface IntegratingRun {
  readonly parts: readonly SocietyIntegrationPart[];
  readonly receipt?: Readonly<Record<string, unknown>>;
}

/**
 * Writes the task's seed files into its workdir, as the member runner seeds a workdir (create-harness-agent.ts): through
 * a local sandbox rooted there with the runner's own policy, so a seed path gets the same root confinement (no path
 * outside the root, none through a link that leaves it) and the same atomic write. False when a write failed.
 */
async function seedWorkdir(workdir: string, seedFiles: readonly AgentSeedFile[]): Promise<boolean> {
  const sandbox = new LocalSandbox({ mode: "local", root: workdir, inheritEnv: true, tempDirectory: "private" });
  try {
    for (const file of seedFiles) await sandbox.writeFile(file.path, file.contents);
    return true;
  } catch {
    return false;
  } finally {
    await sandbox.dispose().catch(() => undefined);
  }
}

/** A text cut to `max` characters, keeping its head and tail and saying how much was cut. */
function clipped(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n[... ${text.length - 2 * half} characters cut ...]\n${text.slice(text.length - half)}`;
}

/**
 * The integrating run's goal: the society's goal, each part's result (each within its share of the handoff budget), the
 * parts not done, and each path members changed differently with where each member's version is, in the task's merged
 * workdir, where the run settles a conflicted path by writing it.
 */
function integratingGoal(input: SocietyIntegrationInput): string {
  const withResults = input.parts.filter((part) => part.artifact !== undefined);
  const share = Math.max(2_000, Math.floor(INTEGRATION_RESULT_CHARS / Math.max(1, withResults.length)));
  return [
    "Integrate the work of a society of agents into one final answer to its goal. The members' changes are merged into " +
      "this workdir: read and check them, change what the goal still needs, then answer with the single final answer. " +
      "Name each part listed as not done instead of filling it in.",
    `GOAL: ${input.goal}`,
    ...(input.successCriteria.length > 0 ? [`SUCCESS CRITERIA (all required): ${JSON.stringify(input.successCriteria)}`] : []),
    ...withResults.map((part) =>
      `RESULT OF ${part.subtaskId} (${part.role}, ${part.state}, by ${part.assignee}): ${part.objective}\n${clipped(part.artifact ?? "", share)}`),
    ...(input.unfinishedSubtasks.length > 0
      ? [`PARTS NOT DONE:\n${input.unfinishedSubtasks.map((part) => `- ${part.subtaskId} (${part.state}): ${part.reason}`).join("\n")}`]
      : []),
    ...(input.workDirectoryConflicts.length > 0
      ? [`FILES NOT MERGED (members changed them differently; this workdir keeps each as it was before their wave; to settle one, ` +
        `write its right contents here yourself):\n${input.workDirectoryConflicts.map((conflict) => `- ${conflict.path}: ${conflict.members
          .map((member) => `${member.memberId} (${member.subtaskId}, ${member.change}${member.savedPath !== undefined ? `, its version at ${member.savedPath}` : ""})`)
          .join("; ")}`).join("\n")}`]
      : [])
  ].join("\n\n");
}

/**
 * The task's completion check: its required outputs, as the integrating run's completion receipt found them in the merged
 * workdir. It passes when no required output is missing and the receipt could check them all; a missing output names the
 * parts whose objective names it, which core's one fix round then sends back to their owners.
 */
function requiredOutputsCheck(integrating: IntegratingRun | undefined): SocietyCompletionCheckDecision {
  const receipt = integrating?.receipt;
  if (integrating === undefined || receipt === undefined) return { passed: false, reason: "the integrating run did not check the task's required outputs" };
  const paths = (name: string): string[] => {
    const value = receipt[name];
    return Array.isArray(value) ? value.filter((path): path is string => typeof path === "string") : [];
  };
  const missing = paths("missingOutputs");
  if (missing.length > 0) {
    return { passed: false, reason: `the task's required outputs are missing: ${missing.join(", ")}`, failedSubtaskIds: partsNaming(integrating.parts, missing) };
  }
  if (Object.hasOwn(receipt, "status") && receipt["status"] === "unchecked") return { passed: false, reason: `the task's required outputs could not be checked: ${paths("uncheckedPaths").join(", ")}` };
  return { passed: true };
}

/** The parts whose objective names one of `paths`, or a path's file name (`out/report.md` as `report.md`). */
function partsNaming(parts: readonly SocietyIntegrationPart[], paths: readonly string[]): string[] {
  const names = paths.flatMap((path) => {
    const name = path.split("/").filter((segment) => segment.length > 0).pop();
    return name !== undefined && name !== path && name.includes(".") && !name.includes("*") ? [path, name] : [path];
  });
  return parts.filter((part) => names.some((name) => part.objective.includes(name))).map((part) => part.subtaskId);
}

/**
 * The folder beside the task's workdir, `<workdir>.society` (as the runner keeps a run's audit ledger in `<workdir>.audit`),
 * which core makes each member's copy in and, at the first conflict, its folder of the members' versions
 * (`memberWorkDirectories.parentDirectory`). Never inside the workdir: there core would snapshot and merge it. Made here
 * (not its parents) when it is not there yet; `made` says so, and then it is removed after the run unless something is
 * left in it. When it cannot be made, core cannot make copies in it and runs each wave one member at a time, saying why.
 */
async function besideWorkdir(workdir: string): Promise<{ readonly path: string; readonly made: boolean }> {
  const path = `${resolve(workdir)}${BESIDE_SUFFIX}`;
  try {
    await mkdir(path);
    return { path, made: true };
  } catch {
    return { path, made: false };
  }
}

/**
 * The completion check of a task that names no required outputs: it passes when there was no conflict or the integrating
 * step settled each one (`unsettledPaths`, core's own rule), else fails naming each path; it names no part, so no fix round.
 */
function settledByIntegratingRun(input: SocietyCompletionCheckInput): SocietyCompletionCheckDecision {
  const conflicts = input.workDirectoryConflicts ?? [], unsettled = unsettledPaths(conflicts);
  return unsettled.length > 0 ? { passed: false, reason: notSettledReason(unsettled) } : { passed: true, reason: settledReason(conflicts) };
}

/**
 * The conflicts the integrating run settled on a task with no required outputs, as core recorded them: every conflict of
 * the run, when core marked each one resolved. Empty when any stayed open (the run then fails, naming it) or none was.
 */
function settledWithoutCheck(report: SocietyWorkDirectoryReport): readonly SocietyWorkDirectoryReport["conflicts"][number][] {
  return report.conflicts.every((conflict) => conflict.resolved === true) ? report.conflicts : [];
}

/**
 * Core's final answer, with one line when the integrating run settled every conflict of a task with no required outputs:
 * how many distinct paths had differing versions (a path that conflicted in two waves counts once), that the integrating
 * step settled them, and the folder the members' versions are in. Core writes its own line naming that folder only for a
 * conflict still open, so the answer then has none; never a second one.
 */
function withSettledLine(answer: string, report: SocietyWorkDirectoryReport | undefined, settled: readonly SocietyWorkDirectoryReport["conflicts"][number][]): string {
  if (settled.length === 0 || answer.split("\n").some((line) => line.startsWith(VERSIONS_LINE))) return answer;
  const paths = [...new Set(settled.map((conflict) => conflict.path))], count = paths.length === 1 ? "1 path" : `${paths.length} paths`;
  const them = paths.length === 1 ? "it" : "them";
  const what = `${count} had differing versions from members (${listed(paths)}), ` +
    `and the integrating step settled ${them}; the task names no required outputs to check ${them} against.`;
  const saved = report?.conflictsDirectory !== undefined && settled.some((conflict) => conflict.members.some((member) => member.savedPath !== undefined));
  const line = saved
    ? `${VERSIONS_LINE}${report!.conflictsDirectory}, by wave (wave-0 first) and then by part: ${what}`
    : `${what.charAt(0).toUpperCase()}${what.slice(1, -1)}, and the members' versions could not be saved.`;
  return answer.length > 0 ? `${answer}\n\n${line}` : line;
}

/** Items joined as words: `a`, `a and b`, `a, b and c`. */
function listed(items: readonly string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * The run's error, and its answer's last paragraph when nothing else ended the run, when members' changes to paths were
 * not merged and the integrating run did not settle them: each path once (more than three as the first three and "and N
 * more"); when core saved any member's version, the folder (each or some), what to do next, and whether it may be removed.
 */
function openConflictError(report: SocietyWorkDirectoryReport, folderMadeByRun: boolean): string | undefined {
  const open = report.conflicts.filter((conflict) => conflict.resolved !== true);
  if (open.length === 0) return undefined;
  // A path that conflicted in two waves is one path to the person, as the answer's settled line counts it.
  const paths = [...new Set(open.map((conflict) => conflict.path))];
  const named = paths.length <= CONFLICT_PATHS_NAMED ? listed(paths) : `${paths.slice(0, CONFLICT_PATHS_NAMED).join(", ")} and ${paths.length - CONFLICT_PATHS_NAMED} more`;
  const stopped = `Members changed ${named} in different ways and the team did not settle them, so the run stopped.`;
  // The next steps say "that folder", so they follow only the folder's sentence; when core saved no version (no folder,
  // or only deletions and folders) the sentence ends at the first. Every version saved, or some: the fixed words for
  // each. The parts that made each change stay in the record (`societyWork`), not the sentence.
  const members = open.flatMap((conflict) => conflict.members), saved = report.conflictsDirectory === undefined ? 0 : members.filter((member) => member.savedPath !== undefined).length;
  if (saved === 0) return stopped;
  return `${stopped} ${saved === members.length ? "Each member's version is" : "Some members' versions are"} saved in ${report.conflictsDirectory}.${CONFLICT_NEXT_STEP}${folderMadeByRun ? CONFLICT_FOLDER_TEMPORARY : ""}`;
}
const CONFLICT_PATHS_NAMED = 3; // The paths the conflict sentence names before "and N more".

/**
 * Each member-run row with its wave (core's `waves`; none for the integrating run or a fix call) and the copy's size and
 * the milliseconds spent copying and merging, from core's merge record of that part's copy when it gives them, else
 * "not recorded". The harness computes none of them.
 */
function memberRunsWithWork(runs: readonly SocietyMemberRun[], fixRuns: ReadonlySet<SocietyMemberRun>, result: SocietyRunResult | undefined): SocietyMemberRun[] {
  return runs.map((run) => {
    const waveIndex = run.subtaskId === INTEGRATING_RUN || fixRuns.has(run)
      ? undefined
      : result?.waves?.find((wave) => wave.subtaskIds.includes(run.subtaskId))?.index;
    const merge = waveIndex === undefined
      ? undefined
      : result?.workDirectory?.merges.find((record) => record.waveIndex === waveIndex && record.subtaskId === run.subtaskId);
    const figure = (name: "copyBytes" | "copyMs" | "mergeMs"): number | typeof NOT_RECORDED => {
      const value: unknown = merge === undefined ? undefined : Object.getOwnPropertyDescriptor(merge, name)?.value;
      return typeof value === "number" ? value : NOT_RECORDED;
    };
    return { ...run, ...(waveIndex !== undefined ? { waveIndex } : {}), copyBytes: figure("copyBytes"), copyMs: figure("copyMs"), mergeMs: figure("mergeMs") };
  });
}

/** The result's `societyWork`: what core did with the members' copies, its plan and its integrating step, from its result. */
function societyWorkOf(result: SocietyRunResult | undefined, conflictsSettledWithoutCheck: number): AgentSocietyWork {
  return {
    ...(result?.workDirectory !== undefined ? { workDirectory: result.workDirectory } : {}),
    conflictsSettledWithoutCheck,
    ...(result?.planShape !== undefined ? { planShape: result.planShape } : {}), ...(result?.planSubstituted === true ? { planSubstituted: true as const } : {}),
    ...(result?.waves !== undefined ? { waves: result.waves } : {}),
    ...(result?.integrator !== undefined ? { integrator: result.integrator } : {}),
    ...(result?.integration !== undefined ? { integration: result.integration } : {}),
    ...(result?.completionCheck !== undefined ? { completionCheck: result.completionCheck } : {}),
    ...(result?.fixRound !== undefined ? { fixRound: result.fixRound } : {})
  };
}

/** A conflict as the completion check is given it: core's record, with whether an integrating step itself wrote the path. */
type CheckedConflict = NonNullable<SocietyCompletionCheckInput["workDirectoryConflicts"]>[number];

/** Core's rule for a settled conflict, in words, for the reason of a check that did not pass. */
const SETTLED_RULE = "a path counts as settled only when the integrating step itself wrote it, or the path it was held back under, and the " +
  "workdir did not change there during its wave";

/**
 * The paths of the conflicts the integrating step did not settle, each once, by core's own rule for a resolved conflict
 * (society-runtime.ts, `heldUnder` and the loop after it). A conflict goes with the one it is resolved with: its own, or
 * for a path held back under a conflicted path (`underConflict`), the conflict at that path in the same wave, followed up
 * to one held under none. It is settled when that one was written by an integrating step itself (`writtenByIntegratingStep`)
 * and the workdir did not change there during the wave (no `taskDirectoryChanged`). A chain whose next conflict is not on
 * the record, or that is longer than the record, settles nothing. Once the check passes, core resolves exactly the settled
 * conflicts, so the check passes only when none is left.
 */
function unsettledPaths(conflicts: readonly CheckedConflict[]): string[] {
  const resolvedWith = (conflict: CheckedConflict): CheckedConflict | undefined => {
    let current: CheckedConflict = conflict;
    for (let hops = 0; hops < conflicts.length; hops++) {
      const above: string | undefined = current.underConflict;
      if (above === undefined) return current;
      const waveIndex: number = current.waveIndex;
      const next: CheckedConflict | undefined = conflicts.find((candidate) => candidate.waveIndex === waveIndex && candidate.path === above);
      if (next === undefined) return undefined;
      current = next;
    }
    return undefined;
  };
  const settled = (conflict: CheckedConflict): boolean => {
    const own = resolvedWith(conflict);
    return own !== undefined && own.taskDirectoryChanged !== true && own.writtenByIntegratingStep === true;
  };
  return [...new Set(conflicts.filter((conflict) => !settled(conflict)).map((conflict) => conflict.path))];
}

/** The reason of a check that passed on a task with no required outputs: no conflict, or each path the integrating step settled. */
function settledReason(conflicts: readonly CheckedConflict[]): string {
  if (conflicts.length === 0) return `${NO_REQUIRED_OUTPUTS}, and no path was held back as a conflict`;
  return `${NO_REQUIRED_OUTPUTS}, and the integrating step settled every path held back as a conflict: ${listed([...new Set(conflicts.map((conflict) => conflict.path))])}`;
}

/** The reason of a check that did not pass on a task with no required outputs: each path not settled, once, and the rule. */
function notSettledReason(paths: readonly string[]): string {
  const which = paths.length === 1 ? "this path held back as a conflict" : "these paths held back as conflicts";
  return `${NO_REQUIRED_OUTPUTS}, and the integrating step did not settle ${which}: ${listed(paths)} (${SETTLED_RULE})`;
}

/** `taskFolderMadeByRun`, merged into the `RunSocietyTaskOptions` declared above (declared here so the cited lines keep their numbers). */
export interface RunSocietyTaskOptions {
  /**
   * The task's workdir is a folder the run made because the caller gave none, among the system's temporary files. The
   * sentence of a run that ends on a conflict it did not settle then also says that folder may be removed. Unset, it
   * says nothing of it. `createHarnessAgent` sets it when it made the task's folder there (its caller gave no workdir and no workdirRoot).
   */
  readonly taskFolderMadeByRun?: boolean;
}

/** What a person can do next, said after the conflict sentence names the folder of the members' versions. */
const CONFLICT_NEXT_STEP = " To continue, compare the members' versions in that folder, put the one you want in place, and run again.";
/** Said after that when the run made the task's folder (`taskFolderMadeByRun`). */
const CONFLICT_FOLDER_TEMPORARY = " That folder is among the system's temporary files and may be removed; copy what you need first.";

/**
 * Whether core carried the task out through its own fallback lanes (`SocietyRunResult.planSubstituted`: the planner
 * answered "single", or its reply did not parse as a plan) and would have called the run completed
 * but for that: core's status is `partial`, with every part done (`unfinishedSubtasks` empty), no conflict left open and
 * no change left unmerged (`workDirectory`), the parts integrated and the completion check passed (core's rule for a
 * completed run, where society-runtime.ts sets `status`). Such a run is completed on its answer, as at a width of 1;
 * `societyWork.planSubstituted` keeps the fact that the team did not split the task.
 */
function completedButForSubstitution(result: SocietyRunResult | undefined): boolean {
  if (result?.planSubstituted !== true || result.status !== "partial" || result.unfinishedSubtasks?.length !== 0) return false;
  const work = result.workDirectory;
  const merged = work === undefined || (work.conflicts.every((conflict) => conflict.resolved === true) &&
    work.merges.every((merge) => merge.failed === undefined && merge.notMerged === undefined));
  return merged && (result.integration === undefined || result.integration.outcome === "integrated") &&
    (result.completionCheck === undefined || result.completionCheck.passed);
}

/**
 * The error of a run whose members worked in copies when parts were not done and nothing else is its error: core's own lines
 * for those parts in its answer (society-runtime.ts, composeSocietyFinalAnswer: `Not done (<n> of <total> parts):`, then
 * `- <part>, owned by <member>, <state>: <reason>` for each), on one line, so a status line that shows only the error says
 * which part was not done. Undefined when every part was done.
 */
function notDoneError(result: SocietyRunResult | undefined): string | undefined {
  const unfinished = result?.unfinishedSubtasks ?? [];
  if (unfinished.length === 0) return undefined;
  return [`Not done (${unfinished.length} of ${result!.dispatchedSubtasks.length} parts):`,
    ...unfinished.map((part) => `- ${part.subtaskId}, owned by ${part.assignee}, ${part.state}: ${part.reason}`)].join(" ");
}

/**
 * A remote member's runner, one part at a time. The member's session holds one remote task, and a part sent while the
 * one before it is working is refused (`task_pending`); above a width of 1 core can give one member two parts of a wave.
 * A part waits for the member's part before it to end, then runs. The wait counts against the part's own deadline,
 * which core starts when it dispatches the part. A part whose signal ends while it waits stops waiting and runs at once:
 * the runner sees the ended signal, sends nothing and answers canceled, and the part after it still waits for the one
 * that is running.
 */
function onePartAtATime(runner: AgentRunner): AgentRunner {
  let previous: Promise<unknown> = Promise.resolve();
  return (task) => {
    const before = previous;
    const run = settledOrAborted(before, task.signal).then(() => runner(task));
    previous = Promise.allSettled([before, run]);
    return run;
  };
}

/** Resolves once `previous` settles or `signal` ends, whichever comes first; it leaves no listener behind. */
function settledOrAborted(previous: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => { signal?.removeEventListener("abort", done); resolve(); };
    signal?.addEventListener("abort", done, { once: true });
    if (signal?.aborted === true) done();
    void previous.then(done, done);
  });
}

// ── The task's own completion check on the team route (`AgentTaskInput.completionCheck`) ───────────────────────────────────
//
// The single route's one repair, as core's one fix round. Core calls the check on the society's answer (the integrated
// answer with copies, else the joined text) at any width; the check is given that answer, the task's workdir, core's signal
// for the check and the plan's parts as the members were given them (each id with its objective). With copies it is ANDed
// with the run's own check (required outputs, else the settled conflicts). When it does not pass, the parts it names get one
// fix call each; when it names none, or only ids the plan does not have, every part does, and those ids are kept for the
// receipt. Core then joins (and integrates) the parts again and calls the check once more; that verdict is final. A check
// that throws, or returns anything but `passed: true`, has not passed. When core stopped a call before it answered (its time
// bound), or recorded a failed check without calling it (no time left), core's own record says why, and an answer that
// arrives after core stopped the call is not recorded. Core resolves a conflict only on a check that passed, so when the
// task's check alone failed and the integrating step settled every conflict by core's rule, the run's error is the check's,
// not an open conflict's. A budget-exhausted team keeps that status whatever the check said.

/** One team run's task check: what it judges with, and what it has said. */
interface TeamTaskCheck {
  readonly check: AgentTaskCompletionCheck;
  readonly workdir?: string;
  /** The plan's parts, by id, with the objective their member was given, in the order they first ran. */
  readonly parts: Map<string, string>;
  /** Ids the check named that are not parts of the plan. */
  readonly unknownParts: Set<string>;
  /** How many times core called it, and how many of those calls it answered. */
  checks: number;
  /** The conflicts core gave the last call (`workDirectoryConflicts`), with whether an integrating step wrote each. */
  lastConflicts: readonly CheckedConflict[] | undefined;
  answered: number;
  verdict: AgentTaskCompletionVerdict | undefined;
}

function teamTaskCheckFor(task: AgentTaskInput): TeamTaskCheck | undefined {
  if (task.completionCheck === undefined) return undefined;
  return {
    check: task.completionCheck,
    ...(task.workdir !== undefined ? { workdir: task.workdir } : {}),
    parts: new Map(),
    unknownParts: new Set(),
    checks: 0,
    lastConflicts: undefined,
    answered: 0,
    verdict: undefined
  };
}

/** The check core runs: the run's own (with copies) and the task's, both of which must pass; the task's names the parts to fix. */
function teamCompletionCheck(
  own: ((input: SocietyCompletionCheckInput) => SocietyCompletionCheckDecision) | undefined,
  team: TeamTaskCheck | undefined
): ((input: SocietyCompletionCheckInput) => Promise<SocietyCompletionCheckDecision> | SocietyCompletionCheckDecision) | undefined {
  if (team === undefined) return own;
  return async (input) => {
    team.checks += 1;
    team.lastConflicts = input.workDirectoryConflicts ?? [];
    const mine = own?.(input);
    let verdict: AgentTaskCompletionVerdict;
    try {
      const parts = [...team.parts].map(([id, objective]) => ({ id, objective }));
      const result: unknown = await team.check({ answer: input.answer, ...(team.workdir !== undefined ? { workdir: team.workdir } : {}), signal: input.signal, parts });
      // Core stopped this call (its time bound, or the run's abort) and recorded why: an answer after that is not recorded.
      if (input.signal.aborted) return { passed: false, reason: TEAM_CHECK_STOPPED };
      const reason = isRecord(result) && typeof result.reason === "string" && result.reason.length > 0 ? result.reason : undefined;
      const named = isRecord(result) && Array.isArray(result.failedParts) ? result.failedParts.filter((id): id is string => typeof id === "string") : [];
      verdict = isRecord(result) && result.passed === true
        ? { passed: true }
        : { passed: false, ...(reason !== undefined ? { reason } : {}), ...(named.length > 0 ? { failedParts: named } : {}) };
    } catch (error) {
      verdict = { passed: false, reason: `the check threw: ${error instanceof Error ? error.message : String(error)}` };
    }
    team.verdict = verdict;
    team.answered += 1;
    if (verdict.passed) return mine ?? { passed: true };
    for (const id of verdict.failedParts ?? []) if (!team.parts.has(id)) team.unknownParts.add(id);
    const known = (verdict.failedParts ?? []).filter((id) => team.parts.has(id));
    const failing = known.length > 0 ? known : [...team.parts.keys()];
    const reasons = [mine?.passed === false ? mine.reason : undefined, verdict.reason ?? TEAM_CHECK_NO_REASON].filter((text): text is string => text !== undefined);
    return { passed: false, reason: reasons.join(" "), failedSubtaskIds: [...new Set([...(mine?.failedSubtaskIds ?? []), ...failing])] };
  };
}

/** What core is told when the task's check answered after core stopped the call (core keeps its own reason). */
const TEAM_CHECK_STOPPED = "the task's completion check answered after it was stopped";
/** What core is told, and the error says, when the task's check gave no reason. */
const TEAM_CHECK_NO_REASON = "the task's completion check did not pass and gave no reason";
/** The result's `failureCode` when the task's check decided the run (contract.ts, `AgentTaskResult.failureCode`). */
const TASK_CHECK_FAILED_CODE = "task_check_failed";

/**
 * The run's error when the task's check did not pass at the end: what happened to the fix round, the check's reason, and what
 * a person can do next; undefined otherwise. Lower-case, so it can follow another error (`withCheckError`).
 */
function teamCheckError(team: TeamTaskCheck | undefined, result: SocietyRunResult | undefined): string | undefined {
  if (team === undefined || result?.completionCheck?.passed !== false) return undefined;
  // Every call answered: the task's last verdict decides; one that passed leaves the error to the run's own check. A call
  // core stopped, or a check core failed without calling it (checks 0), reads core's own reason.
  const lastAnswered = team.checks > 0 && team.answered === team.checks;
  if (lastAnswered && team.verdict?.passed === true) return undefined;
  const reason = lastAnswered ? team.verdict?.reason : result.completionCheck.reason;
  const round = result.fixRound;
  const head = round?.outcome === "ran"
    ? "the task's completion check did not pass after the team's one fix round"
    : `the task's completion check did not pass, and the team's fix round did not run${round?.reason !== undefined ? ` (${round.reason})` : ""}`;
  return `${head}${reason !== undefined ? `: ${asSentence(reason)}` : ", and it gave no reason."} The team's answer is kept in output; fix what the check reports, then run the task again.`;
}

/** The result's `taskCheck` on the team route: the last verdict, how often the check ran, the fix round, the unknown ids. */
function teamCheckReceipt(team: TeamTaskCheck, result: SocietyRunResult | undefined): AgentTaskCheckReceipt {
  const lastAnswered = team.checks > 0 && team.answered === team.checks, passed = lastAnswered && team.verdict?.passed === true;
  const reason = lastAnswered ? team.verdict?.reason : result?.completionCheck?.reason;
  return {
    status: passed ? "passed" : "failed",
    checks: team.checks,
    repairs: result?.fixRound?.outcome === "ran" ? 1 : 0,
    ...(!passed && reason !== undefined ? { reason } : {}),
    ...(team.unknownParts.size > 0 ? { unknownParts: [...team.unknownParts] } : {})
  };
}

/** A run's error with the task check's own failure added, so an open conflict or a part not done does not hide the check's reason. */
function withCheckError(error: string, checkError: string | undefined): string {
  return checkError === undefined ? error : `${error} Also, ${checkError}`;
}

/** Text that ends as a sentence: with its own closing mark, or a full stop. */
function asSentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether the task's own check is the only reason core left the run's conflicts open: its last verdict failed, and on the
 * conflicts core gave that call the integrating step settled every one by core's rule (`unsettledPaths`). Core resolves a
 * conflict only on a check that passed, so its record then reads them open although the team settled them.
 */
function settledButForTaskCheck(team: TeamTaskCheck | undefined, result: SocietyRunResult | undefined): boolean {
  if (team?.lastConflicts === undefined || team.lastConflicts.length === 0 || result?.completionCheck?.passed !== false) return false;
  const taskCheckFailed = team.checks > 0 && team.answered === team.checks && team.verdict?.passed === false;
  return taskCheckFailed && unsettledPaths(team.lastConflicts).length === 0;
}

/** Core's default limit on subtask runs when `SocietyConfig.maxSubtaskRuns` is unset (society-termination-defaults.ts). */
const CORE_DEFAULT_SUBTASK_RUNS = 20;

/**
 * The caller's parts (`SocietyConfig.parts`) as the team's whole plan: a provider that answers the planner with one
 * independent `implement` subtask `part-<n>` per part, with its owner when one is given, and makes no model call.
 * Undefined when no parts are given. Throws a RangeError, before the society plans, for a list that cannot run as given.
 */
function givenPartsPlan(parts: SocietyConfig["parts"], candidates: readonly SocietyCandidate[], maxRuns: number): ModelProvider | undefined {
  if (parts === undefined) return undefined;
  if (!Array.isArray(parts) || parts.length === 0) throw new RangeError("parts must list at least one part.");
  if (parts.length > maxRuns) throw new RangeError(`parts lists ${parts.length} parts, more than maxSubtaskRuns (${maxRuns}).`);
  const members = candidates.map((candidate) => candidate.id);
  const goals: { readonly id: string; readonly objective: string; readonly owner?: string }[] = [];
  const given = parts.map((part, index) => {
    // A part that is not an object (null, from a JavaScript caller) has no goal.
    if (typeof part !== "object" || part === null) throw new RangeError(`Part ${index + 1} of parts has no goal.`);
    const rawGoal: unknown = Object.getOwnPropertyDescriptor(part, "goal")?.value;
    const owner: unknown = Object.getOwnPropertyDescriptor(part, "owner")?.value;
    const goal = typeof rawGoal === "string" ? rawGoal.trim() : "";
    if (goal.length === 0) throw new RangeError(`Part ${index + 1} of parts has no goal.`);
    goals.push({ id: `part-${index + 1}`, objective: goal, ...(typeof owner === "string" ? { owner } : {}) });
    if (owner !== undefined && (typeof owner !== "string" || !members.includes(owner))) {
      throw new RangeError(`Part ${index + 1} of parts names the owner ${String(owner)}, who is not a member of the team (${members.join(", ")}).`);
    }
    return { goal, ...(typeof owner === "string" ? { owner } : {}) };
  });
  // Goals compared by core itself, all at once: it runs only one of two equal goals for one member.
  const kept = new Set(dedupeSubtasksByObjective(goals)), repeat = goals.findIndex((goal) => !kept.has(goal));
  if (repeat >= 0) {
    const first = goals.findIndex((earlier) => dedupeSubtasksByObjective([earlier, goals[repeat]!]).length === 1);
    throw new RangeError(`Parts ${first + 1} and ${repeat + 1} of parts have the same goal.`);
  }
  const content = JSON.stringify({
    mode: "society",
    rationale: "the caller's parts",
    subtasks: given.map((part, index) => ({
      id: `part-${index + 1}`, objective: part.goal, role: "implement", dependsOn: [],
      // Names the part only: core compares parts by their goal and owner, not by their id.
      successCriterion: `part-${index + 1} is done`,
      ...(part.owner !== undefined ? { owner: part.owner } : {})
    }))
  });
  return {
    id: "harness-society-given-parts",
    supports: ["text"] as const,
    billing: "free",
    async generate() {
      return { content };
    }
  };
}

/** The default cap for `SocietyConfig.seats`: core's default `maxSubtaskRuns` (20), raised by `SocietyConfig.maxSubtaskRuns`. */
export const HARNESS_SOCIETY_MAX_SEATS = 20;
const SEAT_CAPABILITIES = "Reads the task, writes files, runs commands and checks its own work. Every member can do every kind of work; a member's role is a point of view, not a limit.";

/**
 * A roster of `seats` all-work seats, as `SocietyConfig.seats` gives a flat team: ids `harness:member-01` to
 * `harness:member-NN` (two digits), names `Member 1` to `Member N`, and the same capabilities for every seat, which say
 * that every member can do every kind of work.
 *
 * @param seats - How many seats: a whole number from 1 to `max` (default 20, `HARNESS_SOCIETY_MAX_SEATS`).
 * @param max - The most seats; `SocietyConfig.maxSubtaskRuns`, else 20.
 * @returns The seats, in order.
 * @throws {RangeError} When `max` is not a whole number from 1 to 99, or `seats` is not a whole number from 1 to `max`.
 */
export function societySeatRoster(seats: number, max = HARNESS_SOCIETY_MAX_SEATS): readonly SocietyCandidate[] {
  if (typeof max !== "number" || !Number.isSafeInteger(max) || max < 1 || max > HARNESS_SOCIETY_MAX_SUBTASK_RUNS) {
    throw new RangeError(`max must be a whole number from 1 to ${HARNESS_SOCIETY_MAX_SUBTASK_RUNS}, got ${describeBadValue(max)}.`);
  }
  if (typeof seats !== "number" || !Number.isSafeInteger(seats) || seats < 1 || seats > max) {
    throw new RangeError(`seats must be a whole number from 1 to ${max}, got ${typeof seats === "number" ? String(seats) : typeof seats}.`);
  }
  return Array.from({ length: seats }, (_, index) => ({ id: `harness:member-${String(index + 1).padStart(2, "0")}`, name: `Member ${index + 1}`, capabilities: SEAT_CAPABILITIES }));
}

/**
 * The id of seat `seat` of a `SocietyConfig.seats` roster: `harness:member-` and the seat's number from 1, in two digits
 * (`harness:member-01` to `harness:member-20`). A part's `owner` names a seat by this id.
 *
 * @param seat - The seat's number: a whole number from 1 to 20 (`HARNESS_SOCIETY_MAX_SEATS`).
 * @returns The seat's id.
 * @throws {RangeError} When `seat` is not a whole number from 1 to 20.
 */
export function societySeatId(seat: number): string {
  if (typeof seat !== "number" || !Number.isSafeInteger(seat) || seat < 1 || seat > HARNESS_SOCIETY_MAX_SEATS) {
    throw new RangeError(`a seat is a whole number from 1 to ${HARNESS_SOCIETY_MAX_SEATS}, got ${typeof seat === "number" ? String(seat) : typeof seat}.`);
  }
  return `harness:member-${String(seat).padStart(2, "0")}`;
}

/**
 * How core forms a team of seats (`SocietyConfig.seats`): one required all-work role per seat, `seat-01` to `seat-NN`, and
 * core's capability scorer as the bidder. Every seat bids the same for every role, and the scorer's bidder gives each role
 * its own member in roster order, so seat i fills role i: N seated members, with no model call to propose roles or to bid.
 * Nothing for a team with a passed roster of its own (`candidates` or `members`).
 */
function seatFormation(config: SocietyConfig): { readonly roles?: readonly { readonly name: string; readonly description: string; readonly required: boolean }[]; readonly emergenceProvider?: ModelProvider } {
  const seats: unknown = Object.getOwnPropertyDescriptor(config, "seats")?.value;
  if (typeof seats !== "number") return {};
  return {
    roles: Array.from({ length: seats }, (_, index) => ({ name: `seat-${String(index + 1).padStart(2, "0")}`, description: SEAT_ROLE_DESCRIPTION, required: true })),
    emergenceProvider: createCapabilityScorerProvider()
  };
}
const SEAT_ROLE_DESCRIPTION = "Any part of the task: reads the task, writes files, runs commands and checks its own work.";

/**
 * The team's roster when it is not the default: the host's own (`candidates` or `members`), or the seats the config asks
 * for (`SocietyConfig.seats`, checked here, before the society plans); undefined for the default roster. Seats with a
 * passed roster throw a TypeError.
 */
function rosterOf(config: SocietyConfig, passed: readonly SocietyCandidate[] | undefined): readonly SocietyCandidate[] | undefined {
  const seats: unknown = Object.getOwnPropertyDescriptor(config, "seats")?.value;
  if (seats === undefined) return passed;
  if (passed !== undefined) throw new TypeError("Use seats or a roster (candidates or members), not both.");
  const maxSeats = societyMaxSubtaskRuns(config);
  if (typeof seats !== "number") throw new RangeError(`seats must be a whole number from 1 to ${maxSeats}, got ${describeBadValue(seats)}.`);
  return societySeatRoster(seats, maxSeats);
}

/** The integrator mode a flat society's config asks for (`SocietyConfig.integratorMode`), else core's default, checked. */
function integratorModeOf(config: SocietyConfig): SocietyIntegratorMode {
  const mode: unknown = Object.getOwnPropertyDescriptor(config, "integratorMode")?.value ?? SOCIETY_INTEGRATOR_MODE_DEFAULT;
  if (mode !== "rewrite" && mode !== "verifier-only") {
    throw new TypeError(`integratorMode must be "rewrite" or "verifier-only", got ${typeof mode === "string" ? JSON.stringify(mode) : typeof mode}.`);
  }
  return mode;
}

/** Upper bound on `SocietyConfig.maxSubtaskRuns`: seat ids are two digits (`harness:member-NN`, `seat-NN`). */
const HARNESS_SOCIETY_MAX_SUBTASK_RUNS = 99;

/** Describe a rejected numeric config value in a RangeError message, as `seats` does. */
function describeBadValue(value: unknown): string {
  return typeof value === "number" ? String(value) : value === null ? "null" : typeof value;
}

/**
 * The subtask-run cap a flat society's config asks for (`SocietyConfig.maxSubtaskRuns`), else core's default (20).
 * Reads the own property only and rejects any value outside the whole numbers 1..99 with a RangeError.
 */
function societyMaxSubtaskRuns(config: SocietyConfig): number {
  const value: unknown = Object.getOwnPropertyDescriptor(config, "maxSubtaskRuns")?.value;
  if (value === undefined) return CORE_DEFAULT_SUBTASK_RUNS;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > HARNESS_SOCIETY_MAX_SUBTASK_RUNS) {
    throw new RangeError(`maxSubtaskRuns must be a whole number from 1 to ${HARNESS_SOCIETY_MAX_SUBTASK_RUNS}, got ${describeBadValue(value)}.`);
  }
  return value;
}
