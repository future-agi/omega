import type {
  AgentSpec,
  ContentPart,
  ModelProvider,
  JsonObject,
  Message,
  RunInput,
  RunOutput,
  ToolCall,
  ToolDefinition,
  ToolResult,
  RuntimeToolCallBudget,
  RuntimeToolResultHandlerOutput,
  SocietyExecutorAskContext,
} from "@omega/core";
import { createSocietyExecutorAskTools, runWithScopedTools, societyCannotAskNote, societyExecutorAskNote } from "@omega/core";
import type { ElasticMemberRunner, ElasticMemberRunnerInput } from "./elastic-turn.js";
import { MEMBER_SEARCH_QUERY_GUIDANCE } from "./society-turn.js"; import { countsAsReadOnlyTool, isVerifiedReadOnlyMcpTool, toolScopeHintsCount } from "../chat/approval-tool-source.js";
import { createMemberToolIdentityTracker, type MemberToolIdentity, type MemberToolPlanContext, type MemberToolResultContext } from "./member-tool-identity.js";
import { ownField, regExpTest } from "../own-fields.js"; import { askingForOwner, type SwarmReadOnlyMcpAllowance } from "../chat/approval-owner-scope.js";
import { roleOfMemberLabel } from "./roster.js";
import { omegaWrote } from "../chat/request-lines.js";

export interface ToolCapableMemberRuntime {
  /**
   * The registry this runtime's runs look their tools up in (an `OmegaRuntime`'s `tools`). With it, the society
   * member runner mounts the member's `ask_member` tool on that registry for the member's run only
   * (`runWithScopedTools`); without it a member cannot ask, and its instructions say so.
   */
  readonly tools?: object;
  run(
    agent: AgentSpec,
    input: RunInput,
    options?: {
      readonly signal?: AbortSignal;
      readonly onToolPlan?: (
        calls: readonly ToolCall[],
        context: MemberToolPlanContext,
      ) => Promise<void> | void;
      readonly onToolResult?: (result: ToolResult, context?: MemberToolResultContext) => Promise<RuntimeToolResultHandlerOutput> | RuntimeToolResultHandlerOutput;
      readonly onTurnCommitted?: (turn: { readonly index: number; readonly messages: readonly Message[] }) => Promise<void> | void;
      readonly toolCallBudget?: RuntimeToolCallBudget;
      readonly strictToolAllowlist?: boolean;
      readonly suppressEmbodimentEpisodeWrites?: boolean;
      readonly suppressAdaptiveToolObservations?: boolean;
      /** Called after each of the run's model responses (the society usage ledger counts the member's calls). */
      readonly onModelResponse?: (
        response: { readonly usage?: RunOutput["usage"] },
        context: { readonly providerId: string; readonly model: string; readonly route?: ModelProvider["route"] }
      ) => Promise<void> | void;
    } & MemberStepHooks
  ): Promise<RunOutput>;
}

export interface ElasticMemberToolEvent {
  readonly unitId: string;
  readonly subtask: string;
  readonly result: ToolResult;
  readonly identity?: MemberToolIdentity;
}

export interface ElasticMemberToolCallEvent {
  readonly unitId: string;
  readonly subtask: string;
  readonly call: ToolCall;
  readonly identity?: MemberToolIdentity;
}

export interface SocietyMemberToolEvent {
  readonly memberId: string;
  readonly subtaskId: string;
  readonly objective: string;
  readonly result: ToolResult;
  readonly identity?: MemberToolIdentity;
}

export interface SocietyMemberToolCallEvent {
  readonly memberId: string;
  readonly subtaskId: string;
  readonly objective: string;
  readonly call: ToolCall;
  readonly identity?: MemberToolIdentity;
}

export interface CreateToolCapableElasticMemberRunnerOptions {
  readonly runtime: ToolCapableMemberRuntime;
  readonly baseAgent: AgentSpec;
  readonly tools: readonly ToolDefinition[];
  readonly sessionId: string;
  readonly workspaceId: string;
  /** The chat user (`--user`); absent names no user. */
  readonly userId?: string;
  /** The captured outer TUI turn ledger shared by every member plan. */
  readonly toolCallBudget?: RuntimeToolCallBudget;
  /** Optional per-lane view of the same outer ledger (for primary/corroborator admission ownership). */
  readonly toolCallBudgetForLane?: (input: ElasticMemberRunnerInput) => RuntimeToolCallBudget | undefined;
  /** Observe declared calls, including arguments, before member execution. */
  readonly onToolCall?: (event: ElasticMemberToolCallEvent) => Promise<void> | void;
  readonly onToolResult?: (event: ElasticMemberToolEvent) => Promise<void> | void;
}

export interface FixedSocietyMemberRunnerInput {
  readonly subtaskId: string;
  readonly objective: string;
  readonly assignee: string;
  readonly societyId: string;
  readonly meshInbox: string;
  /** With the society's `askMember`, the ask (`askMember`, `askMemberPeers`) or why the member cannot ask. */
  readonly context: SocietyExecutorAskContext & {
    /** Bounded host rendering of this tree execution's returned child observations. */
    readonly childHandoffContext?: string;
    readonly subtask: {
      readonly id: string;
      readonly role: string;
      readonly successCriterion: string;
      readonly dependsOn: readonly string[];
    };
    readonly dependencyContext: string;
    readonly recalledMemory: string;
    readonly adoptedCapabilities: string; /** Core's work directory for this member: its own copy while its wave isolates (`workDirectoryIsCopy`), else the work directory. */ readonly workDirectory?: string; readonly workDirectoryIsCopy?: true; /** The steers queued for this member, each a wrapped user message for the model call numbered `step` (core's `SocietyWorkerExecutorContext.takeSteers`). */ readonly takeSteers?: (step: number) => readonly string[];
  };
  /**
   * DEFECT B — the engine supplies a per-member AbortSignal (society-runtime.ts, `signal: memberSignal`)
   * and then WAITS on the member after aborting it. This runner used to drop the signal, so the abort was
   * a no-op, the wait never ended, and the whole society run hung. The elastic runner in this same file
   * always forwarded it; the fixed one is what made the per-subtask deadline decorative.
   */
  /** Invocation-scoped observation for the owning society tree, separate from the host receipt sink. */
  readonly onToolResult?: (result: ToolResult) => Promise<void> | void;
  readonly signal?: AbortSignal; /** Pauses the member's timeout while it waits on an approval card (core's `workerExecutor` `pauseTimeout`). */ readonly pauseTimeout?: () => () => void;
  /** Told the usage of each of the member's model responses (the society usage ledger, SOC-S2). */
  readonly onUsage?: (
    usage: RunOutput["usage"],
    attribution?: { readonly providerId: string; readonly model?: string; readonly route?: ModelProvider["route"] }
  ) => void;
}

export type FixedSocietyMemberRunner = (input: FixedSocietyMemberRunnerInput) => Promise<string>;

export interface CreateToolCapableSocietyMemberRunnerOptions {
  readonly runtime: ToolCapableMemberRuntime;
  readonly baseAgent: AgentSpec;
  readonly tools: readonly ToolDefinition[];
  readonly sessionId: string;
  readonly workspaceId: string;
  /** The chat user (`--user`); absent names no user. */
  readonly userId?: string;
  /** The captured outer TUI turn ledger shared by every member plan. */
  readonly toolCallBudget?: RuntimeToolCallBudget;
  /** Observe declared calls, including arguments, before member execution. */
  readonly onToolCall?: (event: SocietyMemberToolCallEvent) => Promise<void> | void;
  readonly onToolResult?: (event: SocietyMemberToolEvent) => Promise<void> | void;
}

const ELASTIC_MEMBER_AGENT_ID = "chat-elastic-member";
const SOCIETY_MEMBER_AGENT_ID = "chat-society-member";

function isRuntimeEvidenceArtifactTool(tool: ToolDefinition): boolean {
  const annotations = ownField(tool, "annotations"); // the tool's own annotations, their own flags and each permission's own fields, never Object.prototype's (PPOLL-GRANTS-c final check HIGH-A)
  if (
    annotations === undefined || annotations === null || ownField(annotations, "readOnly") === true
    || ownField(annotations, "destructive") !== false
    || ownField(annotations, "idempotent") !== true
    || ownField(annotations, "openWorld") !== true
    || ownField(annotations, "risk") !== "low"
    || ownField(annotations, "permissions") === undefined // the annotations' own permissions, never Object.prototype's (PPOLL-GRANTS-c re-check HIGH-1)
  ) {
    return false;
  }
  let networkRead = false;
  let sandboxArtifactWrite = false;
  for (const permission of ownField(annotations, "permissions") ?? []) {
    if (ownField(permission, "risk") !== "low" || ownField(permission, "duration") !== "per-call" || ownField(permission, "grants")!.length === 0) { // a permission with no grants of its own throws, as on a clean prototype
      return false;
    }
    if (
      ownField(permission, "surface") === "network"
      && ownField(permission, "scope") === "network"
      && ownField(permission, "grants")!.every((grant) => grant === "network")
    ) {
      networkRead = true;
      continue;
    }
    if (
      ownField(permission, "surface") === "filesystem"
      && ownField(permission, "scope") === "sandbox"
      && ownField(permission, "grants")!.every((grant) => grant === "write")
    ) {
      sandboxArtifactWrite = true;
      continue;
    }
    return false;
  }
  return networkRead && sandboxArtifactWrite;
}

/**
 * Society members may inspect read-only surfaces and may use a low-risk idempotent network reader whose only write is a
 * sandbox-confined evidence artifact; either claim counts only from a source whose hints a read-only set takes (lead ruling
 * 183, `approval-tool-source.ts`), never a forged, team-written, composite or no-provenance tool's. Mutation tools stay out,
 * and so does `tool_search`: it finds tools of the chat that no member can load. Of the two tools that read a web page a
 * member gets one, as the chat does (tool-surface.ts): `fetch_url` is asked about as a command, page by page.
 */
export interface MemberSafeToolsOptions {
  /** Admit verified read-only MCP tools from configured connected servers in a trusted workspace. */
  readonly allowReadOnlyMcp?: boolean;
  /** Optional allowlist of configured MCP server names (`provenance.source`). */
  readonly allowedMcpServers?: ReadonlySet<string>;
}

export function memberSafeTools(
  tools: readonly ToolDefinition[],
  options?: MemberSafeToolsOptions,
): ToolDefinition[] {
  const allowReadOnlyMcp = options?.allowReadOnlyMcp === true;
  const mcpOptions =
    options?.allowedMcpServers !== undefined
      ? { allowedServers: options.allowedMcpServers }
      : undefined;
  const safe = tools
    .filter((tool) => tool.name !== TOOL_SEARCH_TOOL_NAME)
    .filter((tool) => {
      const annotations = ownField(tool, "annotations");
      if (
        isOwnReadOnly(annotations) &&
        countsAsReadOnlyTool(tool) &&
        ownField(annotations, "destructive") !== true
      ) {
        return true;
      }
      if (allowReadOnlyMcp && isVerifiedReadOnlyMcpTool(tool, mcpOptions)) {
        return true;
      }
      return isRuntimeEvidenceArtifactTool(tool) && toolScopeHintsCount(tool);
    });
  return safe.some((tool) => tool.name === "web_fetch") ? safe.filter((tool) => tool.name !== "fetch_url") : safe;
}

/** Read-only MCP tools admitted for society members under the given options. */
export function memberReadOnlyMcpTools(
  tools: readonly ToolDefinition[],
  options?: MemberSafeToolsOptions,
): ToolDefinition[] {
  return memberSafeTools(tools, options).filter((tool) => {
    const annotations = ownField(tool, "annotations");
    const provenance = annotations != null ? ownField(annotations, "provenance") : undefined;
    return provenance != null && ownField(provenance, "kind") === "mcp";
  });
}

const memberSafeOptionsOf = (
  options: Pick<CreateToolCapableSocietyMemberRunnerOptions, "allowReadOnlyMcp" | "allowedMcpServers">,
): MemberSafeToolsOptions | undefined =>
  options.allowReadOnlyMcp === true
    ? {
        allowReadOnlyMcp: true,
        ...(options.allowedMcpServers !== undefined ? { allowedMcpServers: options.allowedMcpServers } : {}),
      }
    : undefined;

/** The tools that every helper of a runner holds; one with a copy of the folder gets more (`memberCopies`). */
const toolsOfHelpers = (
  options: Pick<CreateToolCapableSocietyMemberRunnerOptions, "tools" | "nesting" | "allowReadOnlyMcp" | "allowedMcpServers">,
): ToolDefinition[] => [
  ...memberSafeTools(options.tools, memberSafeOptionsOf(options)),
  ...memberNestingTools(options.nesting),
];

/** Whether no helper of a runner with these options holds a tool that changes something. A team it may start has the same helpers. */
export const helpersOnlyRead = (
  options: Pick<CreateToolCapableSocietyMemberRunnerOptions, "tools" | "nesting" | "memberCopies" | "allowReadOnlyMcp" | "allowedMcpServers">,
): boolean => {
  const safeOptions = memberSafeOptionsOf(options);
  const mcpOptions =
    safeOptions?.allowedMcpServers !== undefined
      ? { allowedServers: safeOptions.allowedMcpServers }
      : undefined;
  return (
    options.memberCopies === undefined &&
    toolsOfHelpers(options).every((tool) => {
      const annotations = ownField(tool, "annotations");
      return (
        (countsAsReadOnlyTool(tool) && ownField(annotations, "destructive") !== true) ||
        (safeOptions?.allowReadOnlyMcp === true && isVerifiedReadOnlyMcpTool(tool, mcpOptions)) ||
        isRuntimeEvidenceArtifactTool(tool) ||
        options.nesting?.tools.includes(tool) === true
      );
    })
  );
};

/**
 * A member's system prompt is its OWN role framing layered ON TOP OF the base agent's full context,
 * never a replacement for it. The base agent's instructions carry everything a member also needs to
 * do real work — the task/fixture guidance (e.g. "the project lives on the local GitLab at <url>"),
 * environment posture, and the organ-aware operating notes. Replacing them left members context-blind
 * (they would, e.g., browse the public internet instead of the task's isolated fixture). So the member
 * role is APPENDED after the inherited context: full context first, then "here is your slice of it".
 */
function composeMemberInstructions(baseInstructions: string, roleFraming: string): string {
  const base = baseInstructions.trim();
  const role = omegaWrote(`${roleFraming} ${MEMBER_INSPECTION_PLAN_GUIDANCE} ${MEMBER_SEARCH_QUERY_GUIDANCE}`);
  return base.length > 0
    ? `${base}\n\n--- Your role on this task ---\n${role}`
    : role;
}

const MEMBER_INSPECTION_PLAN_GUIDANCE =
  "When independent read-only tool calls (such as inspections, status checks, or file reads) have known arguments, request them together in one tool-call plan and inspect every result. " +
  "Keep dependent steps, stateful interactions, and approval-requiring actions sequential; do not guess inputs that require an earlier result. " +
  "Do not add reads just to fill a batch.";

/**
 * A member may recall through the base agent's existing memory policy, but its assigned prompt and
 * provisional draft are orchestration state rather than conversation authority. Copy the policy so
 * every member entry path gets the same write boundary without mutating the root agent definition.
 */
function memberBaseAgent(baseAgent: AgentSpec): AgentSpec {
  if (baseAgent.memory === undefined) return baseAgent;
  return {
    ...baseAgent,
    memory: {
      ...baseAgent.memory,
      writeUserMessages: false,
      writeAssistantMessages: false,
    },
  };
}

/** What stands in front of the parts of a request to a member. */
omegaWrote(
  [
    "--- Your role on this task ---",
    "Overall request:",
    "Shared brain context:",
    "Assigned independent sub-task:",
    "Assigned society subtask:",
    "Subtask contract:",
    "SUBTASK CONTRACT:",
    "Dependency evidence:",
    "Runtime memory recall:",
    "Shared memory recall:",
    "SHARED MEMORY RECALL:",
    "Adopted capabilities:",
  ].join("\n"),
);

const ELASTIC_MEMBER_ROLE =
  "You are one tool-capable member of an elastic society working in parallel. " +
  "Complete ONLY your assigned sub-task, using the available inspection and evidence-fetch tools when they help. " +
  "Do not edit user files, delete files, run mutating commands, or make irreversible changes. An evidence fetch may save only its runtime-owned sandbox artifact. " +
  "Return a concise, self-contained result with concrete evidence from any tools you used.";

const SOCIETY_MEMBER_ROLE =
  "You are one tool-capable member of a fixed Omega society. " +
  "Complete ONLY your assigned society subtask, using the available inspection and evidence-fetch tools when they help. " +
  "Do not edit user files, delete files, run mutating commands, or make irreversible changes. An evidence fetch may save only its runtime-owned sandbox artifact. " +
  "Return a concise, self-contained artifact with concrete evidence from any tools you used.";

const MEMBER_TERMINAL_CANDIDATE_GUIDANCE = omegaWrote(
  "If this assigned subtask yields a concrete terminal candidate for the overall request, end with exactly one " +
  "single-line marker in this form: FINAL ANSWER: <candidate>. Emit that marker exactly once. If this subtask " +
  "yields only supporting evidence, analysis, artifact paths, or an unresolved result, do not emit any " +
  "FINAL ANSWER: line.",
);

export function buildToolCapableElasticMemberAgent(input: {
  readonly baseAgent: AgentSpec;
  readonly tools: readonly ToolDefinition[];
  readonly statefulToolOwner?: boolean;
}): AgentSpec {
  const baseAgent = memberBaseAgent(input.baseAgent);
  return {
    ...baseAgent,
    id: ELASTIC_MEMBER_AGENT_ID,
    name: "Elastic Society Member",
    instructions: composeMemberInstructions(baseAgent.instructions, ELASTIC_MEMBER_ROLE),
    tools: input.tools.map((tool) => tool.name),
    // One owner keeps dependent browser open/click/hover steps ordered. Stateless corroborators may
    // still issue independent reads concurrently.
    toolConcurrency: input.statefulToolOwner === true ? 1 : 4,
  };
}

export function buildToolCapableSocietyMemberAgent(input: {
  readonly baseAgent: AgentSpec;
  readonly tools: readonly ToolDefinition[];
}): AgentSpec {
  const baseAgent = memberBaseAgent(input.baseAgent);
  return {
    ...baseAgent,
    id: SOCIETY_MEMBER_AGENT_ID,
    name: "Society Member",
    instructions: composeMemberInstructions(baseAgent.instructions, SOCIETY_MEMBER_ROLE),
    tools: input.tools.map((tool) => tool.name),
    toolConcurrency: 4,
  };
}

function contentToText(content: RunOutput["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  return content
    .map((part: ContentPart) => (part.type === "text" ? part.text : JSON.stringify(part)))
    .join("");
}

const USE_MEMBER_TOOLS = omegaWrote(
  "Use member-safe inspection and evidence-fetch tools when useful. Runtime-owned sandbox artifacts saved by an evidence fetch are allowed: cite their exact paths so the finalizer can inspect them. If deterministic computation needs an unavailable executor or any user/workspace mutation, return the validated artifact paths and schema, mark the candidate unresolved, and report the required next step instead of guessing or performing that mutation.",
);

function memberRuntimePrompt(input: ElasticMemberRunnerInput): string {
  const laneRole = input.laneRole ?? "primary";
  const statefulToolOwner = input.statefulToolOwner ?? true;
  const blocks = [
    `Overall request:\n${input.question}`,
    input.priorKnowledge !== undefined ? `Shared brain context:\n${input.priorKnowledge}` : undefined,
    `Assigned independent sub-task:\n${input.unit.subtask}`,
    input.ownsPart === true ? omegaWrote("You own this part of the request: do all of it yourself, completely, and return your result for it. Other members own the other parts.") : laneRole === "primary"
      ? omegaWrote("You are the primary end-to-end executor. Own acquisition through deterministic computation and return one evidence-linked candidate. For a finite collection, use a bounded batch-fetch tool when available instead of one model/tool round trip per item.")
      : omegaWrote("You are a bounded corroborator. Verify one distinct ambiguity or source; do not repeat the primary executor's full collection or stateful browser sequence."),
    statefulToolOwner
      ? omegaWrote("You are the sole owner of shared stateful interactive tools for this society turn. Keep navigation and every dependent interaction in this lane and in causal order.")
      : omegaWrote("Shared stateful interactive tools are intentionally not mounted in this lane; use stateless evidence tools only."),
    USE_MEMBER_TOOLS,
    MEMBER_TERMINAL_CANDIDATE_GUIDANCE,
    ELASTIC_MEMBER_ASK_NOTE,
  ].filter((block): block is string => block !== undefined && block.trim().length > 0);
  return blocks.join("\n\n");
}

/** An elastic team's members work their own units and have no ask: they are told so, in one line. */
export const ELASTIC_MEMBER_ASK_NOTE = omegaWrote(societyCannotAskNote("an elastic team's members work on their own sub-tasks and do not ask each other"));

function subtaskContractPrompt(input: FixedSocietyMemberRunnerInput): string {
  const subtask = input.context.subtask;
  return [
    `id: ${subtask.id}`,
    `role: ${subtask.role}`,
    `successCriterion: ${subtask.successCriterion}`,
    `dependsOn: ${subtask.dependsOn.length > 0 ? subtask.dependsOn.join(", ") : "(none)"}`,
  ].join("\n");
}

function fixedSocietyMemberRuntimePrompt(input: FixedSocietyMemberRunnerInput, knowsItsWork = false): string {
  const blocks = [
    `Society id: ${input.societyId}`,
    `Member id: ${input.assignee}`,
    `Assigned society subtask:\n${input.objective}`,
    `Subtask contract:\n${subtaskContractPrompt(input)}`,
    input.context.childHandoffContext,
    input.meshInbox.trim().length > 0 ? input.meshInbox : undefined,
    input.context.dependencyContext.trim().length > 0
      ? `Dependency evidence:\n${input.context.dependencyContext}`
      : undefined,
    input.context.recalledMemory.trim().length > 0
      ? `Runtime memory recall:\n${input.context.recalledMemory}`
      : undefined,
    input.context.adoptedCapabilities.trim().length > 0
      ? `Adopted capabilities:\n${input.context.adoptedCapabilities}`
      : undefined,
    knowsItsWork ? undefined : USE_MEMBER_TOOLS,
    knowsItsWork ? undefined : MEMBER_TERMINAL_CANDIDATE_GUIDANCE,
  ].filter((block): block is string => block !== undefined && block.trim().length > 0);
  return blocks.join("\n\n");
}

export function createToolCapableElasticMemberRunner(
  options: CreateToolCapableElasticMemberRunnerOptions
): ElasticMemberRunner {
  const scopedTools = [...memberSafeTools(options.tools, memberSafeOptionsOf(options)), ...memberNestingTools(options.nesting)], swarmReadOnlyMcp = frozenSwarmReadOnlyMcpAllowance(options);
  const retriedParts = new Set<string>();

  return async (input) => {
    const statefulToolOwner = input.statefulToolOwner ?? true;
    const laneTools = statefulToolOwner
      ? scopedTools
      : scopedTools.filter((tool) => !tool.name.startsWith("browser_"));
    const elasticRoute = await resolveElasticMemberExecutionRoute(options, input); const memberAgent = applyRouteToMemberAgent(buildToolCapableElasticMemberAgent({
      baseAgent: options.baseAgent,
      tools: laneTools,
      statefulToolOwner,
    }), elasticRoute);
    const laneToolCallBudget = options.toolCallBudgetForLane?.(input) ?? options.toolCallBudget;
    const identities = createMemberToolIdentityTracker(), noProgress = createNoProgressWatch(HELPER_STEPS_WITHOUT_NEWS);
    const toolResults: ToolResult[] = [];
    const runInput: RunInput = {
      input: withTeamNote(memberRuntimePrompt(input), options.nesting),
      sessionId: `${options.sessionId}:elastic:${input.unit.id}`,
      workspaceId: options.workspaceId,
      ...(options.userId !== undefined ? { userId: options.userId } : {}),
      ...(input.history !== undefined ? { history: [...input.history] as Message[] } : {}),
      metadata: {
        society: "elastic",
        memberAgentId: memberAgent.id,
        toolScope: "member-safe-evidence",
        unitId: input.unit.id,
        subtask: input.unit.subtask, omegaSyntheticTurn: "society-member", // the prompt holds other members' work: not the user's word
      } satisfies JsonObject,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    };
    const watched = { ...(options.runId !== undefined ? { runId: options.runId } : {}), memberId: input.memberId ?? input.unit.id, task: input.unit.subtask };
    let committedHistory: Message[] | undefined;
    let stepsNotKept = 0;
    const run = await runMemberWithSecondTry({
      partKey: input.unit.id,
      retriedParts,
      initialInput: runInput,
      committedHistory: () => committedHistory,
      stepsNotKept: () => stepsNotKept, onAttempt: input.onRetry,
      signal: input.signal,
      noProgressStopped: () => noProgress.stopped(),
      budget: laneToolCallBudget,
      onRetry: () => tellRetry(options.watch, watched, 2),
      // An elastic member has no standing role: its card says only that a team member asks.
      runOnce: (attemptInput) => asHelper(watched, () => askingForOwner({ label: ELASTIC_MEMBER_CARD_LABEL, ...(swarmReadOnlyMcp !== undefined ? { swarmReadOnlyMcp } : {}) }, () => options.runtime.run(memberAgent, attemptInput, {
        ...(input.signal !== undefined ? { signal: input.signal } : {}), ...memberRouteRunOptions(elasticRoute),
        ...(laneToolCallBudget !== undefined ? { toolCallBudget: laneToolCallBudget } : {}),
        // A nested member may execute only the read-only schemas explicitly mounted on its agent.
        strictToolAllowlist: true,
        // Member drafts are provisional orchestration state. They may recall established lessons,
        // but only the owning root turn may promote an accepted presentation into episode memory.
        suppressEmbodimentEpisodeWrites: true,
        // Raw member arguments are subtask-local orchestration data, not reusable global recipes.
        suppressAdaptiveToolObservations: true,
        onTurnCommitted: (turn) => {
          const kept = stripSystemMessages(turn.messages);
          if (kept.length > 0) committedHistory = kept;
          stepsNotKept = 0;
        },
        onModelResponse: (response, context) => input.onUsage?.(response.usage, {
          providerId: context.providerId,
          model: context.model,
          ...(context.route !== undefined ? { route: context.route } : {})
        }),
        ...memberStepHooks(options.watch, watched),
        onToolPlan: async (calls, context) => {
          if (calls.length > 0) stepsNotKept += 1;
          identities.plan(calls, context);
          for (const call of calls) {
            const identity = identities.call(call);
            await options.onToolCall?.({
              unitId: input.unit.id,
              subtask: input.unit.subtask,
              call,
              ...(identity !== undefined ? { identity } : {}),
            });
          }
        },
        onToolResult: async (result, context) => {
          stepsNotKept += 1;
          toolResults.push(result);
          const identity = identities.result(result, context);
          await options.onToolResult?.({ unitId: input.unit.id, subtask: input.unit.subtask, result, ...(identity !== undefined ? { identity } : {}) });
          // Scripts have no budget here: their helpers run as before.
          const stop = laneToolCallBudget === undefined ? undefined : noProgressStop(noProgress, context?.call, result, undefined, context?.runId); return stop ?? noProgressQuestion(noProgress);
        },
      })), input.signal),
    });
    tellResult(options.watch, watched, contentToText(run.content));
    return {
      text: contentToText(run.content),
      toolResults: toolResults.length > 0 ? toolResults : run.toolResults,
    };
  };
}

/** The approval card's "from" line for an elastic member, which has no role to name. */
export const ELASTIC_MEMBER_CARD_LABEL = "team member";

/** The approval card's "from" line for a member: its role, never the engine's instance id. */
export function societyMemberCardLabel(assignee: string): string {
  return `team member ${roleOfMemberLabel(assignee) ?? assignee}`;
}

export function createToolCapableSocietyMemberRunner(
  options: CreateToolCapableSocietyMemberRunnerOptions
): FixedSocietyMemberRunner {
  const scopedTools = toolsOfHelpers(options), swarmReadOnlyMcp = frozenSwarmReadOnlyMcpAllowance(options);
  const retriedParts = new Set<string>();
  const memberAgent = buildToolCapableSocietyMemberAgent({
    baseAgent: options.baseAgent,
    tools: scopedTools,
  });

  return async (input) => {
    const identities = createMemberToolIdentityTracker(), noProgress = createNoProgressWatch(HELPER_STEPS_WITHOUT_NEWS);
    const plannedAt = new WeakMap<ToolCall, number>();
    // ask_member: the society's ask, mounted on the runtime's registry for this member's run only. A member that
    // cannot ask is told why in one line, so no ask tool is ever offered that does nothing.
    const registry = options.runtime.tools, copy = registry !== undefined ? memberCopyScope(options.memberCopies, input.context, boardOf(options)) : undefined;
    const askTools = registry !== undefined ? createSocietyExecutorAskTools(input.context) : [];
    const askNote = omegaWrote(societyExecutorAskNote(input.context, askTools.length > 0, "this member's runtime has no tool registry to mount the ask_member tool on"));
    const memberRoute = await resolveFixedMemberExecutionRoute(options, input); const agent: AgentSpec = applyRouteToMemberAgent({
      ...memberAgent,
      instructions: `${copy?.role !== undefined ? composeMemberInstructions(memberBaseAgent(options.baseAgent).instructions, copy.role) : memberAgent.instructions} ${askNote}${copy !== undefined ? ` ${omegaWrote(copy.note)}` : ""}`,
      ...(askTools.length > 0 || copy !== undefined ? { tools: [...new Set([...(memberAgent.tools ?? []), ...askTools.map((tool) => tool.name), ...(copy?.tools ?? []).map((tool) => tool.name)])] } : {}),
    }, memberRoute);
    const runInput: RunInput = {
      input: withTeamNote(`${options.isFor === undefined ? "" : `${FOR_ALL_PARTS}\n${options.isFor}\n\n`}${fixedSocietyMemberRuntimePrompt(input, copy?.role !== undefined)}`, options.nesting),
      sessionId: `${options.sessionId}:society:${input.societyId}:${input.subtaskId}:${input.assignee}`,
      workspaceId: options.workspaceId,
      ...(options.userId !== undefined ? { userId: options.userId } : {}),
      metadata: {
        society: "fixed",
        memberAgentId: memberAgent.id,
        toolScope: copy !== undefined && copy.root !== "" ? "member-copy" : "member-safe-evidence",
        societyId: input.societyId,
        memberId: input.assignee,
        subtaskId: input.subtaskId,
        objective: input.objective, omegaSyntheticTurn: "society-member", ...memberRouteMetadata(memberRoute), // as in the elastic runner above
      } satisfies JsonObject,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    };
    const watched = { teamId: input.societyId, memberId: input.assignee, partId: input.subtaskId, task: input.objective };
    let committedHistory: Message[] | undefined;
    let stepsNotKept = 0;
    let turnsBefore = 0;
    const run = await runMemberWithSecondTry({
      partKey: `${input.societyId}:${input.subtaskId}`,
      retriedParts,
      initialInput: runInput,
      committedHistory: () => committedHistory,
      stepsNotKept: () => stepsNotKept,
      signal: input.signal,
      noProgressStopped: () => noProgress.stopped(),
      budget: options.toolCallBudget,
      onRetry: () => tellRetry(options.watch, watched, 2),
      // The member's cards: withdrawn when it stops, its timeout paused while they wait.
      runOnce: (attemptInput) => withMemberNestingScope(input, memberRoute, () => asHelper(watched, () => runWithScopedTools(registry ?? {}, copy !== undefined ? [...askTools, ...copy.tools] : askTools, () => askingForOwner({ ...(input.signal !== undefined ? { signal: input.signal } : {}), ...(input.pauseTimeout !== undefined ? { pauseTimeout: input.pauseTimeout } : {}), label: societyMemberCardLabel(input.assignee), ...(swarmReadOnlyMcp !== undefined ? { swarmReadOnlyMcp } : {}) }, () => options.runtime.run(agent, attemptInput, {
        ...(input.signal !== undefined ? { signal: input.signal } : {}), ...memberRouteRunOptions(memberRoute),
        ...(options.toolCallBudget !== undefined ? { toolCallBudget: options.toolCallBudget } : {}),
        // A nested member may execute only the read-only schemas explicitly mounted on its agent.
        strictToolAllowlist: true,
        // Preserve embodiment recall/progress while preventing this provisional member artifact from
        // becoming a durable conversation episode before root synthesis accepts it.
        suppressEmbodimentEpisodeWrites: true,
        // Preserve existing adaptive recall without teaching global organs provisional member args.
        suppressAdaptiveToolObservations: true,
        onTurnCommitted: (turn) => {
          const kept = stripSystemMessages(turn.messages);
          if (kept.length > 0) committedHistory = kept;
          turnsBefore = Math.max(turnsBefore, turn.index + 1);
          stepsNotKept = 0;
        },
        onModelResponse: (response, context) => input.onUsage?.(response.usage, {
          providerId: context.providerId,
          model: context.model,
          ...(context.route !== undefined ? { route: context.route } : {})
        }),
        ...memberStepHooks(options.watch, watched),
        onToolPlan: async (calls, context) => {
          if (calls.length > 0) stepsNotKept += 1;
          identities.plan(calls, context);
          const plannedAtMs = Date.now();
          for (const call of calls) plannedAt.set(call, plannedAtMs);
          for (const call of calls) {
            const identity = identities.call(call);
            await options.onToolCall?.({
              memberId: input.assignee,
              subtaskId: input.subtaskId,
              objective: input.objective,
              call,
              ...(identity !== undefined ? { identity } : {}), ...worktreeIn(options, input.subtaskId),
            });
          }
        },
        onToolResult: async (result, context) => {
          stepsNotKept += 1;
          const plannedAtMs = context?.call !== undefined ? plannedAt.get(context.call) : undefined;
          const observedResult: ToolResult = { ...result, metadata: { ...result.metadata,
            societyMemberObservation: {
              ...(plannedAtMs !== undefined ? { plannedAtMs } : {}),
              settledAtMs: Date.now(),
            },
          } };
          // Tree observation is not an execution or receipt-persistence boundary.
          try { await input.onToolResult?.(observedResult); } catch { /* keep the host receipt and member result */ }
          const identity = identities.result(result, context);
          await options.onToolResult?.({
            memberId: input.assignee,
            subtaskId: input.subtaskId,
            objective: input.objective,
            result: observedResult,
            ...(identity !== undefined ? { identity } : {}), ...worktreeIn(options, input.subtaskId),
          });
          // A steer queued for this member reaches its next model call, after this turn's tool results.
          const steers = input.context.takeSteers?.(turnsBefore + (context?.turn ?? 0) + 2).map(saidToMember), stop = options.toolCallBudget === undefined ? undefined : noProgressStop(noProgress, context?.call, result, undefined, context?.runId), question = [...(boardOf(options)?.newsFor(input.subtaskId) ?? []), ...noProgressQuestion(noProgress)];
          return stop === undefined ? (question.length === 0 ? steers : [...(steers ?? []), ...question]) : { ...stop, messages: [...(steers ?? []), ...stop.messages] };
        },
      }))), input.signal, () => options.onAsks?.(input.subtaskId))),
    });
    tellResult(options.watch, watched, contentToText(run.content)); options.onAnswer?.(input.subtaskId, contentToText(run.content));
    return contentToText(run.content);
  };
}

// PPOLL-GRANTS-c (final check HIGH-A): whether a tool's own annotations declare it read-only, never Object.prototype's.
// Kept at the end of the file so the lines above do not move.
function isOwnReadOnly(annotations: ToolDefinition["annotations"]): boolean {
  return annotations !== undefined && annotations !== null && ownField(annotations, "readOnly") === true;
}

/** The opt-in member copies, merged into the `CreateToolCapableSocietyMemberRunnerOptions` declared above (declared here so the lines above do not move). */
export interface CreateToolCapableSocietyMemberRunnerOptions {
  /**
   * Opt-in (a society run with `memberCopies` on): a member that core gives a work directory under the workspace's
   * `.omega/society-copies` gets the chat's own file and shell tools, rooted in that directory and nowhere else. Absent,
   * or for a member with no such directory, the member keeps exactly `memberSafeTools`.
   */
  readonly memberCopies?: SocietyMemberCopyTools;
}

/** What a runner needs to root a member's file and shell tools in its own copy. */
export interface SocietyMemberCopyTools {
  /** The user's workspace root. A member's directory must be inside its `.omega/society-copies` to get any tool. */
  readonly workspaceRoot: string;
  /**
   * The session's own file and shell tool definitions (the chat's tool factories, with their approval policies). Only the
   * ones named in {@link SOCIETY_MEMBER_COPY_TOOL_NAMES} are used.
   */
  readonly tools: readonly ToolDefinition[];
  /**
   * A sandbox rooted at `root` with the session's own sandbox policy (`chatSandboxPolicy`: its command rules, shell
   * confinement and anti-leak paths). Its root check refuses a path with a `..` that leaves the root, an absolute path
   * outside it, and a path through a symbolic link (or a linked parent) that resolves outside it, for the file tools'
   * paths and the shell's working directory alike (`LocalSandbox`). What a shell command itself touches is governed as
   * the session's own shell is: by the policy's confinement where the host has it, and by the approval card for each
   * command. One is made per tool call and disposed after it.
   */
  readonly sandboxFor: (root: string) => Sandbox | Promise<Sandbox>;
}

/** The chat's file and shell tools a copy member gets, each rooted in its copy. */
export const SOCIETY_MEMBER_COPY_TOOL_NAMES: readonly string[] = Object.freeze([
  "file_list", "file_read", "file_search", "grep", "find_files",
  "file_write", "edit_file", "file_delete", "file_move", "shell", "terminal_exec",
]);

/** The member's directory when it is inside the workspace's `.omega/society-copies`, else undefined. */
function memberCopyDirectory(workspaceRoot: string, workDirectory: unknown, copiesDirectory?: string): string | undefined {
  if (typeof workDirectory !== "string" || workDirectory.length === 0) return undefined;
  const copies = path.resolve(copiesDirectory ?? path.join(workspaceRoot, SOCIETY_COPIES_DIRECTORY));
  const directory = path.resolve(workDirectory);
  const relative = path.relative(copies, directory);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative) ? directory : undefined;
}

/**
 * A copy member's tools: each of the session's file and shell tools, unchanged (its name, schema, annotations and
 * approval policy, so the session's approval card still fires), run against a sandbox rooted in the member's copy.
 * Undefined, so the member keeps `memberSafeTools`, without `memberCopies` or without a copy directory.
 */
function memberFileScope(
  memberCopies: SocietyMemberCopyTools | undefined,
  context: FixedSocietyMemberRunnerInput["context"],
): MemberCopyScope | undefined {
  if (memberCopies === undefined) return undefined;
  const lane = openLane(memberCopies, context), root = lane?.root ?? memberCopyDirectory(memberCopies.workspaceRoot, context.workDirectory, memberCopies.copiesDirectory);
  if (root === undefined) return undefined;
  const part = memberCopies.forPart?.(context.subtask), tools = (part?.tools ?? memberCopies.tools)
    .filter((tool) => SOCIETY_MEMBER_COPY_TOOL_NAMES.includes(tool.name))
    .map((tool): ToolDefinition => ({
      ...tool,
      execute: async (args, toolContext) => {
        const sandbox = await memberCopies.sandboxFor(root);
        try {
          return await tool.execute(args, { ...toolContext, sandbox });
        } finally {
          await sandbox.dispose?.().catch(() => undefined);
        }
      },
    }));
  if (tools.length === 0) return undefined; if (part !== undefined) return { root, tools, note: lane === undefined ? part.note : `${lane.note} ${part.note}`, role: part.role }; if (lane !== undefined) return { root, tools, note: lane.note, role: SOCIETY_WORKTREE_ROLE };
  return {
    root,
    tools,
    note: `You work in your own copy of the workspace (${root}). Your file tools act only inside it: a path that leaves it is refused. ` +
      "Shell commands start in it and run under the session's sandbox and approval rules; keep them inside your copy. " +
      "Editing files and running commands there is your part of the task; each call still asks for approval as in the session. " +
      "The user's files change only when the user approves the team's changes at the end.",
  };
}

// Imports for the opt-in member copies, at the end so the lines above do not move.
import path from "node:path";
import type { Sandbox } from "@omega/core";
import { SOCIETY_COPIES_DIRECTORY } from "./member-copies.js";

/**
 * Nesting: a member that may start a society of its own. Members are sent `memberSafeTools` only, which never includes
 * a tool that starts a society; a host that lets the run nest passes those tools here, as it built them (never picked
 * from `tools` by name, so no other tool can pass as one). A member gets them only while the run has a level left
 * below it (`depth` above 1). The society such a tool starts takes its turns from the run's member limit (core
 * society-run-limiter.ts): the member gives its turn back while it runs, and the run's budgets stop its admission.
 */
export interface MemberNestingOptions {
  /** The tools that start a society, such as `delegate_to_society`, built by the host for this run's members. */
  readonly tools: readonly ToolDefinition[];
  /** The run's depth at this member: any whole number, or Infinity. Above 1, the member gets `tools`. */
  readonly depth: number;
}

/** Nesting, merged into the `CreateToolCapableElasticMemberRunnerOptions` declared above (declared here so the lines above do not move). */
export interface CreateToolCapableElasticMemberRunnerOptions {
  readonly nesting?: MemberNestingOptions;
}

/** Nesting, merged into the `CreateToolCapableSocietyMemberRunnerOptions` declared above (declared here so the lines above do not move). */
export interface CreateToolCapableSocietyMemberRunnerOptions {
  readonly nesting?: MemberNestingOptions;
}

/** The tools that let a member start a society: the host's, while the run's depth leaves a level below the member. */
export function memberNestingTools(nesting: MemberNestingOptions | undefined): readonly ToolDefinition[] {
  return nesting !== undefined && nesting.depth > 1 ? nesting.tools : [];
}

/** Where the copies are, merged into the `SocietyMemberCopyTools` declared above (declared here so the lines above do not move). */
export interface SocietyMemberCopyTools {
  /** The folder the run's copies are made under (`--copies-dir`). Default `.omega/society-copies` in the workspace. */
  readonly copiesDirectory?: string;
}

/** A plan can hand a member a part such as "fan out to 1,000 agents": without a tool for it, it looks for one until it is stopped. */
const NO_TEAM_OF_ITS_OWN = omegaWrote(
  "You cannot start agents, and no search will find a tool for it. If your part asks for a team or for many agents, do that part yourself and return its result.",
);
const withTeamNote = (prompt: string, nesting: MemberNestingOptions | undefined): string =>
  memberNestingTools(nesting).length > 0 ? prompt : `${prompt}\n\n${NO_TEAM_OF_ITS_OWN}`;

// Imported last so the lines above keep their numbers.
import { TOOL_SEARCH_TOOL_NAME } from "../chat/tool-surface.js";
import { createNoProgressWatch, HELPER_STEPS_WITHOUT_NEWS, noProgressQuestion, noProgressStop } from "../chat/no-progress.js";
import { saidToMember } from "../chat/steer-delivery.js";

/** A watcher of the helpers' steps, merged into the runner options declared above (declared here so the lines above do not move). */
export interface CreateToolCapableElasticMemberRunnerOptions {
  readonly watch?: TeamWatch;
  /** The run id of the team's events: the members of every elastic team have the same ids. */
  readonly runId?: string;
}
export interface CreateToolCapableSocietyMemberRunnerOptions {
  readonly watch?: TeamWatch;
  /** What all the parts of the team are for: a member reads it above its own part. */
  readonly isFor?: string;
  /** Called with a member's part and its answer. A member that is asked once more answers once more. */
  readonly onAnswer?: (subtaskId: string, answer: string) => void;
  /** Called with a member's part when that member asks its model. */
  readonly onAsks?: (subtaskId: string) => void;
}
import { FOR_ALL_PARTS } from "../chat/named-parts.js";
import { asHelper, memberStepHooks, tellResult, type MemberStepHooks, type TeamWatch } from "./member-watch.js";

/** What the member of one part gets, merged into the `SocietyMemberCopyTools` declared above (declared here so the lines above do not move). */
export interface SocietyMemberCopyTools {
  /** Where the parts of a team differ: the part's tools, and in place of the usual words what its member is and how it works. */
  readonly forPart?: (part: { readonly id: string }) => { readonly tools: readonly ToolDefinition[]; readonly role: string; readonly note: string } | undefined;
}

// Automatic second try for a failed agent (with committed history preserved, counting into the same budget).
import {
  DeniedToolUnavailableError,
  isModelStreamStalledError,
  isModelTransportFinal,
  isModelTransportRetriesExhausted,
  isOneKeyFailoverForbidden,
  isProviderMaskRefusal,
  modelErrorHttpStatus,
  modelRetryEnabled,
  modelRequestDispatchState,
} from "@omega/core";
import { elasticToolCallAllowanceAvailable } from "./elastic-execution-bound.js";
import { tellRetry } from "./member-watch.js";
import { societyProviderRefusal } from "./member-output-check.js";
import { SocietySpendBudgetError } from "./society-usage-ledger.js";

const NON_RECOVERABLE_MEMBER_ERROR =
  /\b(4(?:0[01345]|22)|429|too many requests|rate[- ]?limit|plan limit|usage limit|quota|insufficient_quota|billing|payment required|credit balance|out of credits?|insufficient (?:credits?|balance|funds)|bad request|invalid_request|unauthorized|forbidden|invalid[_ -](?:x[_ -])?api[_ -]key|authentication|budget exhausted|spend budget|tool call budget|aborted|cancelled|canceled|no progress)\b/iu;

const DOUBLE_STALL_MESSAGE = /model stream stalled.*(?:2 attempts|attempts,.*stalled)/iu;

function stripSystemMessages(messages: readonly Message[]): Message[] {
  return messages.filter((message) => message.role !== "system");
}

function secondTryRunInput(base: RunInput, committed: readonly Message[] | undefined): RunInput {
  if (committed === undefined || committed.length === 0) return base;
  return {
    ...base,
    history: [...committed],
    input:
      "Your previous attempt was interrupted by a temporary error. The conversation above contains what you already found and produced. Continue from there without repeating finished work, and finish your assigned task.",
  };
}

function isRecoverableMemberFailure(
  error: unknown,
  state: {
    readonly signal?: AbortSignal | undefined;
    readonly noProgressStopped: boolean;
    readonly budget?: RuntimeToolCallBudget | undefined;
    readonly hasKept: boolean;
    readonly stepsNotKept: number;
  },
): boolean {
  if (state.signal?.aborted === true || state.noProgressStopped || state.stepsNotKept > 0) return false;
  if (!modelRetryEnabled(process.env.OMEGA_MODEL_RETRY, true)) return false;
  if (state.budget !== undefined && !elasticToolCallAllowanceAvailable(state.budget)) return false;
  if (error instanceof SocietySpendBudgetError) return false;
  if (error instanceof DeniedToolUnavailableError || isProviderMaskRefusal(error) || isOneKeyFailoverForbidden(error)) {
    return false;
  }
  if (error instanceof Error) {
    if (
      error.name === "AbortError" ||
      error.name === "OneKeyGatewayOutcomeUnknownError" ||
      error.name === "OneKeyGatewayRefusalError"
    ) {
      return false;
    }
  }
  const dispatch = modelRequestDispatchState(error);
  if (dispatch === true || dispatch === "unknown") return false;
  if (isModelStreamStalledError(error)) {
    if (error.attempts >= 2 || isModelTransportFinal(error)) return false;
  }
  // Q5: after finished committed steps, continuing with the kept transcript is a new continuation request,
  // not a replay of the failed one — only gateway dispatch uncertainty above forbids continuing.
  // Without finished steps, replaySafe:false and transportFinal-without-retries-spent veto retry.
  if (!state.hasKept) {
    if (typeof error === "object" && error !== null && ownField(error as Record<string, unknown>, "replaySafe") === false) {
      return false;
    }
    if (isModelTransportFinal(error) && !isModelTransportRetriesExhausted(error)) {
      return false;
    }
  }
  const status = modelErrorHttpStatus(error);
  if (status === 429 || (status !== undefined && status >= 400 && status < 500 && status !== 408)) {
    return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (societyProviderRefusal(message) !== undefined) return false;
  if (NON_RECOVERABLE_MEMBER_ERROR.test(message) || DOUBLE_STALL_MESSAGE.test(message)) return false;
  return true;
}

async function runMemberWithSecondTry<T>(params: {
  readonly partKey: string;
  readonly retriedParts: Set<string>;
  readonly initialInput: RunInput;
  readonly committedHistory: () => readonly Message[] | undefined;
  readonly stepsNotKept: () => number;
  readonly signal?: AbortSignal | undefined;
  readonly noProgressStopped: () => boolean;
  readonly budget?: RuntimeToolCallBudget | undefined;
  readonly onRetry: () => void;
  readonly onAttempt?: ((attempt: number) => void) | undefined;
  readonly runOnce: (input: RunInput) => Promise<T>;
}): Promise<T> {
  try {
    return await params.runOnce(params.initialInput);
  } catch (error) {
    const kept = params.committedHistory();
    if (
      params.retriedParts.has(params.partKey) ||
      !isRecoverableMemberFailure(error, {
        signal: params.signal,
        noProgressStopped: params.noProgressStopped(),
        budget: params.budget,
        hasKept: kept !== undefined && kept.length > 0,
        stepsNotKept: params.stepsNotKept(),
      })
    ) {
      throw error;
    }
    params.retriedParts.add(params.partKey);
    params.onRetry();
    params.onAttempt?.(2);
    return await params.runOnce(secondTryRunInput(params.initialInput, kept));
  }
}

// Worktrees and messages, declared here so the lines above do not move.
import type { SocietyMemberWorktree } from "./contract.js";
import type { SocietyBoard } from "./society-board.js";
import type { SocietyWorktreeLane } from "./society-worktrees.js";

interface MemberCopyScope {
  readonly root: string;
  readonly tools: readonly ToolDefinition[];
  readonly note: string;
  readonly role?: string;
}

/** Worktrees and messages, merged into the `SocietyMemberCopyTools` declared above. */
export interface SocietyMemberCopyTools {
  /**
   * The worktree that is open for a part now (`SocietyWorktrees.laneOf`): with it as its work directory the member's tools are
   * rooted there. A part without one keeps what it has.
   */
  readonly worktreeOf?: (partId: string) => SocietyWorktreeLane | undefined;
  /** Lets the members send each other messages while they work, those that only read too. */
  readonly board?: SocietyBoard;
  /** Whether a command in the sandbox of `root` can change nothing in these places. Without it nobody says so. */
  readonly keepsCommandsOutOf?: (root: string, places: readonly string[]) => boolean;
}

/** Messages for members that have no files of their own, merged into the options declared above. */
export interface CreateToolCapableSocietyMemberRunnerOptions {
  /** The one of the whole swarm, for those that began with it and those that joined later. */
  readonly board?: SocietyBoard;
}
const boardOf = (options: CreateToolCapableSocietyMemberRunnerOptions): SocietyBoard | undefined => options.memberCopies?.board ?? options.board;

/** Where the member works, merged into the events declared above. */
export interface SocietyMemberToolEvent {
  readonly worktree?: SocietyMemberWorktree;
}
export interface SocietyMemberToolCallEvent {
  readonly worktree?: SocietyMemberWorktree;
}

function worktreeIn(options: CreateToolCapableSocietyMemberRunnerOptions, partId: string): { readonly worktree?: SocietyMemberWorktree } {
  const lane = options.memberCopies?.worktreeOf?.(partId);
  return lane === undefined ? {} : { worktree: lane.identity };
}

/** The worktree of a member. It lies outside of the workspace, so it counts only when the swarm itself opened it for this very part. */
function openLane({ worktreeOf }: SocietyMemberCopyTools, { subtask, workDirectory }: FixedSocietyMemberRunnerInput["context"]): SocietyWorktreeLane | undefined {
  const lane = worktreeOf?.(subtask.id);
  return lane !== undefined && workDirectory !== undefined && path.resolve(workDirectory) === lane.root ? lane : undefined;
}

/** What a member has for its files, and with a board the tools for messages. */
function memberCopyScope(
  memberCopies: SocietyMemberCopyTools | undefined,
  context: FixedSocietyMemberRunnerInput["context"],
  board: SocietyBoard | undefined,
): MemberCopyScope | undefined {
  const scope = memberFileScope(memberCopies, context), { subtask } = context;
  if (board === undefined) return scope;
  const note = board.noteFor(subtask.id);
  return {
    root: "",
    ...scope,
    tools: [...(scope?.tools ?? []), ...board.toolsFor(subtask.id)],
    note: scope === undefined ? note : `${scope.note} ${note}`,
  };
}

/** A member that writes: the usual role says that it must not. */
const SOCIETY_WORKTREE_ROLE = omegaWrote(
  "You are one member of an Omega society, and you build your part of the work yourself. " +
  "Complete ONLY your assigned subtask: write whole files, build and test them, and repair what fails. " +
  "Return a short report of what you changed and how you checked it.",
);

/** Read-only MCP admission options for trusted workspaces, merged into the runner option interfaces declared above. */
export interface CreateToolCapableElasticMemberRunnerOptions {
  readonly allowReadOnlyMcp?: boolean;
  readonly allowedMcpServers?: ReadonlySet<string>;
}
export interface CreateToolCapableSocietyMemberRunnerOptions {
  readonly allowReadOnlyMcp?: boolean;
  readonly allowedMcpServers?: ReadonlySet<string>;
}

function frozenSwarmReadOnlyMcpAllowance(
  options: Pick<CreateToolCapableSocietyMemberRunnerOptions, "tools" | "allowReadOnlyMcp" | "allowedMcpServers">,
): SwarmReadOnlyMcpAllowance | undefined {
  if (options.allowReadOnlyMcp !== true) return undefined;
  const verified = memberReadOnlyMcpTools(options.tools, memberSafeOptionsOf(options));
  if (verified.length === 0) return undefined;
  const allowedToolNames = new Set<string>();
  const allowedServers = new Set<string>();
  for (const tool of verified) {
    const annotations = ownField(tool, "annotations");
    const provenance =
      annotations !== undefined && annotations !== null && typeof annotations === "object"
        ? ownField(annotations, "provenance")
        : undefined;
    const source =
      provenance !== undefined && provenance !== null && typeof provenance === "object"
        ? ownField(provenance, "source")
        : undefined;
    if (typeof source === "string" && source.trim() !== "") {
      allowedToolNames.add(tool.name);
      allowedServers.add(source);
    }
  }
  return allowedToolNames.size > 0 && allowedServers.size > 0
    ? { allowedToolNames, allowedServers }
    : undefined;
}

// Per-worker model & reasoning effort routing + recursive parent/depth tracking (declared at end so lines above stay stable).
import { AsyncLocalStorage } from "node:async_hooks";
import {
  resolveSwarmMemberRoute,
  swarmEffortToWireValue,
  type ResolvedSwarmMemberRoute,
  type SwarmEffortLevel,
  type SwarmMemberRouteOverride,
  type SwarmProviderCandidate,
} from "@omega/core/society-coordination";

/** Parent execution context propagated across nested `delegate_to_society` worker calls (`depth 0 -> 1 -> 2`). */
export interface MemberNestingParentContext {
  readonly parentId: string;
  readonly parentMemberId: string;
  readonly parentNodeId: string;
  readonly depth: number;
}

const memberNestingParentStorage = new AsyncLocalStorage<MemberNestingParentContext>();

/** Active parent worker context when a worker spawns a nested sub-swarm; `undefined` at root. */
export function currentMemberNestingParent(): MemberNestingParentContext | undefined {
  return memberNestingParentStorage.getStore();
}

/** Resolved per-worker model, effort, and nesting metadata emitted when a member starts. */
export interface MemberExecutionRouteInfo {
  readonly memberId: string;
  readonly subtaskId: string;
  readonly role: string;
  readonly model: string;
  readonly effort?: SwarmEffortLevel;
  readonly parentId?: string;
  readonly depth: number;
}

/** Input passed to `resolveMemberRoute` per worker invocation. */
export interface MemberRouteResolutionInput {
  readonly memberId: string;
  readonly subtaskId: string;
  readonly role: string;
  readonly objective: string;
  readonly baseModel: string;
}

/** Provider-check & per-call modelSettings extension merged into `ToolCapableMemberRuntime`. */
export interface ToolCapableMemberRuntime {
  readonly providers?: {
    readonly has?: (id: string) => boolean;
    readonly list?: () => readonly string[];
  };
  run(
    agent: AgentSpec,
    input: RunInput,
    options?: {
      readonly signal?: AbortSignal;
      readonly modelSettings?: { readonly reasoningEffort?: string };
      readonly initialReasoningEffort?: string;
      readonly onToolPlan?: (
        calls: readonly ToolCall[],
        context: MemberToolPlanContext,
      ) => Promise<void> | void;
      readonly onToolResult?: (result: ToolResult, context?: MemberToolResultContext) => Promise<RuntimeToolResultHandlerOutput> | RuntimeToolResultHandlerOutput;
      readonly onTurnCommitted?: (turn: { readonly index: number; readonly messages: readonly Message[] }) => Promise<void> | void;
      readonly toolCallBudget?: RuntimeToolCallBudget;
      readonly strictToolAllowlist?: boolean;
      readonly suppressEmbodimentEpisodeWrites?: boolean;
      readonly suppressAdaptiveToolObservations?: boolean;
      readonly onModelResponse?: (
        response: { readonly usage?: RunOutput["usage"] },
        context: { readonly providerId: string; readonly model: string; readonly route?: ModelProvider["route"] }
      ) => Promise<void> | void;
    } & MemberStepHooks
  ): Promise<RunOutput>;
}

/** Per-worker model & effort routing options merged into `CreateToolCapableSocietyMemberRunnerOptions`. */
export interface CreateToolCapableSocietyMemberRunnerOptions {
  /** Custom per-worker route resolver (returns resolved model and/or effort). */
  readonly resolveMemberRoute?: (
    input: MemberRouteResolutionInput,
  ) =>
    | ResolvedSwarmMemberRoute
    | { readonly model?: string; readonly effort?: SwarmEffortLevel }
    | undefined;
  /** Operator route overrides keyed by worker id, role, or `"all"`. */
  readonly routeOverrides?: () => Readonly<Record<string, SwarmMemberRouteOverride>> | undefined;
  /** Configured provider pool for fast-tier & cross-family verifier selection. */
  readonly availableProviders?: readonly SwarmProviderCandidate[];
  /** Enable automatic role-aware routing even when no explicit override is set. */
  readonly roleAwareRouting?: boolean;
  /** Optional host hook to lazily register an alternate model provider on `runtime` before dispatch. */
  readonly ensureModelProvider?: (modelId: string) => Promise<boolean> | boolean;
  /** Invoked when a requested worker model cannot be bound and falls back to the base chat model. */
  readonly onModelFallback?: (info: { readonly assignee: string; readonly desiredModel: string; readonly fallbackModel: string }) => void;
  /** Observer invoked right before each worker run with its resolved model, effort, parentId, and depth. */
  readonly onMemberRouteResolved?: (info: MemberExecutionRouteInfo) => void;
  /** Optional parent id & depth for nested sub-agent telemetry (`depth 0 -> 1 -> 2`). */
  readonly parentId?: string;
  readonly depth?: number;
}

/** Per-worker model & effort routing options merged into `CreateToolCapableElasticMemberRunnerOptions`. */
export interface CreateToolCapableElasticMemberRunnerOptions {
  readonly resolveMemberRoute?: (
    input: MemberRouteResolutionInput,
  ) =>
    | ResolvedSwarmMemberRoute
    | { readonly model?: string; readonly effort?: SwarmEffortLevel }
    | undefined;
  readonly routeOverrides?: () => Readonly<Record<string, SwarmMemberRouteOverride>> | undefined;
  readonly availableProviders?: readonly SwarmProviderCandidate[];
  readonly roleAwareRouting?: boolean;
  readonly ensureModelProvider?: (modelId: string) => Promise<boolean> | boolean;
  /** Invoked when a requested worker model cannot be bound and falls back to the base chat model. */
  readonly onModelFallback?: (info: { readonly assignee: string; readonly desiredModel: string; readonly fallbackModel: string }) => void;
  readonly onMemberRouteResolved?: (info: MemberExecutionRouteInfo) => void;
  readonly parentId?: string;
  readonly depth?: number;
}

interface EffectiveMemberRoute {
  readonly model?: string;
  readonly effort?: SwarmEffortLevel;
  readonly role: string;
  readonly parentId?: string;
  readonly depth: number;
}

const SYNTHETIC_PROVIDER_ID_RE = /^(?:echo|mock|stub|fake|fixture)(?:[:/_-]|$)/iu;

function runtimeHasProvider(runtime: ToolCapableMemberRuntime, modelId: string): boolean | undefined {
  const providers = ownField(runtime, "providers");
  if (providers === undefined || providers === null || typeof providers !== "object") return undefined;
  return typeof providers.has === "function" ? Boolean(providers.has(modelId)) : undefined;
}

function runtimeProviderCandidates(
  runtime: ToolCapableMemberRuntime,
  explicit: readonly SwarmProviderCandidate[] | undefined,
): readonly SwarmProviderCandidate[] | undefined {
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const providers = ownField(runtime, "providers");
  if (providers === undefined || providers === null || typeof providers !== "object") return undefined;
  if (typeof providers.list !== "function") return undefined;
  const ids = providers.list();
  if (!Array.isArray(ids) || ids.length === 0) return undefined;
  const filtered = ids
    .filter(
      (id): id is string =>
        typeof id === "string" && id.trim().length > 0 && !regExpTest(SYNTHETIC_PROVIDER_ID_RE, id.trim()),
    )
    .map((id) => ({ id }));
  return filtered.length > 0 ? filtered : undefined;
}

async function resolveExecutableModel(
  options: Pick<CreateToolCapableSocietyMemberRunnerOptions, "runtime" | "baseAgent" | "ensureModelProvider" | "onModelFallback">,
  desiredModel: string | undefined,
  assignee?: string,
): Promise<string | undefined> {
  if (desiredModel === undefined || desiredModel === options.baseAgent.model) {
    return desiredModel;
  }
  const registered = runtimeHasProvider(options.runtime, desiredModel);
  if (registered === true) {
    return desiredModel;
  }
  if (options.ensureModelProvider !== undefined) {
    const ready = await options.ensureModelProvider(desiredModel);
    if (ready) return desiredModel;
    options.onModelFallback?.({ assignee: assignee ?? "worker", desiredModel, fallbackModel: options.baseAgent.model });
    return options.baseAgent.model;
  }
  if (registered === undefined) {
    return desiredModel;
  }
  options.onModelFallback?.({ assignee: assignee ?? "worker", desiredModel, fallbackModel: options.baseAgent.model });
  return options.baseAgent.model;
}

async function resolveFixedMemberExecutionRoute(
  options: CreateToolCapableSocietyMemberRunnerOptions,
  input: FixedSocietyMemberRunnerInput,
): Promise<EffectiveMemberRoute | undefined> {
  const inheritedParent = currentMemberNestingParent();
  const parentId = options.parentId ?? inheritedParent?.parentId;
  const depth = options.depth ?? (inheritedParent !== undefined ? inheritedParent.depth + 1 : 0);
  const role = input.context.subtask.role || roleOfMemberLabel(input.assignee) || "general";
  const overrides = options.routeOverrides?.();
  const hasRoutingConfig =
    options.resolveMemberRoute !== undefined ||
    options.roleAwareRouting === true ||
    (overrides !== undefined && Object.keys(overrides).length > 0) ||
    (options.availableProviders !== undefined && options.availableProviders.length > 0);
  if (!hasRoutingConfig) {
    if (options.onMemberRouteResolved !== undefined) {
      options.onMemberRouteResolved({
        memberId: input.assignee,
        subtaskId: input.subtaskId,
        role,
        model: options.baseAgent.model,
        ...(parentId !== undefined ? { parentId } : {}),
        depth,
      });
    }
    return parentId !== undefined || depth > 0 ? { role, ...(parentId !== undefined ? { parentId } : {}), depth } : undefined;
  }
  const custom = options.resolveMemberRoute?.({
    memberId: input.assignee,
    subtaskId: input.subtaskId,
    role,
    objective: input.objective,
    baseModel: options.baseAgent.model,
  });
  const pool = runtimeProviderCandidates(options.runtime, options.availableProviders);
  const fallbackRoute = resolveSwarmMemberRoute({
    memberId: input.assignee,
    role,
    baseModel: options.baseAgent.model,
    ...(custom?.model !== undefined ? { model: custom.model } : {}),
    ...(custom?.effort !== undefined ? { effort: custom.effort } : {}),
    ...(overrides !== undefined ? { overrides } : {}),
    ...(pool !== undefined ? { availableProviders: pool } : {}),
  });
  const effectiveModel = (await resolveExecutableModel(options, fallbackRoute.model, input.assignee)) ?? options.baseAgent.model;
  options.onMemberRouteResolved?.({
    memberId: input.assignee,
    subtaskId: input.subtaskId,
    role: fallbackRoute.role,
    model: effectiveModel,
    effort: fallbackRoute.effort,
    ...(parentId !== undefined ? { parentId } : {}),
    depth,
  });
  return {
    model: effectiveModel,
    effort: fallbackRoute.effort,
    role: fallbackRoute.role,
    ...(parentId !== undefined ? { parentId } : {}),
    depth,
  };
}

async function resolveElasticMemberExecutionRoute(
  options: CreateToolCapableElasticMemberRunnerOptions,
  input: ElasticMemberRunnerInput,
): Promise<EffectiveMemberRoute | undefined> {
  const inheritedParent = currentMemberNestingParent();
  const parentId = options.parentId ?? inheritedParent?.parentId;
  const depth = options.depth ?? (inheritedParent !== undefined ? inheritedParent.depth + 1 : 0);
  const memberId = input.memberId ?? input.unit.id;
  const role = input.laneRole === "corroborator" ? "verifier" : "researcher";
  const overrides = options.routeOverrides?.();
  const hasRoutingConfig =
    options.resolveMemberRoute !== undefined ||
    options.roleAwareRouting === true ||
    (overrides !== undefined && Object.keys(overrides).length > 0) ||
    (options.availableProviders !== undefined && options.availableProviders.length > 0);
  if (!hasRoutingConfig) return undefined;
  const custom = options.resolveMemberRoute?.({
    memberId,
    subtaskId: input.unit.id,
    role,
    objective: input.unit.subtask,
    baseModel: options.baseAgent.model,
  });
  const pool = runtimeProviderCandidates(options.runtime, options.availableProviders);
  const resolved = resolveSwarmMemberRoute({
    memberId,
    role,
    baseModel: options.baseAgent.model,
    ...(custom?.model !== undefined ? { model: custom.model } : {}),
    ...(custom?.effort !== undefined ? { effort: custom.effort } : {}),
    ...(overrides !== undefined ? { overrides } : {}),
    ...(pool !== undefined ? { availableProviders: pool } : {}),
  });
  const effectiveModel = (await resolveExecutableModel(options, resolved.model)) ?? options.baseAgent.model;
  options.onMemberRouteResolved?.({
    memberId,
    subtaskId: input.unit.id,
    role: resolved.role,
    model: effectiveModel,
    effort: resolved.effort,
    ...(parentId !== undefined ? { parentId } : {}),
    depth,
  });
  return {
    model: effectiveModel,
    effort: resolved.effort,
    role: resolved.role,
    ...(parentId !== undefined ? { parentId } : {}),
    depth,
  };
}

function applyRouteToMemberAgent(
  agent: AgentSpec,
  route: EffectiveMemberRoute | undefined,
): AgentSpec {
  if (route === undefined) return agent;
  const wireEffort = route.effort !== undefined ? swarmEffortToWireValue(route.effort) : undefined;
  return {
    ...agent,
    ...(route.model !== undefined ? { model: route.model } : {}),
    ...(wireEffort !== undefined && wireEffort !== "" ? { reasoningEffort: wireEffort } : {}),
  };
}

function memberRouteRunOptions(route: EffectiveMemberRoute | undefined): {
  readonly modelSettings?: { readonly reasoningEffort?: string };
  readonly initialReasoningEffort?: string;
} {
  if (route?.effort === undefined) return {};
  const wire = swarmEffortToWireValue(route.effort);
  return wire === "" ? { initialReasoningEffort: "" } : { modelSettings: { reasoningEffort: wire } };
}

function memberRouteMetadata(route: EffectiveMemberRoute | undefined): JsonObject {
  if (route === undefined) return {};
  return {
    ...(route.model !== undefined ? { model: route.model } : {}),
    ...(route.effort !== undefined ? { effort: route.effort } : {}),
    role: route.role,
    depth: route.depth,
    ...(route.parentId !== undefined ? { parentId: route.parentId } : {}),
  };
}

function withMemberNestingScope<T>(
  input: FixedSocietyMemberRunnerInput,
  route: EffectiveMemberRoute | undefined,
  work: () => T,
): T {
  const depth = route?.depth ?? (currentMemberNestingParent()?.depth ?? -1) + 1;
  return memberNestingParentStorage.run(
    {
      parentId: input.subtaskId || input.assignee,
      parentMemberId: input.assignee,
      parentNodeId: input.societyId,
      depth,
    },
    work,
  );
}
