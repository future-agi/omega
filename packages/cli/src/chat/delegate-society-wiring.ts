/**
 * delegate-society-wiring — makes chat's DIRECT `delegate_to_society` tool COOPERATIVE.
 *
 * The bare core tool runs members text-only, with no mesh, sequential waves, and no live UI feed.
 * This module wires the same three seams the task-tree society lane already proved out:
 *   1. MEMBERS ACT — each subtask runs through the READ-ONLY tool-capable member runner
 *      (`createToolCapableSocietyMemberRunner`, the exact runner the task-tree lane uses) instead of
 *      the engine's text-only worker;
 *   2. MESH ON + BOUNDED PARALLEL WAVES — any→any member messaging plus `maxConcurrentSubtasks`
 *      resolved from the shared core fan-out contract (default 4, ceiling 32, env-overridable):
 *      parallelism multiplies the per-member call rate, so the bound limits amplification of any
 *      rate-limit failure while letting genuinely independent subtasks overlap;
 *   3. LIVE TREE — the engine's `SocietyTreeStreamEvent` feed is translated into the chat
 *      `SocietyEvent` contract and folded through `foldSocietyEvent`, so a direct delegate call
 *      renders the SAME live crew/tree the task-tree society lane renders.
 *
 * CONSTRUCTION ORDER: `chatTools()` builds the tool list BEFORE the omega runtime exists, but the
 * member runner needs the live runtime + agent + tool list. The wiring handle is therefore
 * attach-later (the `attachBackgroundRuntime` pattern): the tool captures the handle at
 * construction and resolves bindings PER EXECUTION, so a call before attachment degrades to the
 * previous text-only behavior and a call after attachment is fully cooperative. Headless callers
 * that never attach sinks pay nothing — no fold state is built without a tree sink.
 *
 * @module delegate-society-wiring
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  COMMAND_OUTPUT_SAVE_MAX_BYTES,
  createDelegateSocietyTool,
  modelContextWindow,
  OMEGA_FAN_OUT_MAX_CONCURRENCY,
  OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV,
  resolveSocietyFanOutConcurrency,
  spendBudgetLedgerForProvider, spillCommandOutput, withBuiltInToolIdentity,
  type AgentSpec,
  type DelegateSocietyOptions,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type Sandbox,
  type SocietyTreeStreamEvent,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@omega/core";
import { EMPTY_SOCIETY_TREE, type SocietyEvent, type SocietyTree } from "../society/contract.js";
import { isConversationalTurn } from "../society/engagement-gate.js";
import { foldSocietyEvent } from "../society/fold-tree.js";
import {
  createToolCapableSocietyMemberRunner,
  helpersOnlyRead,
  type CreateToolCapableSocietyMemberRunnerOptions,
  type SocietyMemberToolEvent,
  type ToolCapableMemberRuntime,
} from "../society/tool-member-runner.js";
import type { SocietyLaneTreeHooks } from "./society-lane-tree.js";
import type { TurnToolCallBudget } from "./turn-tool-call-budget.js";
import { delegatedToolCallBudget } from "./delegated-tool-call-budget.js";
import { DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE } from "./approval-orchestration.js";
import { insideBackgroundLane } from "./reduced-run-stop.js";
import { longestWait, partGoals } from "./delegate-parts.js";
import { fitTeamResult, type SavedAnswer } from "./team-answer-room.js";
import { ownField } from "../own-fields.js";

/**
 * Bounded parallel wave execution for the direct delegate tool. The default and the ceiling are
 * single-sourced from core `fan-out-limits.ts` (default 4, ceiling 32) — the SAME contract the
 * managed agent loop and the os-daemon derive from, so the TUI can never promise a width its own
 * scheduler or the product's cannot run. `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` overrides the default
 * for this process; an invalid value fails closed with the knob named, never a silent clamp. The
 * default stays low enough that a rate-limited member path is not amplified into a stampede, high
 * enough that independent subtasks genuinely overlap.
 */
export function resolveDelegateSocietyMaxConcurrentSubtasks(
  env: Readonly<Record<string, string | undefined>> = process.env
): number {
  return resolveSocietyFanOutConcurrency(env);
}

/**
 * How many of `parts` parts or roles that the model named work at the same time: all of them, up to the ceiling every fan-out has.
 * "Use five agents" is five at once, not four and then one. A width set in the environment holds. So does the usual one
 * under a limit of money: what the calls under way will cost is not counted before the next one goes out.
 */
export function widthForParts(
  parts: number,
  hasMoneyLimit = false,
  env: Readonly<Record<string, string | undefined>> = process.env
): number {
  const width = resolveDelegateSocietyMaxConcurrentSubtasks(env);
  return !hasMoneyLimit && env[OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV] === undefined
    ? Math.max(width, Math.min(parts, OMEGA_FAN_OUT_MAX_CONCURRENCY))
    : width;
}
/** The team's time is meant for a team whose parts all work at once. When they work in rounds, every round has a helper's time. */
export function timeForParts(
  limits: DelegateSocietyOptions["termination"],
  rounds: number,
): DelegateSocietyOptions["termination"] {
  const { maxWallClockMs, perSubtaskMs } = limits ?? {};
  if (maxWallClockMs === undefined || perSubtaskMs === undefined) return limits;
  return { ...limits, maxWallClockMs: Math.max(maxWallClockMs, rounds * perSubtaskMs) };
}

/** A page for each of forty helpers. More is paid again with every step the chat takes after it, also where the window is large. */
const TEAM_ANSWER_BYTES = 200_000;
/** At most a quarter of the model's window, in bytes: a token is about four of them. */
const roomForTeamAnswer = (provider: ModelProvider): number =>
  Math.min(TEAM_ANSWER_BYTES, modelContextWindow(provider).tokens);

/** Keeps a team's answer in the workspace, beside the long outputs of commands, where the model can read it. */
async function savedAnswer(context: ToolExecutionContext, whole: string): Promise<SavedAnswer | undefined> {
  const { sandbox } = context as { readonly sandbox?: Sandbox };
  if (sandbox === undefined) return undefined;
  const { savedTo } = await spillCommandOutput(sandbox, whole, {
    tool: "delegate_to_society",
    stream: "stdout",
    budget: 1,
    readToolName: "file_read",
    readLimitBytes: COMMAND_OUTPUT_SAVE_MAX_BYTES,
    redactSecrets: true,
  });
  return savedTo === undefined
    ? undefined
    : { path: savedTo, isWhole: Buffer.byteLength(whole, "utf8") <= COMMAND_OUTPUT_SAVE_MAX_BYTES };
}

/** Core reads it under this symbol: no name of its public API (delegate-society-tool.ts). */
const MEMBERS_ONLY_READ = Symbol.for("omega.delegate-society.members-only-read");
/**
 * A model that names the parts often leaves the task out, for the parts say it all. The call was refused for that each time,
 * and the model wrote the whole of it once more: half a minute and longer. Core still refuses a call that has neither.
 */
const withoutTask = (schema: ToolDefinition["inputSchema"]): ToolDefinition["inputSchema"] => {
  const required = schema["required"];
  return Array.isArray(required) ? { ...schema, required: required.filter((name) => name !== "task") } : schema;
};

const TASK_FROM_PARTS_CHARS = 4_000;
function withTask(input: JsonObject): JsonObject {
  const task = ownField(input, "task");
  const goals = typeof task === "string" && task.trim() !== "" ? [] : partGoals(input);
  return goals.length === 0 ? input : { ...input, task: goals.join("; ").slice(0, TASK_FROM_PARTS_CHARS) };
}

/** With a task alone the team is thought up by the model first: its roles, then a plan. That takes a minute. */
const NAME_THE_PARTS =
  "When the person asks for a number of agents, or names the things to look at, name one part for each in `children`: " +
  "each gets a helper of its own, and they work at the same time. ";
/** No limit a person meets: a call with more parts than this is a mistake. Those beyond the width wait for a free place. */
const PARTS_AT_MOST = 10_000;

/** Everything the member runner needs; available only once the omega runtime exists. */
export interface DelegateSocietyMemberBinding {
  readonly runtime: ToolCapableMemberRuntime;
  readonly baseAgent: AgentSpec;
  /** The live chat tool list — the runner scopes it to read-only tools itself. */
  readonly tools: readonly ToolDefinition[];
  readonly sessionId: string;
  readonly workspaceId: string;
  /** The chat user (`--user`); absent names no user. */
  readonly userId?: string;
  /** The captured outer TUI turn ledger shared by root and member plans. */
  readonly toolCallBudget?: TurnToolCallBudget;
}

/**
 * Attach-later wiring handle. Constructed with the tool (before the runtime exists); the chat
 * surface attaches the live pieces once it has them. Every getter is read fresh per tool execution.
 * The member binding may be attached as a LAZY GETTER: the live controller's agent/session/tool
 * references are mutable (`/mcp reconnect` re-registers the agent; sessions switch), so a static
 * snapshot would silently pin the runner to a stale agent — the getter form reads the live values
 * per execution, exactly like the sibling elastic/society runner factories.
 */
export interface ChatDelegateSocietyWiring {
  attachMemberBinding(binding: DelegateSocietyMemberBinding | (() => DelegateSocietyMemberBinding | undefined)): void;
  attachSocietyTreeSink(sink: (tree: SocietyTree) => void): void;
  /** Receives the society's canonical events as they happen (Society Watch's board). */
  attachSocietyStreamSink(sink: (event: SocietyTreeStreamEvent) => void): void;
  attachMemberToolResultSink(sink: (event: SocietyMemberToolEvent) => void): void;
  /** Hears that a team is being put together, and of each step its helpers really take. */
  attachTeamWatchSink(sink: TeamWatch): void;
  /**
   * Attach the live turn's interrupt signal as a LAZY GETTER (the turn's AbortController is recreated
   * per submission, so a static snapshot would pin the society to a stale/dead signal). Read fresh per
   * execution; Esc/Ctrl-C then aborts the whole delegated society run, not just the outer model turn.
   */
  attachSignal(signal: () => AbortSignal | undefined): void;
  /**
   * Attach the LOCAL lane-tree lifecycle hooks as a LAZY GETTER (same reason as `attachSignal`: the
   * controller's session/run identity is mutable, so the hooks must be resolved per execution). Unlike
   * the managed adapter these hooks FAIL OPEN — see `society-lane-tree`. Unattached ⇒ no lane recording
   * and byte-identical engine behavior.
   */
  attachTaskTreeHooks(hooks: () => SocietyLaneTreeHooks | undefined): void;
  /** Whether this chat has a limit of money (`--max-budget-usd`), read for each call: `/cd` can bring one along. */
  attachMoneyLimit(hasOne: () => boolean): void;
  hasMoneyLimit(): boolean;
  memberBinding(): DelegateSocietyMemberBinding | undefined;
  societyTreeSink(): ((tree: SocietyTree) => void) | undefined;
  societyStreamSink(): ((event: SocietyTreeStreamEvent) => void) | undefined;
  memberToolResultSink(): ((event: SocietyMemberToolEvent) => void) | undefined;
  teamWatchSink(): TeamWatch | undefined;
  signal(): AbortSignal | undefined;
  taskTreeHooks(): SocietyLaneTreeHooks | undefined;
}

export function createDelegateSocietyWiring(): ChatDelegateSocietyWiring {
  let binding: DelegateSocietyMemberBinding | (() => DelegateSocietyMemberBinding | undefined) | undefined;
  let treeSink: ((tree: SocietyTree) => void) | undefined;
  let streamSink: ((event: SocietyTreeStreamEvent) => void) | undefined;
  let toolResultSink: ((event: SocietyMemberToolEvent) => void) | undefined;
  let teamWatchSink: TeamWatch | undefined;
  let signal: (() => AbortSignal | undefined) | undefined;
  let taskTreeHooks: (() => SocietyLaneTreeHooks | undefined) | undefined;
  let moneyLimit: (() => boolean) | undefined;
  return {
    attachMemberBinding(next) { binding = next; },
    attachSocietyTreeSink(next) { treeSink = next; },
    attachSocietyStreamSink(next) { streamSink = next; },
    attachMemberToolResultSink(next) { toolResultSink = next; },
    attachTeamWatchSink(next) { teamWatchSink = next; },
    attachSignal(next) { signal = next; },
    attachTaskTreeHooks(next) { taskTreeHooks = next; },
    attachMoneyLimit(next) { moneyLimit = next; },
    hasMoneyLimit: () => moneyLimit?.() === true,
    memberBinding: () => (typeof binding === "function" ? binding() : binding),
    societyTreeSink: () => treeSink,
    societyStreamSink: () => streamSink,
    memberToolResultSink: () => toolResultSink,
    teamWatchSink: () => teamWatchSink,
    signal: () => signal?.(),
    taskTreeHooks: () => taskTreeHooks?.(),
  };
}

export interface CooperativeDelegateSocietyToolOptions {
  /** Worker/emergence/decomposition provider (same triple wiring the bare chat tool used). */
  readonly provider: ModelProvider;
  readonly wiring?: ChatDelegateSocietyWiring;
  readonly termination?: DelegateSocietyOptions["termination"];
  /** Test injection: deterministic decomposition/emergence + clock/idGen. Default: `provider`. */
  readonly emergenceProvider?: ModelProvider;
  readonly decompositionProvider?: ModelProvider;
  readonly clock?: () => number;
  readonly idGen?: () => string;
}

/**
 * Per-execution bridge: engine `SocietyTreeStreamEvent`s (and member tool results) → chat
 * `SocietyEvent`s → incremental `foldSocietyEvent` → tree sink. Per-execution because concurrent
 * delegate calls must not interleave their folds into one shared tree.
 */
interface SocietyEventBridge {
  readonly onTreeStreamEvent: (event: SocietyTreeStreamEvent) => void;
  readonly onMemberToolResult: (event: SocietyMemberToolEvent) => void;
  readonly finish: (result: JsonValue) => void;
}

function metaString(metadata: Record<string, JsonValue> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function createSocietyEventBridge(rootTitle: string, sink: (tree: SocietyTree) => void): SocietyEventBridge {
  let tree = EMPTY_SOCIETY_TREE;
  let rootId: string | undefined;
  const seen = new Set<string>();
  // memberId:subtaskId → nodeId, so a member tool result (which carries no nodeId) lands on the row
  // the `agent.task.delegated` event created.
  const nodeBySubtask = new Map<string, string>();

  const emit = (event: SocietyEvent): void => {
    tree = foldSocietyEvent(tree, event);
    sink(tree);
  };

  const ensureNode = (nodeId: string, opts: { parentId?: string; title?: string; at?: number } = {}): void => {
    if (seen.has(nodeId)) return;
    seen.add(nodeId);
    if (rootId === undefined) {
      rootId = nodeId;
      emit({ kind: "plan", nodeId, title: opts.title ?? rootTitle, ...(opts.at !== undefined ? { at: opts.at } : {}) });
      return;
    }
    const parentId = opts.parentId !== undefined && seen.has(opts.parentId) ? opts.parentId : rootId;
    emit({ kind: "plan", nodeId, parentId, title: opts.title ?? nodeId, ...(opts.at !== undefined ? { at: opts.at } : {}) });
  };

  return {
    onTreeStreamEvent(event) {
      const md = event.metadata;
      const parsed = Date.parse(event.timestamp);
      const at = Number.isFinite(parsed) ? parsed : undefined;
      switch (event.kind) {
        case "agent.society.expanded": {
          // A sub-society can expand before its parent emitted any member event — seat the parent
          // first so the child hangs off the real node instead of a synthesized root.
          const parentId = metaString(md, "parentId");
          if (parentId !== undefined) ensureNode(parentId, { ...(at !== undefined ? { at } : {}) });
          ensureNode(event.nodeId, {
            ...(parentId !== undefined ? { parentId } : {}),
            ...(metaString(md, "goal") !== undefined ? { title: metaString(md, "goal")! } : {}),
            ...(at !== undefined ? { at } : {}),
          });
          break;
        }
        case "agent.task.delegated": {
          ensureNode(event.nodeId, { ...(at !== undefined ? { at } : {}) });
          const memberId = metaString(md, "memberId");
          const subtaskId = metaString(md, "subtaskId");
          if (memberId === undefined) break;
          if (subtaskId !== undefined) nodeBySubtask.set(`${memberId}:${subtaskId}`, event.nodeId);
          emit({
            kind: "agent.start",
            nodeId: event.nodeId,
            agentId: memberId,
            label: memberId,
            ...(metaString(md, "objective") !== undefined ? { task: metaString(md, "objective")! } : {}),
            ...(at !== undefined ? { at } : {}),
          });
          break;
        }
        case "agent.task.progress": {
          const memberId = metaString(md, "memberId");
          const text = metaString(md, "text");
          if (memberId === undefined || text === undefined) break;
          emit({ kind: "agent.delta", nodeId: event.nodeId, agentId: memberId, text });
          break;
        }
        case "agent.task.completed": {
          const memberId = metaString(md, "memberId");
          if (memberId === undefined) break;
          emit({
            kind: "agent.end",
            nodeId: event.nodeId,
            agentId: memberId,
            ok: md?.["ok"] === true,
            ...(metaString(md, "summary") !== undefined ? { summary: metaString(md, "summary")! } : {}),
            ...(at !== undefined ? { at } : {}),
          });
          break;
        }
        default:
          // Negotiation/contraction traffic has no crew-tree shape — the receipts carry it.
          break;
      }
    },
    onMemberToolResult(event) {
      const nodeId = nodeBySubtask.get(`${event.memberId}:${event.subtaskId}`) ?? rootId;
      if (nodeId === undefined) return;
      emit({ kind: "agent.tool", nodeId, agentId: event.memberId, toolName: event.result.name, ok: event.result.ok });
    },
    finish(result) {
      if (typeof result !== "object" || result === null || Array.isArray(result)) return;
      const artifact = (result as Record<string, JsonValue>)["mergedArtifact"];
      if (typeof artifact === "string" && artifact.trim().length > 0) {
        emit({ kind: "final", text: artifact });
      }
    },
  };
}

function buildEngineTool(
  options: CooperativeDelegateSocietyToolOptions,
  extra: Partial<DelegateSocietyOptions>
): ToolDefinition {
  return createDelegateSocietyTool({
    workerProvider: options.provider,
    // Without one core seats each role by the words it shares with a member, and asks the model only where that says
    // nothing. The model was asked for every member and role before: 25 calls and 45 seconds for a team of five.
    ...(options.emergenceProvider !== undefined ? { emergenceProvider: options.emergenceProvider } : {}),
    decompositionProvider: options.decompositionProvider ?? options.provider,
    defaultDepth: 2,
    assignmentPolicy: "contract-net",
    // Members talk by asking each other (askMember: true = up to 2 asks per member per subtask, each reply waited
    // for up to 60 s and no longer than the subtask has left); the tool-capable member runner offers the ask as
    // the ask_member tool. A peer review round would only be recorded here, since an executor owner keeps its
    // draft, so chat runs none (maxPeerRounds: 0).
    askMember: true,
    maxPeerRounds: 0,
    mesh: { enabled: true },
    maxConcurrentSubtasks: resolveDelegateSocietyMaxConcurrentSubtasks(),
    admissionMaxChildren: PARTS_AT_MOST,
    maxRoles: PARTS_AT_MOST,
    // Core's default: above width 1 a planner's chain needs its reason, or the fallback lanes run (the answer's diagnostics say why).
    ...(options.requireChainReason !== undefined ? { requireChainReason: options.requireChainReason } : {}),
    ...(options.termination !== undefined ? { termination: options.termination } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.idGen !== undefined ? { idGen: options.idGen } : {}),
    ...extra,
  });
}

/**
 * Build the cooperative `delegate_to_society` tool. Identity (name/schema/annotations) is fixed at
 * construction; the runner, event bridge, and sinks are resolved fresh on EVERY execution so the
 * attach-later wiring binds without rebuilding the tool list. Unwired ⇒ the engine still runs with
 * mesh + parallel waves, members fall back to the text-only worker (the previous behavior), and
 * events go nowhere.
 */
export function createCooperativeDelegateSocietyTool(
  options: CooperativeDelegateSocietyToolOptions
): ToolDefinition {
  const engineIdentity = buildEngineTool(options, {});
  // The local provenance lets chat's approval gate show its orchestration card (one plain sentence, skipped
  // when the operator asked for a team) instead of the generic tool card: the tool asks at the default
  // threshold (risk "high"), and its members' own tool calls still reach the same gate.
  const identity: ToolDefinition = {
    ...engineIdentity, description: STARTS_AGENTS + NAME_THE_PARTS + engineIdentity.description, inputSchema: withoutTask(engineIdentity.inputSchema),
    annotations: withBuiltInToolIdentity("delegate_to_society", {
      ...engineIdentity.annotations,
      provenance: { kind: "local", source: DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE },
    }),
  };
  const tool: ToolDefinition = {
    ...identity,
    async execute(given, context) {
      const input = withTask(given);
      if (insideBackgroundLane()) {
        return {
          ok: false,
          reason: "inside_background_lane",
          error: "delegate_to_society is refused inside a background lane: it uses foreground chat bindings.",
        };
      }
      const wiring = options.wiring;
      const sink = wiring?.societyTreeSink();
      const rawTask = (input as Record<string, JsonValue> | null | undefined)?.["task"];
      // DEFECT A, model-invoked leak. The tool stays MOUNTED (every surface-parity/composition
      // attestation keys on its presence); only its EXECUTION is gated, by the SAME conversational
      // floor the routed fan-out uses — one rule, not a second heuristic.
      // Who names two parts or more does not chat, however short the task beside them is.
      if (partGoals(input).length < 2 && typeof rawTask === "string" && isConversationalTurn(rawTask)) {
        return {
          ok: false,
          error: "This is a conversational turn — answer it directly. delegate_to_society is for decomposable multi-lane work.",
        };
      }
      const rootTitle = typeof rawTask === "string" && rawTask.trim().length > 0
        ? rawTask.trim().slice(0, 80)
        : "delegated task";
      const bridge = sink !== undefined ? createSocietyEventBridge(rootTitle, sink) : undefined;
      const streamSink = wiring?.societyStreamSink();
      const toolResultSink = wiring?.memberToolResultSink();
      const watch = wiring?.teamWatchSink();
      const listOf = (name: string): readonly unknown[] => {
        const list = (input as Record<string, JsonValue> | null | undefined)?.[name];
        return Array.isArray(list) ? list : [];
      };
      const parts = Math.max(listOf("children").length, listOf("roles").length);
      if (parts > PARTS_AT_MOST) {
        return {
          ok: false,
          error: `One team takes up to ${PARTS_AT_MOST.toLocaleString("en-US")} parts, and this call names ${parts.toLocaleString("en-US")}. Give each team a share of them, one team after the other.`,
        };
      }
      const width = widthForParts(
        parts,
        wiring?.hasMoneyLimit() === true || spendBudgetLedgerForProvider(options.provider) !== undefined,
      );
      const termination = timeForParts(options.termination, Math.max(Math.ceil(parts / width), longestWait(input)));
      const helperLimitMs = termination?.perSubtaskMs, teamLimitMs = termination?.maxWallClockMs;
      const tellParts = partsTeller(watch, input); const teamOver = announceTeam(watch, { kind: "forming", at: Date.now(), talk: true, ...(helperLimitMs !== undefined ? { helperLimitMs } : {}), ...(teamLimitMs !== undefined ? { teamLimitMs } : {}) });
      const binding = wiring?.memberBinding(); const level = delegationLevel.getStore() ?? 0;
      const helpers: CreateToolCapableSocietyMemberRunnerOptions | undefined = binding === undefined
        ? undefined
        : {
            runtime: binding.runtime,
            baseAgent: binding.baseAgent,
            tools: binding.tools, ...(binding.nestingDepth !== undefined ? { nesting: { tools: [tool], depth: binding.nestingDepth - level } } : {}),
            sessionId: binding.sessionId,
            workspaceId: binding.workspaceId,
            ...(binding.userId !== undefined ? { userId: binding.userId } : {}),
            ...(binding.toolCallBudget !== undefined
              ? { toolCallBudget: delegatedToolCallBudget(binding.toolCallBudget)! }
              : {}),
            ...(watch !== undefined ? { watch } : {}),
            onToolResult: (event) => {
              bridge?.onMemberToolResult(event);
              toolResultSink?.(event);
            },
          };
      const runner = helpers === undefined ? undefined : createToolCapableSocietyMemberRunner(helpers);
      // The runner routes member model calls through the SAME provider the chat runtime uses, so
      // when that provider is bound to a hard spend ledger the executor provably participates in it.
      const ledgerId = runner !== undefined ? spendBudgetLedgerForProvider(options.provider)?.id : undefined;
      // The turn's interrupt signal, resolved fresh per execution: a delegated society aborts WITH the
      // turn (the engine propagates it into every node + member execution). Unattached ⇒ unchanged.
      const turnSignal = wiring?.signal();
      // LOCAL lane recording, resolved fresh per execution. These are the same four load-bearing core
      // boundaries the managed adapter uses, but the local implementation fails open, so attaching them
      // cannot change whether a delegation succeeds — only whether the TUI can describe its lanes.
      const laneHooks = wiring?.taskTreeHooks();
      const engineTool = buildEngineTool(options, {
        maxConcurrentSubtasks: width, ...(termination !== undefined ? { termination } : {}),
        // Parts take turns where one helper could be in the way of another. Nobody is while every helper only reads.
        ...(helpers === undefined || helpersOnlyRead(helpers) ? { [MEMBERS_ONLY_READ]: true } : {}),
        ...(runner !== undefined ? { workerExecutor: runner } : {}),
        ...(ledgerId !== undefined ? { workerExecutorSpendLedgerId: ledgerId } : {}),
        ...(bridge !== undefined || streamSink !== undefined || watch !== undefined
          ? { onSocietyEvent: (event: SocietyTreeStreamEvent) => { tellParts(event.runId); bridge?.onTreeStreamEvent(event); streamSink?.(event); } }
          : {}),
        ...(turnSignal !== undefined ? { signal: turnSignal } : {}),
        ...(laneHooks !== undefined
          ? {
              beforeNode: laneHooks.beforeNode,
              afterNode: laneHooks.afterNode,
              beforeMemberTask: laneHooks.beforeMemberTask,
              afterMemberTask: laneHooks.afterMemberTask,
            }
          : {}),
      });
      // A member of this society that may nest (the binding's `nestingDepth`) starts its own delegation one level down.
      const result = await delegationLevel.run(level + 1, async () => nestedDelegationRun(binding, level, width, () => withSocietyModelRetry(() => engineTool.execute(input, context)))).finally(teamOver);
      bridge?.finish(result);
      return fitTeamResult(result, roomForTeamAnswer(options.provider), async (whole) => savedAnswer(context, whole));
    },
  };
  return tool;
}

/** `requireChainReason`, merged into the `CooperativeDelegateSocietyToolOptions` declared above (declared here so the cited lines keep their numbers). */
export interface CooperativeDelegateSocietyToolOptions {
  /**
   * As the delegate tool's `requireChainReason`. Default on above chat's width of 1 (core's default): a planner's chain
   * without its reason is not used, the fallback lanes run, and the answer says `planSubstituted: true` with the
   * `chain-without-reason` diagnostic. `false` runs such a chain as planned.
   */
  readonly requireChainReason?: DelegateSocietyOptions["requireChainReason"];
}

/** Nesting, merged into the `DelegateSocietyMemberBinding` declared above (declared here so the cited lines keep their numbers). */
export interface DelegateSocietyMemberBinding {
  /**
   * How deep delegations may nest: a member of a delegated society gets `delegate_to_society` itself while the depth
   * left below it is above 1, and the society it starts runs under the same member limit and budgets (core
   * society-run-limiter.ts). Unset, members never delegate, as before.
   */
  readonly nestingDepth?: number;
}

/** How many delegations deep the code running now is: 0 at the chat's own turn. */
const delegationLevel = new AsyncLocalStorage<number>();

/**
 * A delegation whose members may delegate in turn (`nestingDepth`) runs on one run-wide member limit, the chat's
 * delegate width (`width`): started at the chat's own turn, it takes a turn of a new limiter, which its society inherits (giving
 * the turn back while its members work), so every society nested under it shares that width. A delegation started by a
 * member already runs inside that limit. Without nesting, each society keeps its own width, as before.
 */
function nestedDelegationRun<T>(
  binding: DelegateSocietyMemberBinding | undefined,
  level: number,
  width: number,
  run: () => T | Promise<T>,
): T | Promise<T> {
  if (binding?.nestingDepth === undefined || level > 0) return run();
  return createSocietyRunLimiter(width).run(async () => run());
}

/** Tells the watcher once how many parts the model has cut the task into: a helper may get them one after the other. */
function partsTeller(watch: TeamWatch | undefined, input: unknown): (runId: string) => void {
  const parts = (input as Record<string, JsonValue> | null | undefined)?.["children"];
  let tasks = Array.isArray(parts) ? parts.length : 0;
  return (runId) => {
    if (tasks < 2) return;
    tellTasks(watch, runId, tasks);
    tasks = 0;
  };
}

// Imports for the run-wide member limit, here so the lines above do not move.
import { createSocietyRunLimiter } from "@omega/core";
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { withSocietyModelRetry } from "../society/society-model-retry.js";
import { STARTS_AGENTS } from "./tool-surface.js";
import { announceTeam, tellTasks, type TeamWatch } from "../society/member-watch.js";
