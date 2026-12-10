import type { JsonValue } from "./types.js";

export const TASK_LIFECYCLE_CONTRACT_VERSION = "omega-task-lifecycle/v1" as const;
export const ORGAN_HOOK_CONTRACT_VERSION = "omega-organ-hook/v1" as const;
export const FAN_OUT_POLICY_CONTRACT_VERSION = "omega-task-fan-out-policy/v1" as const;

/** `complete` is terminal and fires exactly once per tree on its root, whether the tree verified or failed. */
export const TASK_LIFECYCLE_POINTS = [
  "pre-solve",
  "post-solve",
  "certify",
  "verdict",
  "decompose",
  "complete",
] as const;

export type TaskLifecyclePoint = (typeof TASK_LIFECYCLE_POINTS)[number];
export type OrganHookMode = "observe" | "advise" | "gate";

/** Identity used to prove that a verdict gate is not downstream of its own producer. */
export interface ProducerIdentity {
  /** The producer's own id. Must be non-empty. */
  readonly id: string;
  /** Ids the producer derives from. Two identities overlap when they share the id or any lineage entry. */
  readonly lineage: readonly string[];
}

/** Immutable copy of a live task node. Hooks never receive the mutable TaskNode instance. */
export interface TaskLifecycleNode {
  readonly id: string;
  readonly goal: string;
  readonly parentId?: string;
  readonly depth: number;
  readonly assignee?: string;
  readonly status: "pending" | "solving" | "decomposed" | "verified" | "abandoned" | "pruned";
  readonly attempts: number;
  readonly output?: JsonValue;
  readonly evidence?: string;
  readonly certificateKind?: "execute" | "anchor" | "formal" | "none";
  readonly childIds: readonly string[];
  readonly recalled?: boolean;
  readonly producer?: ProducerIdentity;
  readonly fanOut?: FanOutChildMetadata;
}

export interface TaskLifecycleTree {
  readonly id: string;
  readonly rootNodeId: string;
  readonly nodes: readonly TaskLifecycleNode[];
}

export interface TaskLifecycleCertificate {
  readonly verdict: "pass" | "fail" | "insufficient";
  readonly evidence: string;
  readonly certificateKind: "execute" | "anchor" | "formal" | "none";
}

export interface OrganHookContext {
  readonly version: typeof TASK_LIFECYCLE_CONTRACT_VERSION;
  readonly runId: string;
  readonly point: TaskLifecyclePoint;
  readonly node: TaskLifecycleNode;
  readonly tree: TaskLifecycleTree;
  readonly certificate?: TaskLifecycleCertificate;
}

export interface OrganEvidenceEffect {
  readonly kind: "evidence";
  readonly evidence: string;
}

export interface OrganAdviceEffect {
  readonly kind: "advice";
  readonly message: string;
}

export interface OrganGateEffect {
  readonly kind: "gate";
  readonly decision: "allow" | "deny";
  readonly evidence: string;
}

export type OrganHookEffect = OrganEvidenceEffect | OrganAdviceEffect | OrganGateEffect;

export interface OrganHookResult<Effect extends OrganHookEffect = OrganHookEffect> {
  readonly effects: readonly Effect[];
}

export interface OrganHookBudget {
  /** Maximum activated invocations for this component during one tree run. */
  readonly maxInvocations?: number;
  /** Maximum wall-clock duration of one invocation. */
  readonly timeoutMs?: number;
  /** Absolute epoch-millisecond deadline after which the hook is skipped. */
  readonly deadlineAt?: number;
}

interface OrganHookBase {
  /** Always `ORGAN_HOOK_CONTRACT_VERSION` (`"omega-organ-hook/v1"`); any other value is rejected. */
  readonly version: typeof ORGAN_HOOK_CONTRACT_VERSION;
  /** The organ's id, non-empty and unique among a runner's hooks; events name it as `organId`. */
  readonly id: string;
  /** The lifecycle points the hook runs at; at least one. A `gate` hook may only use `certify` and `verdict`. */
  readonly points: readonly TaskLifecyclePoint[];
  /** Who made the hook. A gate whose producer lineage overlaps the node's producer is skipped and denies, so a check cannot vouch for its own producer. */
  readonly producer: ProducerIdentity;
  /** Invocation, deadline and timeout limits. A gate skipped or failed by its budget denies. Default: no limits. */
  readonly budget?: OrganHookBudget;
}

export interface ObserveOrganHook extends OrganHookBase {
  readonly mode: "observe";
  readonly invoke: (context: OrganHookContext) =>
    | OrganHookResult<OrganEvidenceEffect>
    | void
    | Promise<OrganHookResult<OrganEvidenceEffect> | void>;
}

export interface AdviseOrganHook extends OrganHookBase {
  readonly mode: "advise";
  readonly invoke: (context: OrganHookContext) =>
    | OrganHookResult<OrganEvidenceEffect | OrganAdviceEffect>
    | void
    | Promise<OrganHookResult<OrganEvidenceEffect | OrganAdviceEffect> | void>;
}

export interface GateOrganHook extends OrganHookBase {
  readonly mode: "gate";
  readonly invoke: (context: OrganHookContext) =>
    | OrganHookResult<OrganEvidenceEffect | OrganGateEffect>
    | Promise<OrganHookResult<OrganEvidenceEffect | OrganGateEffect>>;
}

export type OrganHook = ObserveOrganHook | AdviseOrganHook | GateOrganHook;
export type OrganHookEventKind = "activated" | "completed" | "skipped" | "failed";
export type OrganHookBudgetReason = "invocation-budget-exhausted" | "deadline-exceeded" | "timeout";

export interface OrganHookEvent {
  readonly version: typeof TASK_LIFECYCLE_CONTRACT_VERSION;
  readonly kind: OrganHookEventKind;
  readonly runId: string;
  readonly sequence: number;
  readonly organId: string;
  readonly mode: OrganHookMode;
  readonly treeId: string;
  readonly rootNodeId: string;
  readonly nodeId: string;
  readonly nodeGoal: string;
  readonly point: TaskLifecyclePoint;
  readonly durationMs: number;
  readonly reason?: string;
  readonly budgetReason?: OrganHookBudgetReason;
  readonly evidence?: string;
  readonly effects?: readonly OrganHookEffect[];
}

/** One call of `TaskLifecycleRunner.invoke`: a lifecycle point reached by one node. Hooks receive a frozen deep copy. */
export interface TaskLifecycleInvocation {
  /** The point reached. Only hooks that list it run. */
  readonly point: TaskLifecyclePoint;
  /** The node that reached it. */
  readonly node: TaskLifecycleNode;
  /** The whole tree at that moment. */
  readonly tree: TaskLifecycleTree;
  /** The certifier's result, at `certify` and `verdict`. */
  readonly certificate?: TaskLifecycleCertificate;
}

export interface TaskLifecycleInvocationResult {
  readonly allowed: boolean;
  readonly advice: readonly string[];
  readonly evidence: readonly string[];
  readonly effects: readonly OrganHookEffect[];
}

export interface TaskLifecycleRunner {
  readonly events: readonly OrganHookEvent[];
  invoke(input: TaskLifecycleInvocation): Promise<TaskLifecycleInvocationResult>;
}

/** Options for `createTaskLifecycleRunner`. */
export interface TaskLifecycleRunnerOptions {
  /** The tree run's id, passed to every hook and stamped on every event. */
  readonly runId: string;
  /** The component hooks, run in this order at each point they select. An invalid hook or a duplicate id throws a `TypeError` at creation. */
  readonly hooks: readonly OrganHook[];
  /** Called with each hook event (activated, completed, skipped, failed) as it happens. An exception it throws is ignored. */
  readonly onEvent?: (event: OrganHookEvent) => void;
  /** The clock for hook deadlines and durations, in epoch milliseconds. Default: `Date.now`. */
  readonly now?: () => number;
}

const GATE_POINTS = new Set<TaskLifecyclePoint>(["certify", "verdict"]);

/**
 * Returns all static contract violations. An empty result is valid.
 *
 * Every field is read defensively: hooks often arrive untyped (plain JS, config, deserialized), and a
 * malformed hook must be reported as a named violation, never crash on a property read.
 */
export function validateOrganHook(hook: OrganHook): readonly string[] {
  if (hook === null || typeof hook !== "object") return ["organ hook must be an object"];
  const candidate = hook as unknown as Partial<Record<keyof OrganHookBase | "mode" | "invoke", unknown>>;
  const errors: string[] = [];
  if (candidate.version !== ORGAN_HOOK_CONTRACT_VERSION) errors.push(`unsupported organ hook version: ${String(candidate.version)}`);
  if (typeof candidate.id !== "string") errors.push("organ id must be a string");
  else if (candidate.id.trim().length === 0) errors.push("organ id must be non-empty");
  const mode = candidate.mode;
  if (mode !== "observe" && mode !== "advise" && mode !== "gate") {
    errors.push(`organ mode must be one of observe, advise, gate, got: ${String(mode)}`);
  }
  if (!Array.isArray(candidate.points)) {
    errors.push(`organ points must be an array of lifecycle points (${TASK_LIFECYCLE_POINTS.join(", ")})`);
  } else {
    const points = candidate.points as readonly unknown[];
    if (points.length === 0) errors.push("organ must select at least one lifecycle point");
    const unknownPoints = points.filter((point) => !TASK_LIFECYCLE_POINTS.includes(point as TaskLifecyclePoint));
    if (unknownPoints.length > 0) errors.push(`unknown lifecycle points: ${unknownPoints.map(String).join(", ")}`);
    if (mode === "gate") {
      const illegal = points.filter((point) => !GATE_POINTS.has(point as TaskLifecyclePoint));
      if (illegal.length > 0) errors.push(`gate hooks are only legal at certify/verdict, got: ${illegal.map(String).join(", ")}`);
    }
  }
  const producer = candidate.producer as { readonly id?: unknown; readonly lineage?: unknown } | null | undefined;
  if (
    producer === null || typeof producer !== "object" || typeof producer.id !== "string" ||
    !Array.isArray(producer.lineage) || !(producer.lineage as readonly unknown[]).every((part) => typeof part === "string")
  ) {
    errors.push("organ producer must be an object { id: string, lineage: string[] }");
  } else if (producer.id.trim().length === 0) {
    errors.push("organ producer id must be non-empty");
  }
  if (typeof candidate.invoke !== "function") errors.push("organ invoke must be a function");
  const budget = candidate.budget;
  if (budget !== undefined && (budget === null || typeof budget !== "object")) {
    errors.push("hook budget must be an object");
    return errors;
  }
  const { maxInvocations, timeoutMs, deadlineAt } = (budget ?? {}) as OrganHookBudget;
  if (maxInvocations !== undefined && (!Number.isInteger(maxInvocations) || maxInvocations < 0)) {
    errors.push("hook maxInvocations must be a non-negative integer");
  }
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
    errors.push("hook timeoutMs must be a non-negative finite number");
  }
  if (deadlineAt !== undefined && !Number.isFinite(deadlineAt)) errors.push("hook deadlineAt must be finite");
  return errors;
}

/** True when two identities share an id or any lineage member. */
export function producerLineagesOverlap(left: ProducerIdentity, right: ProducerIdentity): boolean {
  const lineage = new Set([left.id, ...left.lineage].map((part) => part.trim()).filter(Boolean));
  return [right.id, ...right.lineage].some((part) => lineage.has(part.trim()));
}

/**
 * Stateful invocation/audit wrapper for one tree run. Hook failures become evidence; only gate failures deny,
 * and static gate placement errors are rejected before any hook can run.
 */
export function createTaskLifecycleRunner(options: TaskLifecycleRunnerOptions): TaskLifecycleRunner {
  const hookIds = new Set<string>();
  for (const hook of options.hooks) {
    const errors = validateOrganHook(hook);
    if (errors.length > 0) {
      throw new TypeError(`invalid organ hook "${String((hook as { readonly id?: unknown } | null)?.id)}": ${errors.join("; ")}`);
    }
    if (hookIds.has(hook.id)) throw new TypeError(`duplicate organ hook id: "${hook.id}"`);
    hookIds.add(hook.id);
  }

  const now = options.now ?? Date.now;
  const events: OrganHookEvent[] = [];
  const invocationCounts = new Map<string, number>();
  let sequence = 0;

  const emit = (event: Omit<OrganHookEvent, "version" | "sequence">): void => {
    const complete: OrganHookEvent = {
      version: TASK_LIFECYCLE_CONTRACT_VERSION,
      sequence: ++sequence,
      ...event,
    };
    events.push(complete);
    try {
      options.onEvent?.(complete);
    } catch {
      // Audit sinks are observational and cannot alter tree control flow.
    }
  };

  const terminal = (
    hook: OrganHook,
    input: TaskLifecycleInvocation,
    kind: Exclude<OrganHookEventKind, "activated">,
    durationMs: number,
    detail: {
      readonly reason?: string;
      readonly budgetReason?: OrganHookBudgetReason;
      readonly evidence?: string;
      readonly effects?: readonly OrganHookEffect[];
    } = {},
  ): void => emit({
    kind,
    runId: options.runId,
    organId: hook.id,
    mode: hook.mode,
    treeId: input.tree.id,
    rootNodeId: input.tree.rootNodeId,
    nodeId: input.node.id,
    nodeGoal: input.node.goal,
    point: input.point,
    durationMs,
    ...detail,
  });

  return {
    events,
    async invoke(caller): Promise<TaskLifecycleInvocationResult> {
      // One deep, frozen copy per invocation: no hook can mutate the caller's node/tree, nor what a
      // later hook in this invocation reads ("hooks never receive the mutable TaskNode instance").
      const input = snapshotInvocation(caller);
      let allowed = true;
      const advice: string[] = [];
      const evidence: string[] = [];
      const allEffects: OrganHookEffect[] = [];

      for (const hook of options.hooks) {
        if (!hook.points.includes(input.point)) continue;

        const count = invocationCounts.get(hook.id) ?? 0;
        if (hook.budget?.maxInvocations !== undefined && count >= hook.budget.maxInvocations) {
          const message = `hook invocation budget exhausted at ${count}/${hook.budget.maxInvocations}`;
          terminal(hook, input, "skipped", 0, {
            reason: message,
            budgetReason: "invocation-budget-exhausted",
            evidence: message,
          });
          evidence.push(message);
          if (hook.mode === "gate") allowed = false;
          continue;
        }
        if (hook.budget?.deadlineAt !== undefined && now() >= hook.budget.deadlineAt) {
          const message = `hook deadline exceeded at ${hook.budget.deadlineAt}`;
          terminal(hook, input, "skipped", 0, {
            reason: message,
            budgetReason: "deadline-exceeded",
            evidence: message,
          });
          evidence.push(message);
          if (hook.mode === "gate") allowed = false;
          continue;
        }
        if (hook.mode === "gate" && input.node.producer !== undefined && producerLineagesOverlap(hook.producer, input.node.producer)) {
          const message = `gate producer lineage overlaps node producer "${input.node.producer.id}"`;
          terminal(hook, input, "skipped", 0, {
            reason: "producer-lineage-conflict",
            evidence: message,
          });
          evidence.push(message);
          allowed = false;
          continue;
        }

        invocationCounts.set(hook.id, count + 1);
        const startedAt = now();
        emit({
          kind: "activated",
          runId: options.runId,
          organId: hook.id,
          mode: hook.mode,
          treeId: input.tree.id,
          rootNodeId: input.tree.rootNodeId,
          nodeId: input.node.id,
          nodeGoal: input.node.goal,
          point: input.point,
          durationMs: 0,
        });

        try {
          const context: OrganHookContext = Object.freeze({
            version: TASK_LIFECYCLE_CONTRACT_VERSION,
            runId: options.runId,
            point: input.point,
            node: input.node,
            tree: input.tree,
            ...(input.certificate !== undefined ? { certificate: input.certificate } : {}),
          });
          const result = await invokeWithTimeout(hook, context);
          const effects = normalizeEffects(hook, result);
          const durationMs = Math.max(0, now() - startedAt);
          allEffects.push(...effects);
          for (const effect of effects) {
            if (effect.kind === "advice") advice.push(effect.message);
            if (effect.kind === "evidence") evidence.push(effect.evidence);
            if (effect.kind === "gate") {
              evidence.push(effect.evidence);
              if (effect.decision === "deny") allowed = false;
            }
          }
          terminal(hook, input, "completed", durationMs, {
            effects,
            ...(effects.length > 0 ? { evidence: evidenceOfEffects(effects) } : {}),
          });
        } catch (error) {
          const durationMs = Math.max(0, now() - startedAt);
          const timeout = error instanceof HookTimeoutError;
          const message = errorMessage(error);
          evidence.push(message);
          terminal(hook, input, "failed", durationMs, {
            reason: timeout ? "timeout" : "hook-failure",
            ...(timeout ? { budgetReason: "timeout" as const } : {}),
            evidence: message,
          });
          if (hook.mode === "gate") allowed = false;
        }
      }

      return { allowed, advice, evidence, effects: allEffects };
    },
  };
}

/** Deep-copies and freezes the invocation, mirroring verified-task-tree's `snapshotTaskNode`. */
function snapshotInvocation(input: TaskLifecycleInvocation): TaskLifecycleInvocation {
  const certificate = input.certificate;
  return Object.freeze({
    point: input.point,
    node: snapshotLifecycleNode(input.node),
    tree: Object.freeze({
      id: input.tree.id,
      rootNodeId: input.tree.rootNodeId,
      nodes: Object.freeze(Array.isArray(input.tree.nodes) ? input.tree.nodes.map(snapshotLifecycleNode) : []),
    }),
    ...(certificate !== undefined ? {
      certificate: Object.freeze({
        verdict: certificate.verdict,
        evidence: certificate.evidence,
        certificateKind: certificate.certificateKind,
      }),
    } : {}),
  });
}

function snapshotLifecycleNode(node: TaskLifecycleNode): TaskLifecycleNode {
  return Object.freeze({
    id: node.id,
    goal: node.goal,
    depth: node.depth,
    status: node.status,
    attempts: node.attempts,
    childIds: Object.freeze(Array.isArray(node.childIds) ? [...node.childIds] : []),
    ...(node.parentId !== undefined ? { parentId: node.parentId } : {}),
    ...(node.assignee !== undefined ? { assignee: node.assignee } : {}),
    ...(node.output !== undefined ? { output: deepFreeze(structuredClone(node.output)) } : {}),
    ...(node.evidence !== undefined ? { evidence: node.evidence } : {}),
    ...(node.certificateKind !== undefined ? { certificateKind: node.certificateKind } : {}),
    ...(node.recalled !== undefined ? { recalled: node.recalled } : {}),
    ...(node.producer !== undefined ? {
      producer: Object.freeze({
        id: node.producer.id,
        lineage: Object.freeze(Array.isArray(node.producer.lineage) ? [...node.producer.lineage] : []),
      }),
    } : {}),
    ...(node.fanOut !== undefined ? { fanOut: deepFreeze(copyFanOutMetadata(node.fanOut)) } : {}),
  });
}

function copyFanOutMetadata(metadata: FanOutChildMetadata): FanOutChildMetadata {
  return {
    independent: metadata.independent,
    scope: [...metadata.scope],
    ...(metadata.resources !== undefined ? {
      resources: {
        units: metadata.resources.units,
        ...(metadata.resources.keys !== undefined ? { keys: [...metadata.resources.keys] } : {}),
      },
    } : {}),
    ...(metadata.deadlineAt !== undefined ? { deadlineAt: metadata.deadlineAt } : {}),
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

class HookTimeoutError extends Error {}

async function invokeWithTimeout(hook: OrganHook, context: OrganHookContext): Promise<OrganHookResult | void> {
  const timeoutMs = hook.budget?.timeoutMs;
  if (timeoutMs === undefined) return hook.invoke(context) as Promise<OrganHookResult | void> | OrganHookResult | void;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(hook.invoke(context) as Promise<OrganHookResult | void> | OrganHookResult | void),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new HookTimeoutError(`hook timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function normalizeEffects(hook: OrganHook, result: OrganHookResult | void): readonly OrganHookEffect[] {
  if (result === undefined) {
    if (hook.mode === "gate") throw new TypeError("gate hook must return exactly one gate effect");
    return [];
  }
  if (!Array.isArray(result.effects)) throw new TypeError("hook result must contain an effects array");
  const effects = (result.effects as readonly unknown[]).map(normalizeEffect);
  for (const effect of effects) {
    if (hook.mode === "observe" && effect.kind !== "evidence") {
      throw new TypeError(`observe hook returned illegal ${effect.kind} effect`);
    }
    if (hook.mode === "advise" && effect.kind === "gate") {
      throw new TypeError("advise hook returned illegal gate effect");
    }
  }
  if (hook.mode === "gate" && effects.filter((effect) => effect.kind === "gate").length !== 1) {
    throw new TypeError("gate hook must return exactly one gate effect");
  }
  return effects;
}

function normalizeEffect(effect: unknown): OrganHookEffect {
  if (effect === null || typeof effect !== "object") throw new TypeError("hook effects must be objects");
  const value = effect as Record<string, unknown>;
  if (value.kind === "evidence" && typeof value.evidence === "string") {
    return { kind: "evidence", evidence: value.evidence };
  }
  if (value.kind === "advice" && typeof value.message === "string") {
    return { kind: "advice", message: value.message };
  }
  if (
    value.kind === "gate"
    && (value.decision === "allow" || value.decision === "deny")
    && typeof value.evidence === "string"
  ) {
    return { kind: "gate", decision: value.decision, evidence: value.evidence };
  }
  throw new TypeError(`invalid hook effect: ${String(value.kind ?? "missing kind")}`);
}

function evidenceOfEffects(effects: readonly OrganHookEffect[]): string {
  return effects.map((effect) => effect.kind === "advice" ? effect.message : effect.evidence).join("\n");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// --- Pure pre-solve fan-out policy ---------------------------------------------------------------

export interface FanOutResourceRequest {
  readonly units: number;
  readonly keys?: readonly string[];
}

export interface FanOutChildMetadata {
  /** Explicit independence is required for parallel dispatch. */
  readonly independent: boolean;
  /** Files, resources, or logical domains this child may affect. */
  readonly scope: readonly string[];
  readonly resources?: FanOutResourceRequest;
  readonly deadlineAt?: number;
}

export interface FanOutChild extends FanOutChildMetadata {
  readonly goal: string;
  readonly assignee?: string;
}

export interface FanOutProposal {
  readonly children: readonly FanOutChild[];
  readonly reason?: string;
}

export interface FanOutResourceBudget {
  readonly maxUnits?: number;
}

export interface FanOutDeadlinePolicy {
  readonly at?: number;
  readonly minRemainingMs: number;
}

export interface FanOutPolicy {
  readonly version: typeof FAN_OUT_POLICY_CONTRACT_VERSION;
  readonly maxDepth: number;
  readonly maxChildren: number;
  readonly maxConcurrency: number;
  readonly requireIndependent: boolean;
  readonly requireDisjointScopes: boolean;
  readonly resourceBudget: FanOutResourceBudget;
  readonly deadline: FanOutDeadlinePolicy;
}

export interface FanOutPolicyOverrides {
  readonly maxDepth?: number;
  readonly maxChildren?: number;
  readonly maxConcurrency?: number;
  readonly requireIndependent?: boolean;
  readonly requireDisjointScopes?: boolean;
  readonly resourceBudget?: FanOutResourceBudget;
  readonly deadline?: {
    readonly at?: number;
    readonly minRemainingMs?: number;
  };
}

export const DEFAULT_FAN_OUT_POLICY: FanOutPolicy = Object.freeze({
  version: FAN_OUT_POLICY_CONTRACT_VERSION,
  maxDepth: 1,
  maxChildren: 4,
  maxConcurrency: 4,
  requireIndependent: true,
  requireDisjointScopes: true,
  resourceBudget: Object.freeze({}),
  deadline: Object.freeze({ minRemainingMs: 0 }),
});

export function resolveFanOutPolicy(overrides: FanOutPolicyOverrides = {}): FanOutPolicy {
  const maxUnits = overrides.resourceBudget?.maxUnits;
  const deadlineAt = overrides.deadline?.at;
  const minRemainingMs = overrides.deadline?.minRemainingMs;
  return {
    version: FAN_OUT_POLICY_CONTRACT_VERSION,
    maxDepth: boundedInteger(overrides.maxDepth, DEFAULT_FAN_OUT_POLICY.maxDepth, 0),
    maxChildren: boundedInteger(overrides.maxChildren, DEFAULT_FAN_OUT_POLICY.maxChildren, 1),
    maxConcurrency: boundedInteger(overrides.maxConcurrency, DEFAULT_FAN_OUT_POLICY.maxConcurrency, 1),
    requireIndependent: overrides.requireIndependent ?? DEFAULT_FAN_OUT_POLICY.requireIndependent,
    requireDisjointScopes: overrides.requireDisjointScopes ?? DEFAULT_FAN_OUT_POLICY.requireDisjointScopes,
    resourceBudget: {
      ...(maxUnits !== undefined ? { maxUnits: finiteNonNegative(maxUnits, 0) } : {}),
    },
    deadline: {
      minRemainingMs: minRemainingMs === undefined
        ? DEFAULT_FAN_OUT_POLICY.deadline.minRemainingMs
        : finiteNonNegative(minRemainingMs, 0),
      ...(deadlineAt !== undefined ? { at: Number.isFinite(deadlineAt) ? deadlineAt : 0 } : {}),
    },
  };
}

export type FanOutDecision =
  | {
    readonly kind: "solve";
    readonly reason: "depth-limit" | "deadline" | "insufficient-children" | "resource-budget";
    readonly proposedChildren: number;
  }
  | {
    readonly kind: "fan-out";
    readonly reason: "accepted" | "bounded";
    readonly children: readonly FanOutChild[];
    readonly concurrency: number;
    readonly parallel: boolean;
    readonly proposedChildren: number;
    readonly rejectedChildren: number;
  };

export interface DecideFanOutInput {
  readonly depth: number;
  readonly proposal: FanOutProposal;
  readonly policy?: FanOutPolicy | FanOutPolicyOverrides;
  readonly now?: number;
  readonly availableResourceUnits?: number;
}

/** Deterministically bounds a proposal and computes safe sibling concurrency without executing any work. */
export function decideFanOut(input: DecideFanOutInput): FanOutDecision {
  const policy = resolveFanOutPolicy(input.policy ?? {});
  const proposedChildren = input.proposal.children.length;
  if (input.depth >= policy.maxDepth) return { kind: "solve", reason: "depth-limit", proposedChildren };

  // No ambient clock: a configured deadline cannot be evaluated truthfully, so refuse fan-out.
  const hasClock = input.now !== undefined && Number.isFinite(input.now);
  if (policy.deadline.at !== undefined && !hasClock) {
    return { kind: "solve", reason: "deadline", proposedChildren };
  }
  const now = hasClock ? input.now! : 0;
  if (policy.deadline.at !== undefined && now + policy.deadline.minRemainingMs >= policy.deadline.at) {
    return { kind: "solve", reason: "deadline", proposedChildren };
  }

  const availableResourceUnits = input.availableResourceUnits === undefined
    ? undefined
    : finiteNonNegative(input.availableResourceUnits, 0);
  const maxResourceUnits = minimumDefined(policy.resourceBudget.maxUnits, availableResourceUnits);
  const accepted: FanOutChild[] = [];
  let consumedUnits = 0;
  let resourceRejected = false;
  for (const child of input.proposal.children) {
    if (accepted.length >= policy.maxChildren) break;
    if (
      child.deadlineAt !== undefined &&
      (!hasClock || !Number.isFinite(child.deadlineAt) || now >= child.deadlineAt)
    ) continue;
    const units = finiteNonNegative(child.resources?.units ?? 0, 0);
    if (maxResourceUnits !== undefined && consumedUnits + units > maxResourceUnits) {
      resourceRejected = true;
      continue;
    }
    accepted.push(copyFanOutChild(child));
    consumedUnits += units;
  }

  if (accepted.length < 2) {
    return {
      kind: "solve",
      reason: resourceRejected ? "resource-budget" : "insufficient-children",
      proposedChildren,
    };
  }

  const independent = !policy.requireIndependent || accepted.every((child) => child.independent);
  const disjoint = !policy.requireDisjointScopes || fanOutScopesAreDisjoint(accepted);
  const parallel = independent && disjoint;
  const concurrency = parallel ? Math.min(policy.maxConcurrency, accepted.length) : 1;
  const rejectedChildren = proposedChildren - accepted.length;
  return {
    kind: "fan-out",
    reason: rejectedChildren > 0 ? "bounded" : "accepted",
    children: accepted,
    concurrency,
    parallel,
    proposedChildren,
    rejectedChildren,
  };
}

export function fanOutScopesAreDisjoint(children: readonly FanOutChildMetadata[]): boolean {
  const claimed: string[] = [];
  for (const child of children) {
    const scope = child.scope
      .filter((part): part is string => typeof part === "string")
      .map(normalizeFanOutScope)
      .filter(Boolean);
    if (scope.length === 0) return false;
    for (const part of new Set(scope)) {
      if (claimed.some((prior) => fanOutScopesOverlap(prior, part))) return false;
      claimed.push(part);
    }
  }
  return true;
}

function normalizeFanOutScope(value: string): string {
  return value.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function fanOutScopesOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export interface PreSolveFanOutContext {
  readonly runId: string;
  readonly treeId: string;
  readonly node: TaskLifecycleNode;
  readonly policy: FanOutPolicy;
  /** `runVerifiedTaskTree`'s port signal: it aborts when its `signal` aborts or a `solve`, `certify`, `decompose`, `replan` or `reorganize` throws; a throwing `fanOut.decide`, or the `decompose` it asked for, only skips the fan-out. */
  readonly signal?: AbortSignal;
}

export type PreSolveFanOutDecision =
  | { readonly kind: "fan-out"; readonly reason?: string }
  | { readonly kind: "solve"; readonly reason?: string };

export type PreSolveFanOutDecider = (
  context: PreSolveFanOutContext,
) => PreSolveFanOutDecision | Promise<PreSolveFanOutDecision>;

export interface TaskTreeFanOutOptions {
  readonly decide: PreSolveFanOutDecider;
  readonly policy?: FanOutPolicyOverrides;
  readonly availableResourceUnits?: number;
  readonly now?: () => number;
}

function copyFanOutChild(child: FanOutChild): FanOutChild {
  return {
    goal: child.goal,
    independent: child.independent,
    scope: [...child.scope],
    ...(child.assignee !== undefined ? { assignee: child.assignee } : {}),
    ...(child.resources !== undefined ? {
      resources: {
        units: child.resources.units,
        ...(child.resources.keys !== undefined ? { keys: [...child.resources.keys] } : {}),
      },
    } : {}),
    ...(child.deadlineAt !== undefined ? { deadlineAt: child.deadlineAt } : {}),
  };
}

function boundedInteger(value: number | undefined, fallback: number, minimum: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(minimum, Math.floor(value));
}

function finiteNonNegative(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : fallback;
}

function minimumDefined(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.min(left, right);
}
