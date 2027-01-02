import { notThePerson } from "../chat/who-speaks-in-lines.js";
import type {
  AgentSpec,
  RuntimeToolCallBudget,
  ToolDefinition,
  ToolResult,
} from "@omega/core";
import type { ChatActiveTurnActivity } from "../chat/active-turn-activity.js";
import {
  elasticMemberToolEventToToolResult,
  societyMemberToolEventToToolResult,
} from "../chat/elastic-member-tool-events.js";
import { renderToolResultCard, toolResultForStdout } from "../chat/stream-records.js";
import { speaksToPerson } from "../chat/terminal-io.js";
import { formatTaskTreePlanBeforeDispatch, type TaskTreePlanObserver } from "../chat/task-tree-plan-labels.js";
import type { ChatCommandIo } from "../chat/types.js";
import { writeOut } from "../chat/utils.js";
import { createDelegateSocietyWiring, type ChatDelegateSocietyWiring } from "../chat/delegate-society-wiring.js";
import {
  createToolCapableElasticMemberRunner,
  createToolCapableSocietyMemberRunner,
  type ElasticMemberToolEvent,
  type SocietyMemberToolEvent,
  type ToolCapableMemberRuntime,
} from "../society/tool-member-runner.js";

type MemberToolResultHook<Event> = (event: Event) => Promise<void> | void;

type ElasticMemberRunnerFactory = (
  hooks?: { readonly toolCallBudget?: RuntimeToolCallBudget; readonly onToolResult?: MemberToolResultHook<ElasticMemberToolEvent> },
) => ReturnType<typeof createToolCapableElasticMemberRunner> | undefined;

type SocietyMemberRunnerFactory = (
  hooks?: { readonly toolCallBudget?: RuntimeToolCallBudget; readonly onToolResult?: MemberToolResultHook<SocietyMemberToolEvent> },
) => ReturnType<typeof createToolCapableSocietyMemberRunner> | undefined;

export interface ChatCommandMemberToolBridgeConfigureInput {
  readonly nestingDepth?: number;
  readonly runtime: ToolCapableMemberRuntime;
  readonly baseAgent: AgentSpec;
  readonly tools: readonly ToolDefinition[];
  readonly sessionId: string;
  readonly workspaceId: string;
  /** The chat user (`--user`); absent names no user. */
  readonly userId?: string;
}

export interface ChatCommandMemberToolTurnInput {
  readonly controller: AbortController;
  readonly activity: ChatActiveTurnActivity;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly verboseTools: boolean;
}

export interface ChatCommandMemberToolTurn {
  readonly additionalToolResults: readonly ToolResult[];
  readonly stop: () => void;
}

type TaskTreePlanSinkInput = Pick<ChatCommandMemberToolTurnInput, "io" | "json"> &
  Partial<Pick<ChatCommandMemberToolTurnInput, "activity" | "controller">>;

function createTaskTreePlanSink(input: TaskTreePlanSinkInput): TaskTreePlanObserver {
  return (plan) => {
    if (input.controller?.signal.aborted || input.json) {
      return;
    }
    const text = formatTaskTreePlanBeforeDispatch(plan);
    if (text.length === 0) {
      return;
    }
    input.activity?.stop();
    writeOut(input.io, text);
    input.activity?.set({ phase: "tool", toolName: "run_task_tree", detail: "dispatching the plan" });
  };
}

export interface ChatCommandMemberToolBridge {
  readonly createElasticMemberRunner: ElasticMemberRunnerFactory;
  readonly onElasticMemberToolResult: MemberToolResultHook<ElasticMemberToolEvent>;
  readonly createSocietyMemberRunner: SocietyMemberRunnerFactory;
  readonly onSocietyMemberToolResult: MemberToolResultHook<SocietyMemberToolEvent>;
  /** Prints the tree `run_task_tree` is about to dispatch, during a model turn or direct slash dispatch, before any lane starts. */
  readonly onTaskTreePlan: TaskTreePlanObserver;
  /** Binds only the plan sink; call the returned restore function in finally, in reverse binding order. */
  readonly bindTaskTreePlan: (input: TaskTreePlanSinkInput) => () => void;
  readonly configure: (input: ChatCommandMemberToolBridgeConfigureInput) => void;
  readonly beginTurn: (input: ChatCommandMemberToolTurnInput) => ChatCommandMemberToolTurn;
  /**
   * The line-mode `delegate_to_society` wiring. `configure` attaches the same read-only member binding the
   * full-screen interface attaches, so delegated members run through the read-only member runner, with
   * `ask_member` mounted for each member's run, instead of as text-only members.
   */
  readonly delegateSociety: ChatDelegateSocietyWiring;
}

export function createChatCommandMemberToolBridge(): ChatCommandMemberToolBridge {
  let activeElasticMemberToolSink: ((event: ElasticMemberToolEvent) => void) | undefined;
  let activeSocietyMemberToolSink: ((event: SocietyMemberToolEvent) => void) | undefined;
  let activeTaskTreePlanSink: TaskTreePlanObserver | undefined;
  let createClassicElasticMemberRunner: ElasticMemberRunnerFactory | undefined;
  let createClassicSocietyMemberRunner: SocietyMemberRunnerFactory | undefined;
  const delegateSociety = createDelegateSocietyWiring();

  return {
    delegateSociety,
    createElasticMemberRunner: (hooks) => createClassicElasticMemberRunner?.(hooks),
    onElasticMemberToolResult: (event) => {
      activeElasticMemberToolSink?.(event);
    },
    createSocietyMemberRunner: (hooks) => createClassicSocietyMemberRunner?.(hooks),
    onSocietyMemberToolResult: (event) => {
      activeSocietyMemberToolSink?.(event);
    },
    onTaskTreePlan: (plan) => {
      activeTaskTreePlanSink?.(plan);
    },
    bindTaskTreePlan(input): () => void {
      const previousTaskTreePlanSink = activeTaskTreePlanSink;
      activeTaskTreePlanSink = createTaskTreePlanSink(input);
      return () => {
        activeTaskTreePlanSink = previousTaskTreePlanSink;
      };
    },
    configure(input): void {
      createClassicElasticMemberRunner = (hooks) => createToolCapableElasticMemberRunner({
        runtime: input.runtime,
        baseAgent: input.baseAgent,
        tools: input.tools,
        sessionId: input.sessionId,
        workspaceId: input.workspaceId,
        ...(input.userId !== undefined ? { userId: input.userId } : {}),
        ...(hooks?.toolCallBudget !== undefined ? { toolCallBudget: hooks.toolCallBudget } : {}),
        ...(hooks?.onToolResult !== undefined ? { onToolResult: hooks.onToolResult } : {}),
      });
      createClassicSocietyMemberRunner = (hooks) => createToolCapableSocietyMemberRunner({
        runtime: input.runtime,
        baseAgent: input.baseAgent,
        tools: input.tools,
        sessionId: input.sessionId,
        workspaceId: input.workspaceId,
        ...(input.userId !== undefined ? { userId: input.userId } : {}),
        ...(hooks?.toolCallBudget !== undefined ? { toolCallBudget: hooks.toolCallBudget } : {}),
        ...(hooks?.onToolResult !== undefined ? { onToolResult: hooks.onToolResult } : {}), ...(input.memberCopies !== undefined ? { memberCopies: input.memberCopies } : {}),
      });
      delegateSociety.attachMemberBinding({
        ...(input.nestingDepth !== undefined ? { nestingDepth: input.nestingDepth } : {}),
        runtime: input.runtime,
        baseAgent: input.baseAgent,
        tools: input.tools,
        sessionId: input.sessionId,
        workspaceId: input.workspaceId, ...(input.writing !== undefined ? { writing: input.writing } : {}),
        ...(input.userId !== undefined ? { userId: input.userId } : {}),
        ...(input.ensureModelProvider !== undefined ? { ensureModelProvider: input.ensureModelProvider } : {}),
        ...(input.onModelFallback !== undefined ? { onModelFallback: input.onModelFallback } : {}),
      });
    },
    beginTurn(input): ChatCommandMemberToolTurn {
      const elasticMemberToolResults: ToolResult[] = [];
      const societyMemberToolResults: ToolResult[] = [];
      const previousElasticMemberToolSink = activeElasticMemberToolSink;
      const previousSocietyMemberToolSink = activeSocietyMemberToolSink;
      const previousTaskTreePlanSink = activeTaskTreePlanSink;

      activeElasticMemberToolSink = (event) => {
        if (input.controller.signal.aborted) {
          return;
        }
        const result = elasticMemberToolEventToToolResult(event);
        elasticMemberToolResults.push(result);
        const shown = toolResultForStdout(input.io, result, input.json);
        if (!input.json) {
          input.activity.stop();
          writeOut(input.io, notThePerson(input.io, renderToolResultCard(shown, { verbose: input.verboseTools, person: speaksToPerson(input.io, input.verboseTools) })));
          input.activity.set({
            phase: "composing",
            detail: event.subtask,
          });
        }
      };
      activeSocietyMemberToolSink = (event) => {
        if (input.controller.signal.aborted) {
          return;
        }
        const result = societyMemberToolEventToToolResult(event);
        societyMemberToolResults.push(result);
        const shown = toolResultForStdout(input.io, result, input.json);
        if (!input.json) {
          input.activity.stop();
          writeOut(input.io, notThePerson(input.io, renderToolResultCard(shown, { verbose: input.verboseTools, person: speaksToPerson(input.io, input.verboseTools) })));
          input.activity.set({
            phase: "composing",
            detail: event.objective,
          });
        }
      };

      // The plan a run is about to dispatch, with every node Omega added labelled, before any lane starts.
      activeTaskTreePlanSink = createTaskTreePlanSink(input);

      return {
        get additionalToolResults(): readonly ToolResult[] {
          return [
            ...elasticMemberToolResults,
            ...societyMemberToolResults,
          ];
        },
        stop(): void {
          activeElasticMemberToolSink = previousElasticMemberToolSink;
          activeSocietyMemberToolSink = previousSocietyMemberToolSink;
          activeTaskTreePlanSink = previousTaskTreePlanSink;
        },
      };
    },
  };
}

/** `memberCopies`, merged into the `ChatCommandMemberToolBridgeConfigureInput` declared above (declared here so the cited lines keep their numbers). */
export interface ChatCommandMemberToolBridgeConfigureInput {
  /** The chat's opt-in member copies (`--society-member-copies`): a society member with a copy gets its tools rooted there. */
  readonly memberCopies?: SocietyMemberCopyTools;
}

// Imports for the opt-in member copies, at the end so the cited lines above do not move.
import type { SocietyMemberCopyTools } from "../society/tool-member-runner.js";
import type { TeamWriting } from "../chat/writing-team.js";

/** Agents that write, merged into the input declared above (declared here so the cited lines keep their numbers). */
export interface ChatCommandMemberToolBridgeConfigureInput {
  readonly writing?: TeamWriting;
}

export interface ChatCommandMemberToolBridgeConfigureInput {
  readonly ensureModelProvider?: (modelId: string) => Promise<boolean> | boolean;
  readonly onModelFallback?: (info: { readonly assignee: string; readonly desiredModel: string; readonly fallbackModel: string }) => void;
}
