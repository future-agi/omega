import { AsyncLocalStorage } from "node:async_hooks";
import { isSubagentModelRefusal, markSubagentModelRefusal, runAsSubagentChild } from "./subagent-model-scope.js";
import { createHash } from "node:crypto";
import { types as utilTypes } from "node:util";
import { isParameterMap, supportedAgentToolOutputSchema } from "./agent-as-tool-schema-support.js";
import { restrictingField } from "./declared-field.js";
import { DELEGATE_SOCIETY_MAX_DEPTH } from "./delegate-society-tool.js";
import { OMEGA_UNPINNED_MEMBER_MODEL_METADATA_KEY } from "./managed-member-model-scope.js";
import { jsonSchema, runAgent, type DefineAgentOptions, type OmegaAgent, type OmegaApp, type OmegaAppRunOptions, type RunAgentOptions } from "./framework.js";
import type { RuntimePendingToolTurn, RuntimeTurnCommittedHandler } from "./runtime.js";
import { carryRuntimeGateOptions } from "./runtime-gate-options.js";
import { OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY, OMEGA_SPEND_LEDGER_ID_METADATA_KEY } from "./spend-budget.js";
import { promiseWithAbort } from "./streaming-abort.js";
import { validateAgainstSchema } from "./tool-contract.js";
import { checkDeferLoadingValue } from "./tool-guards.js";
import { ToolSuspension, suspendableTool } from "./tool-suspension.js";
import { ownField } from "./own-fields.js"; import { currentModelStreamForward } from "./model-stream-forward.js";
import { OmegaModelSelectionError } from "./model-selection.js";
import type { SubagentModelSelection } from "./subagent-model.js";
import { coreRefusalKind, markCoreRefusal } from "./refusal-provenance.js";
import type { AgentId, JsonObject, JsonValue, Message, RunInput, RunOutput, ToolAnnotations, ToolDefinition, ToolExecutionContext } from "./types.js";

const FAILURE = "Agent tool failed.";
// Only this adapter can signal a mismatch; child/selector errors cannot impersonate it.
const OUTPUT_SCHEMA_MISMATCH = Symbol("agent-tool.output-schema-mismatch");
const OUTPUT_SCHEMA_UNSUPPORTED = Symbol("agent-tool.output-schema-unsupported");

class AgentToolOutputSchemaError extends Error {
  readonly code = "output_schema_unsupported";

  constructor() {
    super("Agent tool output schema is unsupported (output_schema_unsupported).");
    this.name = "AgentToolOutputSchemaError";
  }
}

class AgentToolOutputValidationError extends Error {
  readonly code = "output_schema_mismatch";

  constructor() {
    // Validator messages and paths can contain private payload keys, enum values and patterns.
    super("Agent tool output is invalid (output_schema_mismatch).");
    this.name = "AgentToolOutputValidationError";
  }
}

// Non-enumerable host bookkeeping, not caller annotations or free-form/model-visible metadata.
// toolApprovalReason uses the same symbol to preserve unannotatedTools: "ask".
const UNANNOTATED = Symbol.for("omega.agent-tool.unannotated");
interface AgentToolAncestor { readonly owner: object; readonly agentId: AgentId | undefined }
const agentToolAncestry = new AsyncLocalStorage<readonly AgentToolAncestor[]>();

type ChildModelObservers = Pick<OmegaAppRunOptions, "onModelStreamEvent" | "onModelResponse">;
type AgentToolObserver = (parent: { readonly runId: string; readonly toolCallId: string }) => ChildModelObservers | undefined;
const agentToolObserver = new AsyncLocalStorage<AgentToolObserver>();

/** @internal Scope a host's model observers to agent-tool executions, without passing run metadata to the child. */
export function withAgentToolModelObservers<T>(observe: AgentToolObserver, run: () => T): T {
  return agentToolObserver.run(observe, run);
}
// Set by the runtime on a journaled call of a suspendable tool (runtime.ts reads the same symbol): only there can a
// ToolSuspension pause the parent run instead of failing it.
const SUSPENSION_JOURNALED = Symbol.for("omega.tool.suspension-journaled");
/** The `state.protocol` of a delegate's ToolSuspension; a resume with any other state fails closed. */
const DELEGATE_SUSPENSION_PROTOCOL = "omega-agent-tool-suspension/v1";
/** Thread mode keeps the last 16 delegations (mapped input and answer) per parent thread, for at most 256 threads. */
const THREAD_MAX_EXCHANGES = 16;
const THREAD_MAX_THREADS = 256;
const MEMORY_MODES: readonly AgentToolMemoryMode[] = ["invocation", "thread", "stateless"];

/**
 * How a delegate keeps its own context and waits across calls; see {@link CreateAgentToolOptions.memoryMode}.
 * Modeled on per-invocation, per-thread and stateless subagent persistence.
 */
export type AgentToolMemoryMode = "invocation" | "thread" | "stateless";

/** An existing agent, or an agent registered on an existing app. */
export type AgentToolTarget =
  | {
      /** Agent definition to run as a standalone child. */
      readonly agent: OmegaAgent | DefineAgentOptions;
      /** Child runtime configuration, including providers and approvals; not parent run state. */
      readonly options?: Omit<RunAgentOptions, "run">;
      /** Omit for a standalone child. Use with `agentId` to run a child registered on an app. */
      readonly app?: never;
      /** Omit for a standalone child. Use with `app` to select a registered child. */
      readonly agentId?: never;
    }
  | {
      /** App that runs the registered child agent with its own runtime configuration. */
      readonly app: OmegaApp;
      /** Nonempty id of the child to run on the app. */
      readonly agentId: AgentId;
      readonly agent?: never;
      readonly options?: never;
    };

/** Explicit data boundaries for an agent exposed as a typed tool. */
export type CreateAgentToolOptions<TInput extends JsonObject = JsonObject, TOutput extends JsonValue = JsonValue> = AgentToolTarget & {
  /** Name the parent model uses to call the tool. In thread mode, it is part of the delegate's thread key. */
  readonly name: string;
  /** Description shown to the parent model to explain when to use the tool. */
  readonly description: string;
  /** Required JSON Schema object, or a map of parameters as `tool()` takes it: `{ question: "string" }`. Tool arguments are validated before mapping, even outside a validating registry. */
  readonly inputSchema: JsonObject;
  /** Required mapper. Receives only tool arguments without the reserved root `callId` or any parent context. */
  readonly mapInput: (input: TInput) => RunInput["input"] | Promise<RunInput["input"]>;
  /** Required selector. Picks the JSON value returned after a successful child run. */
  readonly selectOutput: (output: RunOutput) => TOutput | Promise<TOutput>;
  /** Optional JSON Schema checked against the selected value with an output-only strict support check.
   * Unsupported constructs throw AgentToolOutputSchemaError (`output_schema_unsupported`) at creation
   * for static declarations, or at call time for dynamic declarations. A value mismatch throws a bounded
   * AgentToolOutputValidationError (`output_schema_mismatch`). Never inferred from the child's contract
   * or annotations.outputSchema. Input-schema validation remains unchanged.
   */
  readonly outputSchema?: JsonObject;
  /** Describe the child's effects honestly; the adapter does not assume it is read-only. */
  readonly annotations?: ToolAnnotations;
  /** Load the tool on demand through provider-native tool search, as {@link ToolDefinition.deferLoading}. */
  readonly deferLoading?: boolean;
  /**
   * How the delegate keeps context and waits. Default `"thread"`.
   * - `"thread"`: one history per parent thread (the caller's org, workspace, user and session ids) and tool name.
   *   Each delegation starts with that thread's earlier delegations as history: their mapped inputs and the child's
   *   answers, the last 16, never the child's tool turns. Each delegation still runs in its own child session. A
   *   child journal in `options` has one `runId` for all of them: the first run of a later delegation reads the
   *   records an earlier one's first run left for the same calls. A child approval wait suspends durably (below).
   * - `"invocation"`: each delegation starts a fresh child session with no earlier delegations. A child approval
   *   wait still suspends durably and resumes the same delegation.
   * - `"stateless"`: a fresh child session, no earlier delegations and no suspension: a child approval wait is a
   *   failed call (`Agent tool failed.`).
   *
   * Durable suspension: when the child's `approveTool` throws to wait for a person (or a child tool suspends with
   * its own journal), the child checkpoints its pending turn and this tool throws a `ToolSuspension` carrying that
   * turn and the child session id. In a parent run with a durable tool journal, the parent journals it,
   * checkpoints its own pending turn through `onToolApprovalPending` and rethrows the child's error. Resuming the
   * parent with that `pendingToolTurn` re-runs this call with the state, and the child resumes its own pending turn
   * without a new model dispatch, asking its `approveTool` again for the decision. It works after a restart from the
   * journal store and the parent checkpoint alone. A parent run without a journal keeps the failed call, unless it
   * is itself a child or an asked agent, whose own wait holds this one; a direct `execute` keeps it too. A call that finished before the wait is not run again: the child's model reads its earlier result.
   *
   * Thread history lives in this tool's process memory (at most 256 threads); a restart starts each thread over.
   * For a registered-app target, thread history from a second delegation on takes precedence over the app's
   * `threadStore`. Any other value throws a TypeError when the tool is created.
   */
  readonly memoryMode?: AgentToolMemoryMode;
  /**
   * Called with the reason of a failed call, for your log. The model still reads only `Agent tool failed.`: the reason
   * can hold private child data, so it goes to this function and nowhere else. A wait for approval that suspends the
   * parent run is not a failure and does not call it. What the function returns or throws changes nothing. `runId` is
   * the parent run; `toolCallId` is absent when the tool is executed directly.
   */
  readonly onError?: (error: unknown, call: { readonly toolName: string; readonly runId: string; readonly toolCallId?: string }) => void | Promise<void>;
};

/**
 * Wrap an existing agent as a tool using `runAgent`, or `app.run` for a registered agent id.
 * Supply one target (`{ agent }` or `{ app, agentId }`) plus `inputSchema`, `mapInput` and `selectOutput`.
 * Invalid required options throw a `TypeError` at construction, naming the tool and the option to correct.
 * The child sees only mapped content, retaining caller tenant/user/workspace identity but not the parent's history,
 * metadata or session id. The child input carries the reserved `omegaInputContinuation: "delegation"` marker, so the
 * child does not read a delegation as the user's reply to its own question. By default (`memoryMode: "thread"`) it starts with its earlier delegations in the same
 * parent thread, and a child approval wait suspends the parent run durably and resumes through it; see
 * {@link CreateAgentToolOptions.memoryMode}. The child's own memory policy still applies.
 * Caller cancellation and `context.deadlineAtMs` bound mapping, running and selection. A failed run,
 * native decline, blocked guardrail, fail-fast/context-review halt, truncated answer or unresolved
 * handoff throws `Agent tool failed.` (the registry turns this into `ok: false`); private child
 * errors/refusal details are not forwarded to the model; {@link CreateAgentToolOptions.onError} receives them. One exception: when the parent run set a subagent model and the child's
 * own runtime refuses it as a setup refusal with `model_unknown` (none of the child's providers serves it), the tool
 * throws a fresh `OmegaModelSelectionError`: code `model_unknown`, the model, a hint to register it on the child app
 * or in the standalone tool's `options.providers`, and no `reason`. The error is marked as a setup refusal; a
 * child's `model_unavailable` stays masked. The registry of a run with that subagent
 * model rethrows it, so that run fails with it instead of reading a failed call.
 * The tool returns the selected JSON without the delegation tool's 8,000-character clip.
 * An explicit `outputSchema` validates that selected value first; mismatches throw a typed error
 * with a fixed message and code `output_schema_mismatch` that omits validator details and child data.
 * Normal runtime result screening and optional model-context admission still apply. This adapter declares
 * a nested provider but no verified shared spend ledger, so hard-budget parents refuse it before dispatch.
 * Omitted caller annotations still follow the parent's `unannotatedTools` approval policy. Child
 * approval and authorization gates retain their descriptor-backed declarations. Nested calls share
 * a host-owned ancestry boundary: a repeated target or more than the delegation maximum (3) active
 * agent-tool calls fails before mapping or dispatch. Independent calls do not share this limit.
 * No artifact or state write-back is performed by this adapter.
 */
export function createAgentTool<TInput extends JsonObject = JsonObject, TOutput extends JsonValue = JsonValue>(
  options: CreateAgentToolOptions<TInput, TOutput>
): ToolDefinition<TInput, TOutput> {
  const declaredSchema = options.inputSchema;
  validateRequiredOptions(options, declaredSchema); const inputSchema = isParameterMap(declaredSchema) ? jsonSchema(declaredSchema) : declaredSchema;
  // Reject static output contracts before returning a tool. Accessors and proxies are read once per call,
  // inside the masked boundary below; inspecting their declarations here must not invoke getters.
  try {
    for (let holder: object | null = options; holder !== null; holder = Object.getPrototypeOf(holder) as object | null) {
      if (utilTypes.isProxy(holder)) break;
      const descriptor = Object.getOwnPropertyDescriptor(holder, "outputSchema");
      if (descriptor === undefined) continue;
      if (Object.hasOwn(descriptor, "value")) readOutputSchema(options);
      break;
    }
  } catch {
    throw new AgentToolOutputSchemaError();
  }
  const target: AgentToolAncestor = options.app !== undefined
    ? { owner: options.app, agentId: options.agentId }
    : { owner: options.agent, agentId: undefined };
  const deferLoading = checkDeferLoadingValue(ownField(options, "deferLoading"), options.name); // read once, then checked
  const memoryMode = ownField(options, "memoryMode") ?? "thread"; // read once, then checked
  if (!MEMORY_MODES.includes(memoryMode)) {
    throw new TypeError(`createAgentTool ${options.name}: memoryMode must be "invocation", "thread" or "stateless".`);
  }
  const onError = ownField(options, "onError"); // read once, then checked
  if (onError !== undefined && typeof onError !== "function") {
    throw new TypeError(`createAgentTool ${options.name}: onError must be a function.`);
  }
  const threads = new Map<string, Message[]>();
  const tool: ToolDefinition<TInput, TOutput> = {
    name: options.name,
    description: options.description,
    inputSchema,
    ...(deferLoading === undefined ? {} : { deferLoading }),
    annotations: agentToolAnnotations(restrictingField(options, "annotations", "The agent tool options", options.name), options.name),
    async execute(input, context): Promise<TOutput> {
      // Match ToolRegistry's transport view, preserving declared class/base fields and getter receivers.
      // Use a separate target so even frozen inputs are unchanged; nested callId fields remain data.
      const descriptors = Object.getOwnPropertyDescriptors(input as JsonObject);
      delete descriptors.callId;
      const args = new Proxy(Object.create(Object.getPrototypeOf(input), descriptors) as TInput, Object.setPrototypeOf({
        get: (_target: TInput, key: string | symbol) => key === "callId" ? undefined : Reflect.get(input, key, input)
      }, null));
      if (!validateAgainstSchema(args, inputSchema).valid) throw new Error("Agent tool input is invalid.");
      let dispose: (() => void) | undefined;
      let raised: ToolSuspension | undefined;
      let refused: Error | undefined;
      try {
        const controls = childRunControls(context);
        dispose = controls.dispose;
        const signal = controls.signal;
        signal?.throwIfAborted();
        const ancestry = agentToolAncestry.getStore() ?? [];
        if (ancestry.length >= DELEGATE_SOCIETY_MAX_DEPTH || ancestry.some((ancestor) =>
          ancestor.owner === target.owner && ancestor.agentId === target.agentId)) {
          throw new Error(`The agent of tool "${options.name}" was not started: an agent tool cannot call itself again, or go more than ${DELEGATE_SOCIETY_MAX_DEPTH} agent tools deep.`);
        }
        // A call resumed from its delegate's suspension continues the child's pending turn; a bad state fails closed.
        const resumed = memoryMode === "stateless" ? undefined : delegateResumeState(ownField(context, "suspended"), context);
        const suspends = memoryMode !== "stateless" && Object.hasOwn(context, SUSPENSION_JOURNALED) &&
          (context as unknown as Record<symbol, unknown>)[SUSPENSION_JOURNALED] === true;
        const work = async (): Promise<TOutput> => {
          const orgId = restrictingField(context, "orgId", "The agent tool context", options.name);
          const userId = restrictingField(context, "userId", "The agent tool context", options.name);
          const workspaceId = restrictingField(context, "workspaceId", "The agent tool context", options.name);
          const threadId = memoryMode === "thread" ? delegateThreadKey(options.name, [orgId, workspaceId, userId,
            restrictingField(context, "sessionId", "The agent tool context", options.name)]) : undefined;
          // A resumed delegation continues in the child session it suspended in; any other runs in a new one.
          const sessionId = resumed?.sessionId;
          const history = resumed === undefined && threadId !== undefined ? threads.get(threadId) : undefined;
          const mapped = await options.mapInput(args);
          signal?.throwIfAborted();
          if (mapped === undefined) throw new Error(`mapInput of agent tool "${options.name}" returned undefined. Return the text for the agent, such as (input) => input.question.`);
          const childInput: RunInput = {
            input: mapped,
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(history !== undefined ? { history: [...history] } : {}),
            ...(orgId !== undefined ? { orgId } : {}),
            ...(userId !== undefined ? { userId } : {}),
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            ...(signal !== undefined ? { signal } : {}),
            // The parent agent wrote this input, so the child does not read it as the user's reply to its last question.
            metadata: { omegaInputContinuation: "delegation" }
          };
          // The child checkpoints its pending turn before an approval wait unwinds it; that checkpoint is what resumes it.
          let pendingTurn: RuntimePendingToolTurn | undefined, pendingSessionId: string | undefined;
          // The parent run's subagent model: the child runs on it, re-checked by its own runtime before any model call,
          // and passes it on (fixed) so descendants run on the same model.
          const subagentModel = ownField(context, "subagentModel");
          const runHooks: ChildRunHooks = {
            ...nestedStreamHook(context),
            ...(subagentModel !== undefined ? {
              model: subagentModel.effective, subagentModelPolicy: { mode: "fixed" }, subagentModelId: subagentModel.effective
            } satisfies Pick<OmegaAppRunOptions, "model" | "subagentModelPolicy" | "subagentModelId"> : {}),
            ...(suspends ? { onToolApprovalPending: helperCallHook<RuntimeTurnCommittedHandler>((turn, runContext) => {
              pendingTurn = turn;
              pendingSessionId = runContext.sessionId;
            }, context) } satisfies Pick<OmegaAppRunOptions, "onToolApprovalPending"> : {}),
            ...(resumed !== undefined ? { pendingToolTurn: resumed.turn } : {})
          };
          let output: RunOutput;
          try {
            const toolCallId = ownField(context, "toolCallId");
            const observed = toolCallId === undefined ? undefined : agentToolObserver.getStore()?.({ runId: context.runId, toolCallId });
            const observers = observed === undefined ? undefined : pickChildModelObservers(observed);
            const childHooks = { ...runHooks, ...observers };
            const runChild = () => options.app !== undefined
              ? options.app.run(options.agentId, childInput, { maxHandoffs: 0, ...childHooks })
              : runAgent(options.agent, childInput, childRuntimeOptions(options.options, childHooks));
            const dispatch = () => subagentModel !== undefined ? runAsSubagentChild(subagentModel.effective, runChild) : runChild();
            // Descendants use the same observers; a host can attribute all their calls to the tool it dispatched.
            output = await (observers === undefined ? dispatch() : agentToolObserver.run(() => observers, dispatch));
          } catch (error) {
            // The child has no provider for the parent's subagent model, refused before any child model call: the parent
            // run fails with model_unknown.
            refused = subagentModel === undefined ? undefined : subagentModelRefusal(error, subagentModel, options.app !== undefined);
            if (refused !== undefined) throw refused;
            const turn = pendingTurn, childSessionId = pendingSessionId;
            // Cancellation is never a wait; only a checkpointed child turn can be resumed.
            if (turn === undefined || childSessionId === undefined || signal?.aborted === true) throw error;
            raised = new ToolSuspension({
              protocol: DELEGATE_SUSPENSION_PROTOCOL, sessionId: childSessionId,
              pendingToolTurn: JSON.parse(JSON.stringify({ index: turn.index, messages: turn.messages })) as JsonObject, ...pausedCalls(turn)
            }, error instanceof Error ? error : new Error(FAILURE));
            throw raised;
          }
          signal?.throwIfAborted();
          const unfinished = output.decline !== undefined ? "the model declined"
            : output.outputTruncation !== undefined ? "the answer was cut off"
            : output.handoff !== undefined ? "it handed off to another agent"
            : output.guardrails?.some((outcome) => outcome.action === "blocked") ? "a guardrail blocked it"
            : output.reliabilitySignals?.some((outcome) => outcome.disposition === "fail_fast") ? "a reliability check stopped it"
            : output.contextRot?.some((outcome) => outcome.disposition !== "continue_logged") ? "a context check stopped it"
            : undefined;
          if (unfinished !== undefined) throw new Error(`The agent of tool "${options.name}" gave no complete answer: ${unfinished}.`);
          const selected = await options.selectOutput(output);
          signal?.throwIfAborted();
          let outputSchema: JsonObject | undefined;
          try {
            outputSchema = readOutputSchema(options);
          } catch {
            throw OUTPUT_SCHEMA_UNSUPPORTED;
          }
          if (outputSchema !== undefined && !validateAgainstSchema(selected, outputSchema).valid) throw OUTPUT_SCHEMA_MISMATCH;
          if (threadId !== undefined) rememberDelegation(threads, threadId, mapped, output.content);
          return selected;
        };
        return await agentToolAncestry.run([...ancestry, target], () => promiseWithAbort(work(), signal, () => new Error(FAILURE)));
      } catch (error) {
        // Only this call's own suspension passes through unmasked; it carries the child's error as its reason.
        if (raised !== undefined && error === raised) throw error;
        if (onError !== undefined) {
          const toolCallId = ownField(context, "toolCallId");
          reportFailure(onError, error === OUTPUT_SCHEMA_MISMATCH ? new AgentToolOutputValidationError()
            : error === OUTPUT_SCHEMA_UNSUPPORTED ? new AgentToolOutputSchemaError() : error,
          { toolName: options.name, runId: context.runId, ...(toolCallId === undefined ? {} : { toolCallId }) });
        }
        if (refused !== undefined && error === refused) throw error;
        if (error === OUTPUT_SCHEMA_MISMATCH) throw new AgentToolOutputValidationError();
        if (error === OUTPUT_SCHEMA_UNSUPPORTED) throw new AgentToolOutputSchemaError();
        throw new Error(FAILURE);
      } finally {
        dispose?.();
      }
    }
  };
  return memoryMode === "stateless" ? tool : helperTool(suspendableTool(tool));
}

/** The host's function cannot change the call: what it throws or rejects with is dropped. */
function reportFailure(onError: NonNullable<CreateAgentToolOptions["onError"]>, error: unknown, call: Parameters<NonNullable<CreateAgentToolOptions["onError"]>>[1]): void {
  try {
    void Promise.resolve(onError(error, call)).catch(() => undefined);
  } catch { /* the call fails the same way without the report */ }
}

function validateRequiredOptions<TInput extends JsonObject, TOutput extends JsonValue>(
  options: CreateAgentToolOptions<TInput, TOutput>, inputSchema: unknown
): void {
  const invalid = (problem: string): never => { throw new TypeError(`Invalid options for agent tool "${options.name}": ${problem}.`); };
  if (options.app === undefined && options.agent === undefined) invalid("provide either agent or app");
  if (options.app !== undefined && options.agent !== undefined) invalid("provide either agent or app, not both");
  const form = options.app === undefined ? "{ agent }" : "{ app, agentId }";
  if (options.app !== undefined) {
    const { app, agentId } = options;
    if (app === null || typeof app.run !== "function") invalid("app must be an Omega app");
    if (typeof agentId !== "string" || agentId.length === 0) invalid("the { app, agentId } form requires agentId");
  } else if (options.agent === null || typeof options.agent !== "object") {
    invalid("agent must be an agent definition");
  }
  if (inputSchema === null || typeof inputSchema !== "object" || Array.isArray(inputSchema)) {
    invalid(`the ${form} form requires inputSchema to be a JSON Schema object`);
  }
  if (typeof options.mapInput !== "function") invalid(`the ${form} form requires mapInput`);
  if (typeof options.selectOutput !== "function") invalid(`the ${form} form requires selectOutput`);
}

/**
 * Build a fresh setup refusal without forwarding the child's hint, configured models or reason. Forward a
 * descendant's previously marked refusal of the same model. Leave other child failures masked.
 */
function subagentModelRefusal(error: unknown, selection: SubagentModelSelection, appTarget: boolean): Error | undefined {
  const model = selection.effective;
  if (isSubagentModelRefusal(error, model)) return error as Error;
  if (error instanceof OmegaModelSelectionError && coreRefusalKind(error) === "setup" && error.model === model &&
      error.code === "model_unknown") {
    const registration = appTarget ? "the app passed to createAgentTool({ app, agentId }) does not register"
      : "createAgentTool options.providers do not register";
    const inherit = selection.policy !== "inherit" ? "" : appTarget
      ? " Under inherit, the child runs on the parent's model, so the child app must register it too."
      : " Under inherit, the child runs on the parent's model, so the tool's providers must register it too.";
    const hint = `The agent tool's child run has no provider for this subagent model: ${registration} "${model}"; registering it only on the parent app is not enough.${inherit}`;
    return markCoreRefusal(markSubagentModelRefusal(new OmegaModelSelectionError("model_unknown", model, hint), {
      model, registration: appTarget ? "child-app" : "tool-providers"
    }), "setup");
  }
  return undefined;
}

/** The key of one parent thread's delegate history: a digest, so the map never holds the parent's own ids. */
function delegateThreadKey(name: string, identity: readonly (string | undefined)[]): string {
  // Length-prefixed parts, not JSON: a polluted Object.prototype.toJSON cannot fold two threads into one key.
  const hash = createHash("sha256");
  for (const part of [name, ...identity]) hash.update(part === undefined ? "-;" : `${part.length}:${part};`);
  return hash.digest("hex");
}

/** Appends one delegation to its thread, keeping the last exchanges and the most recently used threads. */
function rememberDelegation(threads: Map<string, Message[]>, threadId: string, input: RunInput["input"], answer: RunOutput["content"]): void {
  const prior = threads.get(threadId) ?? [];
  threads.delete(threadId);
  const exchange: Message[] = [
    { role: "user", content: typeof input === "string" ? input : [...input], metadata: { delegationThread: true } },
    { role: "assistant", content: typeof answer === "string" ? answer : [...answer], metadata: { delegationThread: true } }
  ];
  threads.set(threadId, [...prior, ...exchange].slice(-2 * THREAD_MAX_EXCHANGES));
  for (const oldest of threads.keys()) {
    if (threads.size <= THREAD_MAX_THREADS) break;
    threads.delete(oldest);
  }
}

/** The state a delegate's ToolSuspension journaled, checked before it resumes anything. */
function delegateResumeState(value: unknown, context: object): { readonly sessionId: string; readonly turn: RuntimePendingToolTurn } | undefined {
  if (value === undefined) return undefined;
  const state = value !== null && typeof value === "object" ? value as JsonObject : undefined;
  const turn = state?.pendingToolTurn;
  const index = turn !== null && typeof turn === "object" && !Array.isArray(turn) ? turn.index : undefined;
  const messages = turn !== null && typeof turn === "object" && !Array.isArray(turn) ? turn.messages : undefined;
  const sessionId = state === undefined ? undefined : ownField(state, "sessionId"); // own only: never Object.prototype's
  if (state?.protocol !== DELEGATE_SUSPENSION_PROTOCOL || typeof sessionId !== "string" || sessionId === "" ||
      typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || !Array.isArray(messages) || messages.length === 0) {
    throw new Error(FAILURE);
  }
  // The first run of a delegation names no session (the id is made for it), a resumed one names it.
  return { sessionId, turn: resumeTurnCalls({ index, messages: messages as unknown as Message[] }, ownField(state, "calls"), true, context) };
}

/** No restriction is silently omitted; the caller masks every descriptor/schema exception. */
function readOutputSchema(options: object): JsonObject | undefined {
  const schema = restrictingField(options, "outputSchema", "The agent tool options");
  return schema === undefined ? undefined : supportedAgentToolOutputSchema(schema);
}

/** Snapshot annotation fields with the same descriptor reads as the runtime, including original getter receivers. */
function agentToolAnnotations(source: ToolAnnotations | undefined, name: string): ToolAnnotations {
  const copy = Object.create(null) as ToolAnnotations;
  if (source != null) {
    const fields = ["title", "readOnly", "destructive", "idempotent", "openWorld", "risk", "dataClasses", "auth",
      "approval", "permissions", "evidence", "provenance", "resultMedia", "resultMediaRetention", "repeatPolicy", "idempotencyKeyArgument",
      "timeoutMs", "outputSchema", "metadata"] as const satisfies readonly (keyof ToolAnnotations)[];
    const enumerable = Reflect.ownKeys(source).filter((key) => Object.getOwnPropertyDescriptor(source, key)?.enumerable);
    for (const key of new Set<string | symbol>([...fields, ...enumerable])) {
      if (key === UNANNOTATED) continue;
      const value = restrictingField(source, key, "The tool's annotations object", name);
      if (value !== undefined || enumerable.includes(key)) Object.defineProperty(copy, key, {
        value, enumerable: true, configurable: true, writable: true
      });
    }
  }
  Object.defineProperty(copy, "metadata", { enumerable: true, value: {
    ...copy.metadata,
    [OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY]: true,
    [OMEGA_UNPINNED_MEMBER_MODEL_METADATA_KEY]: true,
    // Caller annotations cannot verify that every model path in an arbitrary child shares a ledger.
    [OMEGA_SPEND_LEDGER_ID_METADATA_KEY]: null
  } });
  if (source == null) Object.defineProperty(copy, UNANNOTATED, { value: true });
  return copy;
}

function pickChildModelObservers(source: ChildModelObservers): ChildModelObservers {
  const ownObserver = <K extends keyof ChildModelObservers>(key: K): ChildModelObservers[K] | undefined => {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined) return undefined;
    const value: unknown = Object.hasOwn(descriptor, "value") ? descriptor.value : descriptor.get && Reflect.apply(descriptor.get, source, []);
    return typeof value === "function" ? value as ChildModelObservers[K] : undefined;
  };
  const onModelStreamEvent = ownObserver("onModelStreamEvent");
  const onModelResponse = ownObserver("onModelResponse");
  return {
    ...(onModelStreamEvent === undefined ? {} : { onModelStreamEvent }),
    ...(onModelResponse === undefined ? {} : { onModelResponse })
  };
}

type ChildRunHooks = ChildModelObservers & Pick<OmegaAppRunOptions,
  "onToolApprovalPending" | "pendingToolTurn" | "model" | "subagentModelPolicy" | "subagentModelId" | "onModelStreamEvent">;

/** A spread alone would drop class/base approval and authorization gates before runAgent can read them. */
function childRuntimeOptions(
  source: Omit<RunAgentOptions, "run"> | undefined,
  runHooks: ChildRunHooks
): RunAgentOptions {
  const copy: RunAgentOptions = { ...source };
  if (source !== undefined) {
    carryRuntimeGateOptions(source, copy);
    Object.defineProperty(copy, "providerFromModel", { enumerable: true, configurable: true, value:
      restrictingField(source, "providerFromModel", "The runAgent options") });
  }
  return { ...copy, run: { maxHandoffs: 0, ...runHooks } };
}

/** RunInput has no deadline field: enforce the caller's absolute deadline through the child signal. */
function childRunControls(context: ToolExecutionContext): { signal: AbortSignal | undefined; dispose: () => void } {
  const deadline = context.deadlineAtMs;
  if (deadline === undefined) return { signal: context.signal, dispose: () => undefined };
  if (!Number.isFinite(deadline)) throw new Error(FAILURE);
  const controller = new AbortController();
  const signal = context.signal === undefined ? controller.signal : AbortSignal.any([context.signal, controller.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = (): void => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) controller.abort(new Error("The run reached its time limit before the agent answered."));
    else {
      // Recheck long deadlines instead of overflowing Node's signed 32-bit timer delay.
      timer = setTimeout(check, Math.min(Math.ceil(remaining), 2_147_483_647));
      timer.unref?.();
    }
  };
  if (!signal.aborted) check();
  return { signal, dispose: () => { clearTimeout(timer); } };
}

/** When the calling run listens to model-stream events, the child's events reach it tagged with this tool call's namespace segment. */
function nestedStreamHook(context: ToolExecutionContext): Pick<OmegaAppRunOptions, "onModelStreamEvent"> {
  const forward = currentModelStreamForward();
  if (forward === undefined) return {};
  const segment = `tool:${context.toolCallId ?? ""}`;
  return {
    onModelStreamEvent: (event, ctx) => forward(event, { segment, turn: ctx.turn, model: ctx.model, ...(ctx.ns !== undefined && ctx.ns.length > 0 ? { ns: ctx.ns } : {}) })
  };
}

// Declared last so the line numbers above stay put.
import { helperCallHook, helperTool, resumeTurnCalls, savedTurnCalls } from "./paused-turn-calls.js";

/** What the calls of the child's pending turn did, saved beside it: a resumed child does no finished call again. */
function pausedCalls(turn: RuntimePendingToolTurn): { readonly calls?: JsonObject[] } {
  const calls = savedTurnCalls(turn);
  return calls === undefined ? {} : { calls };
}
