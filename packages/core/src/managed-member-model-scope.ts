import { AsyncLocalStorage } from "node:async_hooks";
import type { ManagedNestedAgentRunInput, ManagedNestedAgentRuntime } from "./harness-os/managed/agent-loop/nested-runtime.js";
import type { SocietyRuntimeOptions } from "./society-runtime.js";
import { OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY } from "./spend-budget.js";
import { isOrUndetermined, toolMetadataField } from "./tool-annotation-reads.js";
import type { ModelProvider, ToolDefinition } from "./types.js";

type SocietyWorker = NonNullable<SocietyRuntimeOptions["workerExecutor"]>;

/**
 * Static tool capability: `true` means a child model call can run outside the managed society member route.
 * Tools made with `createAgentTool` carry this marker even when an SDK run selects a fixed subagent model, because
 * that selection does not use the managed route. Managed tasks with a fixed or allowed-list subagent policy refuse
 * tools with this marker set to `true`.
 */
export const OMEGA_UNPINNED_MEMBER_MODEL_METADATA_KEY = "omegaUnpinnedMemberModel" as const;

/** Identity of a single managed drive's member pin, distinct from an individual member call. */
export interface ManagedMemberTaskPin {
  /** Configured pin identity for durable work, stable across managed drives; absent when members inherit. */
  readonly durableIdentity?: readonly [policy: "fixed" | "allowed-list", providerId: string, modelId: string];
  runRoot<T>(operation: () => T): T;
  runMember<T>(memberId: string, operation: () => T): T;
}

interface ManagedMemberModelScope {
  readonly provider: ModelProvider;
  readonly taskPin?: ManagedMemberTaskPin;
  run<T>(memberId: string, operation: () => T): T;
}

// Root tools receive a model provider for their orchestration calls. Society addressees can use
// its separate managed member route without running a tool-capable subtask executor for a reply.
const scopes = new WeakMap<ModelProvider, ManagedMemberModelScope>();

export function bindManagedMemberModelScope(provider: ModelProvider, scope: ManagedMemberModelScope): void {
  scopes.set(provider, scope);
}

export function managedMemberModelScopeOf(provider: ModelProvider | undefined): ManagedMemberModelScope | undefined {
  return provider === undefined ? undefined : scopes.get(provider);
}

const taskPins = new AsyncLocalStorage<ManagedMemberTaskPin>();
const nestedWorkerPins = new WeakMap<SocietyWorker, ManagedMemberTaskPin>();
const nestedRuntimes = new WeakMap<ManagedNestedAgentRuntime, {
  readonly pin: ManagedMemberTaskPin;
  readonly run: ManagedNestedAgentRuntime["run"];
}>();

/** Applies the society admission guard to managed tool execution. */
export function runWithManagedMemberTaskPin<T>(pin: ManagedMemberTaskPin, operation: () => T): T {
  return taskPins.run(pin, operation);
}

/** Associates a managed nested scheduler with the drive that issued it. */
export function bindManagedSocietyNestedRuntime(runtime: ManagedNestedAgentRuntime, pin: ManagedMemberTaskPin): void {
  nestedRuntimes.set(runtime, { pin, run: runtime.run.bind(runtime) });
}

/**
 * Creates a society worker whose artifact comes from a managed nested run. `prepare` supplies the
 * nested run input from the lane and its context; the adapter dispatches the run and reads its result.
 * For a fixed or allowed-list task, pass the nested runtime supplied to that drive's `buildTools`.
 * The input preparer is trusted host code. Use the provided model capability for any preparation calls.
 */
export function createManagedSocietyWorker(
  runtime: ManagedNestedAgentRuntime,
  prepare: (lane: Parameters<SocietyWorker>[0]) => ManagedNestedAgentRunInput | Promise<ManagedNestedAgentRunInput>
): SocietyWorker {
  const binding = nestedRuntimes.get(runtime);
  const run = binding?.run ?? runtime.run.bind(runtime);
  const worker: SocietyWorker = async (lane) => {
    const input = await prepare(lane);
    const signal = lane.signal === undefined ? input.signal
      : input.signal === undefined ? lane.signal : AbortSignal.any([lane.signal, input.signal]);
    const output = await run({ ...input, ...(signal !== undefined ? { signal } : {}) });
    return typeof output.content === "string" ? output.content : JSON.stringify(output.content);
  };
  if (binding !== undefined) nestedWorkerPins.set(worker, binding.pin);
  return worker;
}

/** A society requested a worker or tool outside the current managed task's member route. */
export class ManagedSocietyMemberModelDenied extends Error {
  readonly code = "subagent_model_not_allowed";

  constructor(route: "provider" | "executor" | { readonly toolName: string }) {
    super(typeof route === "object"
      ? `Society member tool ${route.toolName} can dispatch outside the task's subagent model route.`
      : route === "executor"
        ? "Society workerExecutor cannot prove the task's subagent model route; use createManagedSocietyWorker with the managed nested runtime."
        : "Society workerProvider is outside the task's subagent model route; use the provider supplied to buildTools.");
    this.name = "ManagedSocietyMemberModelDenied";
  }
}

/** Looks up the member pin for the current managed tool execution, if any. */
export function currentManagedMemberTaskPin(): ManagedMemberTaskPin | undefined {
  return taskPins.getStore();
}

/** Checks the worker identity against the managed scheduler for this drive. */
export function isManagedSocietyWorkerFor(worker: SocietyWorker, pin: ManagedMemberTaskPin): boolean {
  return nestedWorkerPins.get(worker) === pin;
}

/** Refuses unbound member capabilities before any society work is dispatched. */
export function assertManagedSocietyMemberRoute(
  pin: ManagedMemberTaskPin,
  options: Pick<SocietyRuntimeOptions, "workerProvider" | "workerExecutor" | "memberTools"> | undefined
): void {
  const { workerProvider, workerExecutor, memberTools } = options ?? {};
  if (workerExecutor !== undefined && !isManagedSocietyWorkerFor(workerExecutor, pin)) {
    throw new ManagedSocietyMemberModelDenied("executor");
  }
  if (workerProvider !== undefined && managedMemberModelScopeOf(workerProvider)?.taskPin !== pin) {
    throw new ManagedSocietyMemberModelDenied("provider");
  }
  if (Array.isArray(memberTools)) assertManagedSocietyMemberTools(memberTools);
}

/** Refuses tools that declare a nested model but do not attest to member routing. */
export function assertManagedSocietyMemberTools(tools: readonly ToolDefinition[]): void {
  for (const tool of tools) {
    const unpinned = toolMetadataField(tool, OMEGA_UNPINNED_MEMBER_MODEL_METADATA_KEY);
    if (isOrUndetermined(unpinned, true) || (unpinned !== false &&
      isOrUndetermined(toolMetadataField(tool, OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY), true))) {
      throw new ManagedSocietyMemberModelDenied({ toolName: tool.name });
    }
  }
}
