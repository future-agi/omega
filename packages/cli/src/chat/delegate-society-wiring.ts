/**
 * delegate-society-wiring — makes chat's DIRECT `delegate_to_society` tool COOPERATIVE.
 *
 * The bare core tool runs members text-only, with no mesh, sequential waves, and no live UI feed.
 * This module wires the same three seams the task-tree society lane already proved out:
 *   1. MEMBERS ACT — each subtask runs through the READ-ONLY tool-capable member runner
 *      (`createToolCapableSocietyMemberRunner`, the exact runner the task-tree lane uses) instead of
 *      the engine's text-only worker;
 *   2. MESH ON + BOUNDED PARALLEL WAVES — any→any member messaging plus `maxConcurrentSubtasks`
 *      from `how-many-at-once.ts` (the usual number, or the one the person asked for, env-overridable);
 *      `provider-pace.ts` slows all members down together when the provider refuses a call
 *      for its rate, and lets them go faster again;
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
import { manyAgentsInWords, MOST_WHO_ASK_EACH_OTHER } from "./named-parts.js";
import { atOnceSet, atOnceSetOrFew, howManyAtOnce } from "../society/how-many-at-once.js";
import { answersByPart, askedAtOnce, autoDecomposeFanOutCall, isPureChitchatTask, schemaOfParts, whatItIsFor, withoutGoodLists, withWholeParts } from "./named-parts.js";
import type { SocietyEvent, SocietyTree } from "../society/contract.js";
import { createSocietyTreeFold } from "../society/fold-tree.js";
import {
  createToolCapableSocietyMemberRunner,
  helpersOnlyRead,
  memberReadOnlyMcpTools,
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
import { whyNobodyStarts } from "./why-nobody-starts.js";

/**
 * The width a delegation gets when the tool is made, before a call names its parts (4). Each call
 * then gets its own, from the parts it names and from what the person asked for: {@link widthForParts}.
 *
 * `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` overrides both for this process, so that a person or an
 * operator can hold every team of a chat to a number, whatever the model asks for. More than 32 is 32 here;
 * the chat does not start with it, nor with a value that is no width ({@link atOnceSet}). How fast a provider may be asked is not
 * decided here; `provider-pace.ts` slows all helpers down together and lets them go faster again.
 */
export function resolveDelegateSocietyMaxConcurrentSubtasks(
  env: Readonly<Record<string, string | undefined>> = process.env
): number {
  return atOnceSetOrFew(env);
}

/**
 * How many of `parts` parts or roles that the model named work at the same time ({@link howManyAtOnce}): all of them, up to the usual number,
 * or up to the number the person `asked` for. "Use five agents" is five at once, not four and then one. A width set in the
 * environment holds. Under a limit of money few of a team work at once: each call holds the most that it can cost
 * (spend-holds.ts), and with many of them little room is left for each answer.
 */
export function widthForParts(
  parts: number,
  hasMoneyLimit = false,
  env: Readonly<Record<string, string | undefined>> = process.env,
  asked?: number, isOnThisComputer = false,
): number {
  return howManyAtOnce({ parts, hasMoneyLimit, asked, isOnThisComputer }, env).atOnce;
}

/** The team's time is meant for a team whose parts all work at once. When they work in rounds, every round has a helper's time. */
export function timeForParts(
  limits: DelegateSocietyOptions["termination"],
  rounds: number,
): DelegateSocietyOptions["termination"] {
  const { maxWallClockMs, perSubtaskMs } = limits ?? {};
  if (maxWallClockMs === undefined || perSubtaskMs === undefined) return limits;
  return { ...limits, maxWallClockMs: Math.min(2_147_483_647, Math.max(maxWallClockMs, rounds * perSubtaskMs)) };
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
const nameTheParts = (): string =>
  "Many agents side by side: 5, 200 or 2,000. " +
  manyAgentsInWords();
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
  /** `due`: whether the sink would look at a tree now. A tree of every helper is made only then, and for the end. */
  attachSocietyTreeSink(sink: (tree: SocietyTree) => void, due?: () => boolean): void;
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
  societyTreeDue(): (() => boolean) | undefined;
  societyStreamSink(): ((event: SocietyTreeStreamEvent) => void) | undefined;
  memberToolResultSink(): ((event: SocietyMemberToolEvent) => void) | undefined;
  teamWatchSink(): TeamWatch | undefined;
  signal(): AbortSignal | undefined;
  taskTreeHooks(): SocietyLaneTreeHooks | undefined; readonly controls: SwarmControls;
  /** Lets a swarm go on beside the chat; unset, every swarm holds the answer. */
  attachBeside(beside: BesideTheChat): void;
  beside(): BesideTheChat | undefined;
}

export function createDelegateSocietyWiring(controls = new SwarmControls(), live = new SwarmLiveBus()): ChatDelegateSocietyWiring {
  let binding: DelegateSocietyMemberBinding | (() => DelegateSocietyMemberBinding | undefined) | undefined;
  let treeSink: ((tree: SocietyTree) => void) | undefined;
  let treeDue: (() => boolean) | undefined;
  let streamSink: ((event: SocietyTreeStreamEvent) => void) | undefined;
  let toolResultSink: ((event: SocietyMemberToolEvent) => void) | undefined;
  let teamWatchSink: TeamWatch | undefined;
  let signal: (() => AbortSignal | undefined) | undefined;
  let taskTreeHooks: (() => SocietyLaneTreeHooks | undefined) | undefined;
  let moneyLimit: (() => boolean) | undefined, modelPlace: (() => boolean) | undefined; let beside: BesideTheChat | undefined, secretRead: ((source: string) => void) | undefined; let policy: SwarmCoordinatorPolicy = createSwarmCoordinatorPolicy({ enabled: false }); let tracker: SwarmTreeTracker | undefined;
  return {
    attachMemberBinding(next) { binding = next; },
    attachSocietyTreeSink(next, due) { treeSink = next; treeDue = due; },
    attachSocietyStreamSink(next) { streamSink = next; },
    attachMemberToolResultSink(next) { toolResultSink = next; },
    attachTeamWatchSink(next) { teamWatchSink = next; },
    attachSignal(next) { signal = next; },
    attachTaskTreeHooks(next) { taskTreeHooks = next; },
    attachMoneyLimit(next) { moneyLimit = next; },
    hasMoneyLimit: () => moneyLimit?.() === true, attachModelPlace(next) { modelPlace = next; }, isOnThisComputer: () => modelPlace?.() === true,
    memberBinding: () => (typeof binding === "function" ? binding() : binding),
    societyTreeSink: () => treeSink,
    societyTreeDue: () => treeDue,
    societyStreamSink: () => streamSink,
    memberToolResultSink: () => toolResultSink,
    teamWatchSink: () => teamWatchSink,
    signal: () => signal?.(),
    taskTreeHooks: () => taskTreeHooks?.(), controls, attachBeside(next) { beside = next; }, beside: () => beside, live, attachSecretRead(next) { secretRead = next; }, secretRead: (source) => secretRead?.(source), coordinatorPolicy: () => policy, setCoordinatorPolicy(next) { policy = typeof next === "boolean" ? createSwarmCoordinatorPolicy({ enabled: next }) : createSwarmCoordinatorPolicy(next); }, coordinatorDirective: (opts) => buildSwarmCoordinatorDirective({ policy, overrides: controls.getMemberRouteOverrides(), ...opts }), filterMainThreadTools: (tools, opts) => coordinatorAllowedTools(tools, policy, opts), swarmTreeTracker: (runId) => (tracker ??= createSwarmTreeTracker(runId ?? "swarm")), swarmTreeSnapshot: (nowMs) => tracker?.snapshot(nowMs),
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
  readonly onMemberToolResult: (event: SocietyMemberToolEvent) => void; readonly onWorktree: (news: SocietyWorktreeNews) => void; readonly onMessage: (message: SocietyBoardMessage) => void;
  readonly finish: (result: JsonValue) => void;
}

function metaString(metadata: Record<string, JsonValue> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function createSocietyEventBridge(
  rootTitle: string,
  sink: (tree: SocietyTree) => void,
  due: () => boolean = () => true,
): SocietyEventBridge {
  const fold = createSocietyTreeFold();
  let over = false;
  let rootId: string | undefined;
  const seen = new Set<string>();
  // memberId:subtaskId → nodeId, so a member tool result (which carries no nodeId) lands on the row
  // the `agent.task.delegated` event created.
  const nodeBySubtask = new Map<string, string>();

  const emit = (event: SocietyEvent): void => {
    fold.apply(event);
    over ||= event.kind === "final";
    // A copy of all helpers for each step of each of them made a team of a thousand slower the longer it worked.
    if (over || due()) sink(fold.snapshot());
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
    }, onWorktree: ({ memberId, partId, worktree }) => { const nodeId = nodeBySubtask.get(`${memberId}:${partId}`) ?? rootId; if (memberId !== undefined && nodeId !== undefined) emit({ kind: "agent.worktree", nodeId, agentId: memberId, worktree }); }, onMessage: ({ from, to, text, at }) => emit({ kind: "mesh", from, to, content: text, at }),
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
    ...NO_MEMBER_LIMITS,
    // Core's default: above width 1 a planner's chain needs its reason, or the fallback lanes run (the answer's diagnostics say why).
    ...(options.requireChainReason !== undefined ? { requireChainReason: options.requireChainReason } : {}),
    termination: { ...NO_RUN_LIMITS, ...options.termination },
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
  atOnceSet(); const engineIdentity = buildEngineTool(options, {}); // the first refuses a width that is none, so the chat does not start
  // The local provenance lets chat's approval gate show its orchestration card (one plain sentence, skipped
  // when the operator asked for a team) instead of the generic tool card: the tool asks at the default
  // threshold (risk "high"), and its members' own tool calls still reach the same gate.
  const identity: ToolDefinition = {
    ...engineIdentity, description: STARTS_AGENTS + nameTheParts() + PARTS_THAT_WRITE, inputSchema: withMemberRoutingSchema(withKeptFiles(schemaOfParts(withoutTask(engineIdentity.inputSchema)))),
    annotations: withBuiltInToolIdentity("delegate_to_society", {
      ...engineIdentity.annotations,
      provenance: { kind: "local", source: DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE },
    }),
  };
  const tool: ToolDefinition = {
    ...identity,
    async execute(rawGiven, context) {
      const kept = await bringKeptFilesIn(rawGiven, insideBackgroundLane() ? undefined : options.wiring?.memberBinding()?.writing); if (kept !== undefined) return kept;
      if (insideBackgroundLane()) {
        const nobodyEarly = whyNobodyStarts(rawGiven, undefined);
        if (nobodyEarly !== undefined) return { ok: false, error: nobodyEarly };
        return {
          ok: false,
          reason: "inside_background_lane",
          error: "delegate_to_society is refused inside a background lane: it uses foreground chat bindings.",
        };
      }
      const wiring = wiringBeside(options.wiring);
      const initialBinding = wiring?.memberBinding();
      const allowReadOnlyMcp = isTrustedWorkspaceForSwarm(wiring, initialBinding);
      const readOnlyMcp = initialBinding === undefined ? [] : memberReadOnlyMcpTools(initialBinding.tools, allowReadOnlyMcp ? { allowReadOnlyMcp: true } : undefined);
      const prepared = prepareFanOutCall(rawGiven, context, wiring, options.provider, readOnlyMcp);
      const given = prepared.call;
      const nobody = whyNobodyStarts(given, initialBinding?.writing?.places); if (nobody !== undefined) return { ok: false, error: nobody }; const childRoutePlan = extractAndStripChildRoutes(withWholeParts(withTask(withNamedFiles(given)))); let input = childRoutePlan.cleanedInput; const isFor = whatItIsFor(given), answers = new Map<string, string>();
      const sink = wiring?.societyTreeSink();
      const rawTask = (input as Record<string, JsonValue> | null | undefined)?.["task"];
      // DEFECT A, model-invoked leak. The tool stays MOUNTED (every surface-parity/composition
      // attestation keys on its presence); only its EXECUTION is gated, by the SAME conversational
      // floor the routed fan-out uses — one rule, not a second heuristic.
      // It is asked above, in the words of `whyNobodyStarts`, which the gate asks too before it shows a card.
      const rootTitle = typeof rawTask === "string" && rawTask.trim().length > 0
        ? rawTask.trim().slice(0, 80)
        : "delegated task";
      const bridge = sink !== undefined ? createSocietyEventBridge(rootTitle, sink, wiring?.societyTreeDue()) : undefined;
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
      const width = roomOfSwarm(wiring?.live, widthForParts(
        parts,
        wiring?.hasMoneyLimit() === true || spendBudgetLedgerForProvider(options.provider) !== undefined, process.env, askedAtOnce(given), wiring?.isOnThisComputer?.() === true,
      ));
      const onWorktree = (news: SocietyWorktreeNews): void => { bridge?.onWorktree(news); tellWorktree(watch, news); }; const board: SocietyBoard | undefined = (delegationLevel.getStore() ?? 0) > 0 ? undefined : await boardOfSwarm(wiring, input, bridge?.onMessage, (part): boolean => hand?.hasEnded(part) === true); const writing = await startWritingTeam(input, (delegationLevel.getStore() ?? 0) > 0 ? undefined : wiring?.memberBinding()?.writing, given, { atOnce: width, onWorktree, ...(board !== undefined ? { board } : {}), ...(bridge !== undefined ? { onMessage: bridge.onMessage } : {}) }); if (writing !== undefined && "refused" in writing) return writing.refused; if (writing !== undefined) input = writing.input; const termination = timeForParts(options.termination, Math.max(Math.ceil(parts / width), longestWait(input)));
      const helperLimitMs = termination?.perSubtaskMs, teamLimitMs = termination?.maxWallClockMs;
      const tellParts = partsTeller(watch, input); const teamOver = announceTeam(watch, { kind: "forming", at: Date.now(), talk: true, atOnce: width, ...(helperLimitMs !== undefined ? { helperLimitMs } : {}), ...(teamLimitMs !== undefined ? { teamLimitMs } : {}) });
      const starts = createTeamStarts(); const hands = wiring?.controls.begin(); const joins: JoinSwarm | undefined = hands === undefined ? undefined : (children, options) => writing !== undefined ? writing.join(children, hands.control, options) : joinReaders(input, children, hands.control, options); if (joins !== undefined) hands?.opens(joins);
      const binding = wiring?.memberBinding(); const level = delegationLevel.getStore() ?? 0; const nestingMeta = resolveDelegationNesting(level); const routeCtx = createDelegationRouteContext({ wiring, binding, baseModel: binding?.baseAgent.model ?? options.provider.id, childRoutes: childRoutePlan.routes, childRoles: childRoutePlan.roles, nesting: nestingMeta });
      const helpers: CreateToolCapableSocietyMemberRunnerOptions | undefined = binding === undefined
        ? undefined
        : {
            runtime: binding.runtime,
            baseAgent: binding.baseAgent,
            tools: binding.tools, ...(allowReadOnlyMcp ? { allowReadOnlyMcp: true } : {}), ...(binding.nestingDepth !== undefined ? { nesting: { tools: [tool], depth: binding.nestingDepth - level } } : {}),
            sessionId: binding.sessionId,
            workspaceId: binding.workspaceId,
            ...(binding.userId !== undefined ? { userId: binding.userId } : {}),
            ...(binding.toolCallBudget !== undefined
              ? { toolCallBudget: delegatedToolCallBudget(binding.toolCallBudget)! }
              : {}),
            ...(writing !== undefined ? { memberCopies: writing.copyTools } : {}), ...(board !== undefined ? { board } : {}), ...(watch !== undefined ? { watch } : {}), ...(isFor !== undefined ? { isFor } : {}), onAnswer: (part, text) => answers.set(part, text), onAsks: (part) => starts.ready(part), ...routeCtx.runnerOptions((info) => hand?.recordPartRoute(info.subtaskId, info)),
            onToolResult: (event) => {
              bridge?.onMemberToolResult(event);
              if (writing?.tells(event) !== false) toolResultSink?.(event);
            },
          };
      const plainRunner = helpers === undefined ? undefined : createToolCapableSocietyMemberRunner(helpers), ownRunner = plainRunner === undefined || writing === undefined ? plainRunner : writing.inTheCopy(plainRunner), hand = binding === undefined || helpers === undefined || level > 0 ? undefined : await swarmInHand({ wiring, binding, helpers, board, reader: writing === undefined ? plainRunner : readerBeside(helpers), ...(writing === undefined || joins === undefined ? {} : { joins }), screen: { onWorktree, ...(bridge === undefined ? {} : { onMessage: bridge.onMessage }) }, given, input, watch, limitMs: helperLimitMs, ...(nestingMeta.parentId !== undefined ? { parentId: nestingMeta.parentId } : {}), depth: nestingMeta.depth, routeForPart: routeCtx.routeForPart, widthOf: (agents, asked) => widthForParts(agents, wiring?.hasMoneyLimit() === true || spendBudgetLedgerForProvider(options.provider) !== undefined, process.env, asked, wiring?.isOnThisComputer?.() === true), tell: (event) => { bridge?.onTreeStreamEvent(event); streamSink?.(event); } }), runner = ownRunner === undefined || hand === undefined ? ownRunner : hand.hears(ownRunner);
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
        maxConcurrentSubtasks: width, ...(parts > MOST_WHO_ASK_EACH_OTHER ? { askMember: false } : {}), ...(hands !== undefined ? { control: hands.control } : {}), ...(termination !== undefined ? { termination } : {}),
        // Parts take turns where one helper could be in the way of another. Nobody is while every helper only reads, or writes nothing but its own files.
        ...(helpers === undefined || writing !== undefined || helpersOnlyRead(helpers) ? { [MEMBERS_ONLY_READ]: true } : {}), ...(writing !== undefined ? { askMember: false } : {}), ...(writing?.isApart() === true ? { memberWorkspaceIsolation: "own-worktrees" as const } : {}),
        ...(runner !== undefined ? { workerExecutor: runner } : {}),
        ...(ledgerId !== undefined ? { workerExecutorSpendLedgerId: ledgerId } : {}),
        ...(bridge !== undefined || streamSink !== undefined || watch !== undefined || hand !== undefined
          ? { onSocietyEvent: (event: SocietyTreeStreamEvent) => { tellParts(event.runId); const routed = routeCtx.enrichEvent(event); const told = hand?.passes(routed) ?? routed; wiring?.swarmTreeTracker?.(told.runId).applyStreamEvent(told); bridge?.onTreeStreamEvent(told); streamSink?.(told); } }
          : {}),
        ...(turnSignal !== undefined ? { signal: turnSignal } : {}),
        ...(laneHooks !== undefined || hand !== undefined
          ? {
              ...(laneHooks === undefined ? {} : { beforeNode: laneHooks.beforeNode,
              afterNode: laneHooks.afterNode }),
              // Core waits here before a member begins and before its time is counted.
              beforeMemberTask: async (task) => {
                await hand?.begins(task, turnSignal); if (runner !== undefined && laneHooks !== undefined) await starts.begin(task.subtaskId, turnSignal);
                laneHooks?.beforeMemberTask(task);
              },
              afterMemberTask: (task) => {
                starts.ready(task.subtaskId); hand?.leaves(task.subtaskId);
                laneHooks?.afterMemberTask(task);
              },
            }
          : {}),
      });
      // A member of this society that may nest (the binding's `nestingDepth`) starts its own delegation one level down.
      const ran = await delegationLevel.run(level + 1, async () => { withSocietyModelRetry(() => hand?.opens()); return nestedDelegationRun(binding, level, width, () => withSocietyModelRetry(() => (parts > MOST_WHO_ASK_EACH_OTHER ? firstCallGoesAhead(() => engineTool.execute(input, context)) : engineTool.execute(input, context)))); }).then(async (one) => { await hand?.ends(); return one; }).finally(() => { hand?.over(); hands?.over(); teamOver(); });
      const answer = named(ran, input, answers); bridge?.finish(answer); const settled = writing === undefined ? withoutFiles(input, answer) : await writing.settle(answer, turnSignal?.aborted === true || context.signal?.aborted === true, toolResultSink), rawResult = hand?.withJoined(settled) ?? settled;
      const result = withSwarmReceiptFields(rawResult, { parts, width, readOnlyMcpNames: readOnlyMcp.map((t) => t.name), autoDecomposed: prepared.autoDecomposed });
      return fitTeamResult(result, roomForTeamAnswer(options.provider), async (whole) => savedAnswer(context, whole));
    },
  };
  return options.goesBeside === true ? new SwarmsBeside().around(tool, options.wiring) : tool;
}

/** `requireChainReason`, merged into the `CooperativeDelegateSocietyToolOptions` declared above (declared here so the cited lines keep their numbers). */
export interface CooperativeDelegateSocietyToolOptions {
  /**
   * As the delegate tool's `requireChainReason`. Default on above chat's width of 1 (core's default): a planner's chain
   * without its reason is not used, the fallback lanes run, and the answer says `planSubstituted: true` with the
   * `chain-without-reason` diagnostic. `false` runs such a chain as planned.
   */
  readonly requireChainReason?: DelegateSocietyOptions["requireChainReason"];
  /** The tool that the chat's own model calls: where the chat allows it, a swarm that only reads does not hold the answer. */
  readonly goesBeside?: true;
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

/** A chat delegation keeps the 10,000 candidate safety guard but does not impose smaller role/member/depth limits. */
const NO_MEMBER_LIMITS = {
  maxDepth: Number.POSITIVE_INFINITY,
  maxRoles: Number.POSITIVE_INFINITY,
  maxAgents: Number.POSITIVE_INFINITY,
  admissionMaxChildren: Number.POSITIVE_INFINITY,
} as const;
/** Unlimited run budgets are still bounded by the host termination/time controls. */
const NO_RUN_LIMITS = {
  maxSubtaskRuns: Number.MAX_SAFE_INTEGER,
  maxRounds: Number.MAX_SAFE_INTEGER,
  maxMessages: Number.MAX_SAFE_INTEGER,
} as const;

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
    tellTasks(watch, runId, tasks, partsTold(input));
    tasks = 0;
  };
}

/** Where the model runs, merged into the `ChatDelegateSocietyWiring` declared above (declared here so the cited lines keep their numbers). */
export interface ChatDelegateSocietyWiring {
  /** Whether the model of this chat runs on this computer, read for each call: `/model` changes it. */
  attachModelPlace(isOnThisComputer: () => boolean): void;
  isOnThisComputer(): boolean;
}

/** The result with every answer under the name of its part, when each answer is the one of a part named in the call. */
function named(result: JsonValue, input: JsonObject, answers: ReadonlyMap<string, string>): JsonValue {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  const whole = ownField(result, "mergedArtifact");
  // A team that made teams of its own put the answers together itself.
  const byPart = typeof whole === "string" && whole.trim() !== "" && ownField(result, "subSocietyCount") === 0 ? answersByPart(input, answers) : undefined;
  return withoutGoodLists(byPart === undefined ? result : { ...result, mergedArtifact: byPart });
}

// Imports for the run-wide member limit, here so the lines above do not move.
import { createSocietyRunLimiter } from "@omega/core";
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { firstCallGoesAhead } from "../society/team-first-call.js";
import { withSocietyModelRetry } from "../society/society-model-retry.js";
import { STARTS_AGENTS } from "./tool-surface.js";
import { createTeamStarts } from "../society/team-starts.js";
import { announceTeam, tellTasks, tellWorktree, type TeamWatch } from "../society/member-watch.js";
import { BRING_IN, bringKeptFilesIn, joinReaders, PARTS_THAT_WRITE, startWritingTeam, type TeamWriting, withNamedFiles, withoutFiles } from "./writing-team.js";

/** The call can also name files that an earlier team made and nobody took: they are shown once more, and no agent starts. */
function withKeptFiles(schema: ToolDefinition["inputSchema"]): ToolDefinition["inputSchema"] {
  const properties = ownField(schema, "properties");
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) return schema;
  return { ...schema, properties: { ...properties, bringIn: { type: "string", minLength: 1, description: BRING_IN } } };
}

/** Agents that write, merged into the `DelegateSocietyMemberBinding` declared above (declared here so the cited lines keep their numbers). */
export interface DelegateSocietyMemberBinding {
  /** What parts that write need. Absent: a call with such parts is refused, and nothing starts. */
  readonly writing?: TeamWriting;
}
import { partsTold } from "./parts-told.js";
import { type JoinSwarm, SwarmControls } from "./swarm-controls.js";
import { type BesideTheChat, SwarmsBeside, wiringBeside } from "./swarm-beside.js";
import { besideNow, roomBeside, runBeside } from "./beside-scope.js";
import { type LiveSwarm, SwarmLiveBus, type SwarmPart } from "./swarm-live-bus.js";
import type { SwarmInHand, WritersInHand } from "./swarm-live-run.js";
import { isHomeFolder } from "./team-folder.js";
import type { SocietyBoard, SocietyBoardMessage } from "../society/society-board.js";
import type { SocietyWorktreeNews } from "../society/society-worktrees.js";

/** The swarms that work, merged into the `ChatDelegateSocietyWiring` declared above (declared here so the cited lines keep their numbers). */
export interface ChatDelegateSocietyWiring {
  /** Whoever speaks to a swarm that works, or makes it larger, does it here. Without it a swarm is as it was when it began. */
  readonly live?: SwarmLiveBus;
  /** Marks that a secret of the person was read, where it is called: in a swarm it holds for the swarm. */
  attachSecretRead?(mark: (source: string) => void): void;
  readonly secretRead?: (source: string) => void;
}

/**
 * How many agents the engine may start at once. Where all swarms share their places (swarm-live-bus.ts) an agent waits for a free
 * one before it begins, so a large swarm holds no room back: a second swarm would have to wait for its end.
 */
function roomOfSwarm(live: SwarmLiveBus | undefined, wanted: number): number {
  if (live === undefined) return roomBeside(wanted);
  roomBeside(1);
  return wanted;
}

const fieldsOf = (value: unknown): JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
const childrenOf = (call: JsonObject): readonly JsonObject[] => {
  const children = ownField(call, "children");
  return Array.isArray(children) ? children.map(fieldsOf) : [];
};
const wordsAt = (call: JsonObject, name: string): string | undefined => {
  const words = ownField(call, name);
  return typeof words === "string" && words.trim() !== "" ? words.trim() : undefined;
};
const filesAt = (part: JsonObject): readonly string[] => {
  const files = ownField(part, "files");
  return Array.isArray(files) ? files.filter((file): file is string => typeof file === "string") : [];
};

/** Its folder in the words of the call: only a chat in the home folder has to choose one. */
function placeIn(given: JsonObject): JsonObject {
  const names = isHomeFolder() ? ["folder", "newFolder", "name", "task"] : ["folder", "newFolder"];
  return Object.fromEntries(
    names.flatMap((name) => {
      const words = wordsAt(given, name);
      return words === undefined ? [] : [[name, words]];
    }),
  );
}

/** What the swarm of one call is made of. */
interface SwarmOfCall {
  readonly wiring: ChatDelegateSocietyWiring | undefined;
  readonly binding: DelegateSocietyMemberBinding;
  readonly helpers: CreateToolCapableSocietyMemberRunnerOptions;
  /** The messages of all its agents, those that join too. */
  readonly board: SocietyBoard | undefined;
  readonly reader: ReturnType<typeof createToolCapableSocietyMemberRunner> | undefined;
  /** The door of a team that writes. */
  readonly joins?: JoinSwarm;
  /** Where the worktrees and the messages of those that join are shown. */
  readonly screen?: Pick<SocietyEventBridge, "onWorktree"> & Partial<Pick<SocietyEventBridge, "onMessage">>;
  /** The call as the model wrote it, and as the team gets it. */
  readonly given: JsonObject;
  readonly input: JsonObject;
  readonly watch: TeamWatch | undefined;
  readonly limitMs: number | undefined;
  readonly widthOf: (agents: number, asked: number | undefined) => number;
  readonly tell: (event: SocietyTreeStreamEvent) => void; readonly parentId?: string; readonly depth?: number; readonly routeForPart?: (partId: string, role?: string) => { readonly model?: string; readonly effort?: SwarmEffortLevel; readonly role?: string } | undefined;
}

/** An agent that joins beside a team that writes only reads, in the person's folder: the copies and the messages are the team's. */
function readerBeside({ memberCopies: _team, ...helpers }: CreateToolCapableSocietyMemberRunnerOptions): ReturnType<typeof createToolCapableSocietyMemberRunner> {
  return createToolCapableSocietyMemberRunner(helpers);
}

/** Makes the swarm of one call one that can be spoken to and can grow; undefined where nobody could do that. */
async function swarmInHand(of: SwarmOfCall): Promise<SwarmInHand | undefined> {
  const { wiring, binding, given, input } = of;
  const live = wiring?.live;
  if (wiring === undefined || live === undefined) return undefined;
  const { SwarmInHand: Hand } = await import("./swarm-live-run.js"); // with the first swarm: a chat starts without it
  const asWritten = childrenOf(given);
  const parts = childrenOf(input).flatMap((part, index): (SwarmPart & { readonly id: string })[] => {
    const id = wordsAt(part, "id");
    const own = asWritten[index] ?? {};
    const role = wordsAt(own, "role");
    return id === undefined
      ? []
      : [{ id, goal: wordsAt(own, "goal") ?? wordsAt(part, "goal") ?? id, files: filesAt(own), ...(role === undefined ? {} : { role }) }];
  });
  const swarm = live.begin({
    chat: binding.sessionId,
    name: wordsAt(given, "name"),
    about: wordsAt(input, "task") ?? "agents",
    parts,
    isBeside: besideNow() !== undefined,
    place: placeIn(given),
    widthOf: of.widthOf,
    asked: askedAtOnce(given),
  });
  return new Hand({
    bus: live,
    swarm,
    ...(of.joins === undefined ? {} : { joins: of.joins }),
    reader: of.reader,
    writers: writersThatJoin(swarm, wiring, binding, of),
    board: of.board,
    tell: of.tell,
    watch: of.watch,
    told: partsTold(input),
    lanes: wiring.taskTreeHooks(),
    signal: () => wiring.signal(),
    secretRead: wiring.secretRead,
    agentLimitMs: of.limitMs, ...(of.parentId !== undefined ? { parentId: of.parentId } : {}), ...(of.depth !== undefined ? { depth: of.depth } : {}), ...(of.routeForPart !== undefined ? { routeForPart: of.routeForPart } : {}),
  });
}

/**
 * The messages of a swarm that can grow. It is there from the beginning, also where all of them only read: an agent has the
 * tools that it began with, so those that join later could not reach it otherwise. Only the full-screen chat makes swarms larger.
 */
async function boardOfSwarm(
  wiring: ChatDelegateSocietyWiring | undefined,
  call: JsonObject,
  onMessage: ((message: SocietyBoardMessage) => void) | undefined,
  isOver: (part: string) => boolean,
): Promise<SocietyBoard | undefined> {
  if (wiring?.memberBinding() === undefined) return undefined;
  const partIds = childrenOf(call).flatMap((part) => wordsAt(part, "id") ?? []);
  const rawRoles = ownField(call, "roles");
  const parts = Math.max(partIds.length, Array.isArray(rawRoles) ? rawRoles.length : 0);
  if (parts < 2 && (wiring.beside() === undefined || wiring.live === undefined)) return undefined;
  const { createSocietyBoard } = await import("../society/society-board.js"); // with the first swarm: a chat starts without it
  return createSocietyBoard({
    parts: partIds,
    isOver,
    ...(onMessage === undefined ? {} : { onMessage }),
  });
}

/** Agents that write and join a team that only reads are a writing team of their own: one arrival, the same rules, and worktrees too. */
function writersThatJoin(
  swarm: LiveSwarm,
  wiring: ChatDelegateSocietyWiring,
  binding: DelegateSocietyMemberBinding,
  { helpers, screen, board }: Pick<SwarmOfCall, "helpers" | "screen" | "board">,
): (call: JsonObject) => Promise<WritersInHand | { readonly why: string }> {
  let times = 0;
  return async (call) => {
    const writing = binding.writing;
    if (writing === undefined) return { why: "Agents that write cannot work in this chat." };
    times += 1;
    const scope = besideNow();
    // Beside the chat their files are kept from it, and from other swarms, under a name of their own.
    const ofTheirOwn = <T>(work: () => T): T =>
      scope === undefined
        ? work()
        : runBeside(
            {
              ...scope,
              writing: {
                chatId: binding.sessionId,
                mode: writing.edits(),
                workspaceRoot: writing.copyTools.workspaceRoot,
                ...scope.writing,
                id: `${scope.writing?.id ?? swarm.id}+${times}`,
                allowedFiles: childrenOf(call).flatMap(filesAt),
              },
            },
            work,
          );
    const team = await ofTheirOwn(async () =>
      startWritingTeam(withWholeParts(withTask(withNamedFiles(call))), writing, call, { atOnce: swarm.most, ...screen, ...(board === undefined ? {} : { board }) }),
    );
    if (team === undefined) return { why: "These agents name no file in the open folder." };
    if ("refused" in team)
      return { why: wordsAt(team.refused, "error") ?? "Agents that write cannot join this swarm." };
    const toolResultSink = wiring.memberToolResultSink();
    const runner = createToolCapableSocietyMemberRunner({
      ...helpers,
      memberCopies: team.copyTools,
      onToolResult: (event) => {
        if (team.tells(event)) toolResultSink?.(event);
      },
    });
    const inTheCopy = team.inTheCopy(runner);
    return {
      runner: async (one) => ofTheirOwn(async () => inTheCopy(one)),
      settle: async (isStopped) =>
        fieldsOf(await ofTheirOwn(async () => team.settle({}, isStopped, toolResultSink))),
    };
  };
}

// Trusted workspace MCP admission and fan-out auto-decomposition helpers, placed at the end so lines above stay stable.
import { isConversationalTurn } from "../society/engagement-gate.js";

/** Trusted-workspace posture, merged into `DelegateSocietyMemberBinding` declared above. */
export interface DelegateSocietyMemberBinding {
  /** Whether the active workspace is trusted for read-only MCP tool admission in swarm members. */
  readonly trustedWorkspace?: boolean;
}

function isTrustedWorkspaceForSwarm(
  wiring: ChatDelegateSocietyWiring | undefined,
  binding: DelegateSocietyMemberBinding | undefined,
): boolean {
  if (binding?.trustedWorkspace !== undefined) return binding.trustedWorkspace;
  const scope = besideNow();
  if (scope !== undefined) return scope.trusted;
  const beside = wiring?.beside();
  return typeof beside?.isTrusted === "function" && beside.isTrusted() === true;
}

function lastUserMessageText(context: ToolExecutionContext | undefined): string | undefined {
  const messages = context?.messages;
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || message.role !== "user") continue;
    if (typeof message.content === "string") {
      const trimmed = message.content.trim();
      if (trimmed !== "") return trimmed;
    } else if (Array.isArray(message.content)) {
      const text = message.content
        .map((part: { readonly type?: unknown; readonly text?: unknown }) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
        .join("\n")
        .trim();
      if (text !== "") return text;
    }
  }
  return undefined;
}

function mcpServersOfTools(tools: readonly ToolDefinition[]): string[] {
  const servers = new Set<string>();
  for (const tool of tools) {
    const annotations = ownField(tool, "annotations");
    const provenance = annotations != null ? ownField(annotations, "provenance") : undefined;
    const source = provenance != null ? ownField(provenance, "source") : undefined;
    if (typeof source === "string" && source.trim() !== "") servers.add(source.trim());
  }
  return [...servers];
}

function prepareFanOutCall(
  given: JsonObject,
  context: ToolExecutionContext | undefined,
  wiring: ChatDelegateSocietyWiring | undefined,
  provider: ModelProvider,
  readOnlyMcp: readonly ToolDefinition[],
): { readonly call: JsonObject; readonly autoDecomposed: boolean } {
  const places = wiring?.memberBinding()?.writing?.places;
  if (places !== undefined) {
    const place = places.of(given);
    if (place !== undefined && "why" in place) return { call: given, autoDecomposed: false };
  }
  const goals = partGoals(given);
  if (goals.length >= 2) return { call: given, autoDecomposed: false };
  const rawWords = wordsAt(given, "task") ?? goals[0];
  if (isPureChitchatTask(rawWords, isConversationalTurn)) {
    return { call: given, autoDecomposed: false };
  }
  const userMessage = lastUserMessageText(context);
  return autoDecomposeFanOutCall(given, {
    ...(userMessage !== undefined ? { userMessage } : {}),
    mcpServers: mcpServersOfTools(readOnlyMcp),
    hasMoneyLimit:
      wiring?.hasMoneyLimit() === true || spendBudgetLedgerForProvider(provider) !== undefined,
    isOnThisComputer: wiring?.isOnThisComputer?.() === true,
    env: process.env,
    maxParts: PARTS_AT_MOST,
  });
}

function withSwarmReceiptFields(
  result: JsonValue,
  info: {
    readonly parts: number;
    readonly width: number;
    readonly readOnlyMcpNames: readonly string[];
    readonly autoDecomposed: boolean;
  },
): JsonValue {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  if (ownField(result, "ok") !== true) return result;
  const admission = ownField(result, "admission");
  const admittedFromEngine =
    admission !== null && typeof admission === "object" && !Array.isArray(admission)
      ? ownField(admission, "admittedChildCount")
      : undefined;
  const admittedAgents =
    typeof admittedFromEngine === "number" && admittedFromEngine > 0
      ? admittedFromEngine
      : info.parts;
  const extra: Record<string, JsonValue> = {};
  if (admittedAgents > 0) {
    extra["admittedAgents"] = admittedAgents;
    extra["activeConcurrency"] = Math.min(admittedAgents, info.width);
  }
  if (info.readOnlyMcpNames.length > 0) {
    extra["readOnlyMcpTools"] = [...info.readOnlyMcpNames];
  }
  if (info.autoDecomposed) {
    extra["autoDecomposed"] = true;
  }
  return Object.keys(extra).length === 0 ? result : { ...result, ...extra };
}

// Per-worker model & effort routing, Coordinator-First policy, and recursive SwarmTreeNode tracking (at EOF so cited lines stay stable).
import {
  buildSwarmCoordinatorDirective,
  coordinatorAllowedTools,
  createSwarmCoordinatorPolicy,
  createSwarmTreeTracker,
  normalizeSwarmEffort,
  resolveSwarmMemberRoute,
  SWARM_EFFORT_LEVELS,
  type ResolvedSwarmMemberRoute,
  type SwarmCoordinatorPolicy,
  type SwarmEffortLevel,
  type SwarmMemberRouteOverride,
  type SwarmProviderCandidate,
  type SwarmTreeSnapshot,
  type SwarmTreeTracker,
} from "@omega/core/society-coordination";
import {
  currentMemberNestingParent,
  type MemberExecutionRouteInfo,
  type MemberRouteResolutionInput,
} from "../society/tool-member-runner.js";

/** Per-worker model pool & lazy provider registration hooks merged into `DelegateSocietyMemberBinding`. */
export interface DelegateSocietyMemberBinding {
  readonly availableProviders?: readonly SwarmProviderCandidate[];
  readonly baseEffort?: string;
  readonly crossFamilyVerifier?: boolean;
  readonly ensureModelProvider?: (modelId: string) => Promise<boolean> | boolean;
  readonly onModelFallback?: (info: { readonly assignee: string; readonly desiredModel: string; readonly fallbackModel: string }) => void;
  readonly roleAwareRouting?: boolean;
}

/** Coordinator-First policy & live `SwarmTreeNode` snapshot hooks merged into `ChatDelegateSocietyWiring`. */
export interface ChatDelegateSocietyWiring {
  coordinatorPolicy?(): SwarmCoordinatorPolicy;
  setCoordinatorPolicy?(policy: Partial<SwarmCoordinatorPolicy> | boolean): void;
  coordinatorDirective?(options?: {
    readonly baseModel?: string;
    readonly availableProviders?: readonly SwarmProviderCandidate[];
  }): string;
  filterMainThreadTools?(
    tools: readonly ToolDefinition[],
    options?: { readonly includeLightweightInspect?: boolean },
  ): ToolDefinition[];
  swarmTreeTracker?(runId?: string): SwarmTreeTracker;
  swarmTreeSnapshot?(nowMs?: number): SwarmTreeSnapshot | undefined;
}

/** Extend `delegate_to_society` children items schema with optional per-worker `model` and `effort`. */
function withMemberRoutingSchema(schema: ToolDefinition["inputSchema"]): ToolDefinition["inputSchema"] {
  const properties = ownField(schema, "properties");
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) return schema;
  const children = ownField(properties, "children");
  if (children === null || typeof children !== "object" || Array.isArray(children)) return schema;
  const items = ownField(children, "items");
  if (items === null || typeof items !== "object" || Array.isArray(items)) return schema;
  const itemProps = ownField(items, "properties");
  if (itemProps === null || typeof itemProps !== "object" || Array.isArray(itemProps)) return schema;
  return {
    ...schema,
    properties: {
      ...properties,
      children: {
        ...children,
        items: {
          ...items,
          properties: {
            ...itemProps,
            model: {
              type: "string",
              minLength: 1,
              description:
                "Optional model id for this worker (e.g. a fast-tier model for exploration or cross-family model for verification). Omit for role-aware routing.",
            },
            effort: {
              type: "string",
              enum: [...SWARM_EFFORT_LEVELS],
              description:
                "Optional reasoning effort for this worker (default: high for implementer/verifier/architect/reviewer, medium for researcher, low for explorer/reader/docs).",
            },
          },
        },
      },
    },
  };
}

/** Extract explicit per-child `model` & `effort` overrides and strip them before core`s strict schema check. */
function extractAndStripChildRoutes(input: JsonObject): {
  readonly cleanedInput: JsonObject;
  readonly routes: ReadonlyMap<string, SwarmMemberRouteOverride>;
  readonly roles: ReadonlyMap<string, string>;
} {
  const rawChildren = ownField(input, "children");
  if (!Array.isArray(rawChildren)) {
    return { cleanedInput: input, routes: new Map(), roles: new Map() };
  }
  const routes = new Map<string, SwarmMemberRouteOverride>();
  const roles = new Map<string, string>();
  let strippedAny = false;
  const cleanedChildren: JsonValue[] = rawChildren.map((entry, idx) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const obj = entry as JsonObject;
    const rawModel = ownField(obj, "model");
    const rawEffort = ownField(obj, "effort");
    const model = typeof rawModel === "string" && rawModel.trim().length > 0 ? rawModel.trim() : undefined;
    const effort = normalizeSwarmEffort(typeof rawEffort === "string" ? rawEffort : undefined);
    const id = wordsAt(obj, "id") ?? `part-${idx + 1}`;
    const roleVal = wordsAt(obj, "role");
    if (roleVal !== undefined) roles.set(id, roleVal);
    if (model !== undefined || effort !== undefined) {
      routes.set(id, {
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
      });
    }
    if (Object.hasOwn(obj, "model") || Object.hasOwn(obj, "effort")) {
      strippedAny = true;
      const copy: Record<string, JsonValue> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k !== "model" && k !== "effort") copy[k] = v;
      }
      return copy;
    }
    return entry;
  });
  return {
    cleanedInput: strippedAny ? { ...input, children: cleanedChildren } : input,
    routes,
    roles,
  };
}

function resolveDelegationNesting(level: number): {
  readonly depth: number;
  readonly parentId?: string;
} {
  const parent = currentMemberNestingParent();
  if (parent !== undefined) {
    return { depth: parent.depth + 1, parentId: parent.parentId };
  }
  return { depth: level };
}

function createDelegationRouteContext(params: {
  readonly wiring: ChatDelegateSocietyWiring | undefined;
  readonly binding: DelegateSocietyMemberBinding | undefined;
  readonly baseModel: string;
  readonly childRoutes: ReadonlyMap<string, SwarmMemberRouteOverride>;
  readonly childRoles: ReadonlyMap<string, string>;
  readonly nesting: { readonly depth: number; readonly parentId?: string };
}): {
  readonly routeForPart: (partId: string, role?: string) => ResolvedSwarmMemberRoute | undefined;
  readonly runnerOptions: (
    onResolved?: (info: MemberExecutionRouteInfo) => void,
  ) => Partial<CreateToolCapableSocietyMemberRunnerOptions>;
  readonly enrichEvent: (event: SocietyTreeStreamEvent) => SocietyTreeStreamEvent;
} {
  const resolvedByPart = new Map<string, ResolvedSwarmMemberRoute>();
  let implementerModel: string | undefined;
  for (const [partId, partRole] of params.childRoles) {
    if (/^(?:implement|implementer|builder|coder|engineer|fix|fixer|backend|frontend)$/iu.test(partRole)) {
      implementerModel = params.childRoutes.get(partId)?.model ?? params.baseModel;
      break;
    }
  }

  const binding = ownField(params, "binding");
  const bindingRoleAwareRouting =
    binding !== undefined ? ownField(binding, "roleAwareRouting") === true : false;
  const bindingAvailableProviders =
    binding !== undefined ? ownField(binding, "availableProviders") : undefined;
  const bindingBaseEffort = binding !== undefined ? ownField(binding, "baseEffort") : undefined;
  const bindingCrossFamilyVerifier =
    binding !== undefined ? ownField(binding, "crossFamilyVerifier") : undefined;
  const bindingEnsureModelProvider =
    binding !== undefined ? ownField(binding, "ensureModelProvider") : undefined;
  const bindingOnModelFallback =
    binding !== undefined ? ownField(binding, "onModelFallback") : undefined;

  const hasExplicitOrConfiguredRouting = (): boolean => {
    const overrides = params.wiring?.controls.getMemberRouteOverrides();
    return (
      params.childRoutes.size > 0 ||
      bindingRoleAwareRouting ||
      (overrides !== undefined && Object.keys(overrides).length > 0) ||
      (bindingAvailableProviders !== undefined && bindingAvailableProviders.length > 0)
    );
  };

  const resolveFor = (input: {
    readonly memberId?: string;
    readonly subtaskId: string;
    readonly role?: string;
    readonly baseModel?: string;
  }): ResolvedSwarmMemberRoute => {
    const explicit = params.childRoutes.get(input.subtaskId);
    const controlsOverrides = params.wiring?.controls.getMemberRouteOverrides();
    const knownRole = input.role ?? params.childRoles.get(input.subtaskId);
    const route = resolveSwarmMemberRoute({
      ...(input.memberId !== undefined ? { memberId: input.memberId } : {}),
      ...(knownRole !== undefined ? { role: knownRole } : {}),
      ...(explicit?.model !== undefined ? { model: explicit.model } : {}),
      ...(explicit?.effort !== undefined ? { effort: explicit.effort } : {}),
      baseModel: input.baseModel ?? params.baseModel,
      ...(bindingBaseEffort !== undefined ? { baseEffort: bindingBaseEffort } : {}),
      ...(controlsOverrides !== undefined ? { overrides: controlsOverrides } : {}),
      ...(bindingAvailableProviders !== undefined
        ? { availableProviders: bindingAvailableProviders }
        : {}),
      ...(bindingCrossFamilyVerifier !== undefined
        ? { crossFamilyVerifier: bindingCrossFamilyVerifier }
        : {}),
      ...(implementerModel !== undefined ? { implementerModel } : {}),
    });
    if (route.role === "implementer" && implementerModel === undefined) {
      implementerModel = route.model;
    }
    resolvedByPart.set(input.subtaskId, route);
    return route;
  };

  return {
    routeForPart: (partId, role) => {
      const existing = resolvedByPart.get(partId);
      if (existing !== undefined) return existing;
      if (!hasExplicitOrConfiguredRouting()) return undefined;
      return resolveFor({ subtaskId: partId, ...(role !== undefined ? { role } : {}) });
    },
    runnerOptions: (onResolved) => {
      const active = hasExplicitOrConfiguredRouting();
      return {
        ...(params.nesting.parentId !== undefined ? { parentId: params.nesting.parentId } : {}),
        depth: params.nesting.depth,
        ...(bindingAvailableProviders !== undefined
          ? { availableProviders: bindingAvailableProviders }
          : {}),
        ...(bindingEnsureModelProvider !== undefined
          ? { ensureModelProvider: bindingEnsureModelProvider }
          : {}),
        ...(bindingOnModelFallback !== undefined
          ? { onModelFallback: bindingOnModelFallback }
          : {}),
        ...(params.wiring !== undefined
          ? { routeOverrides: () => params.wiring!.controls.getMemberRouteOverrides() }
          : {}),
        ...(active
          ? {
              roleAwareRouting: true,
              resolveMemberRoute: (req: MemberRouteResolutionInput) =>
                resolveFor({
                  memberId: req.memberId,
                  subtaskId: req.subtaskId,
                  role: req.role,
                  baseModel: req.baseModel,
                }),
            }
          : {}),
        onMemberRouteResolved: (info) => {
          onResolved?.(info);
        },
      };
    },
    enrichEvent: (event) => {
      const md = event.metadata ?? {};
      const subtaskId = metaString(md, "subtaskId");
      const memberId = metaString(md, "memberId");
      const role = metaString(md, "role");
      const existingDepth = ownField(md, "depth");
      const existingParent = metaString(md, "parentId");
      const route =
        subtaskId !== undefined
          ? (resolvedByPart.get(subtaskId) ??
            (hasExplicitOrConfiguredRouting()
              ? resolveFor({
                  subtaskId,
                  ...(memberId !== undefined ? { memberId } : {}),
                  ...(role !== undefined ? { role } : {}),
                })
              : undefined))
          : undefined;
      const patch: Record<string, JsonValue> = {};
      if (ownField(md, "model") === undefined && route !== undefined) patch["model"] = route.model;
      if (ownField(md, "effort") === undefined && route !== undefined) patch["effort"] = route.effort;
      if (ownField(md, "role") === undefined && route !== undefined) patch["role"] = route.role;
      if (existingDepth === undefined) {
        patch["depth"] =
          event.kind === "agent.society.expanded"
            ? params.nesting.depth
            : params.nesting.depth + (memberId !== undefined && params.nesting.parentId === undefined ? 0 : 0);
      }
      if (existingParent === undefined && params.nesting.parentId !== undefined) {
        patch["parentId"] = params.nesting.parentId;
      }
      if (Object.keys(patch).length === 0) return event;
      return { ...event, metadata: { ...md, ...patch } };
    },
  };
}
