import { ownField } from "./own-fields.js";
import type { ToolRegistry } from "./tools.js";
import type { Message, ModelToolSchema, ToolDefinition, ToolName, ToolResult } from "./types.js";

/** Why the run omitted a tool: its predicate did not offer it, or its schema was absent. */
export type ToolWithdrawalReason = "unavailable" | "removed";

/** A tool transitioning from offered to withheld. */
export interface ToolWithdrawal {
  readonly name: ToolName;
  readonly reason: ToolWithdrawalReason;
}

/** Resolve one turn's offers and refusals, checking each tool name once in schema order. */
export async function resolveToolAvailability(
  schemas: readonly ModelToolSchema[],
  defs: (name: ToolName) => ToolDefinition | undefined,
  prevOffered: ReadonlySet<ToolName>,
  ctx: {
    runId: string;
    agentId: string;
    turn: number;
    withdrawn: ReadonlyMap<ToolName, ToolWithdrawalReason>;
    exempt?: ReadonlySet<ToolName>;
    onPredicateError?: (tool: ToolName, error: unknown) => void | Promise<void>;
  }
): Promise<{
  offered: ModelToolSchema[];
  predicateNames: ReadonlySet<ToolName>;
  withheld: Map<ToolName, ToolWithdrawalReason>;
  withdrawn: ToolWithdrawal[];
  restored: ToolName[];
  checkNestedAvailability: (tool: ToolDefinition) => true | Promise<boolean>;
}> {
  const runId = ownField(ctx, "runId")!;
  const agentId = ownField(ctx, "agentId")!;
  const turn = ownField(ctx, "turn")!;
  const previouslyWithdrawn = ownField(ctx, "withdrawn")!;
  const exempt = ownField(ctx, "exempt");
  const onPredicateError = ownField(ctx, "onPredicateError");
  const present = new Set<ToolName>();
  const offered: ModelToolSchema[] = [];
  const predicateNames = new Set<ToolName>();
  const withheld = new Map<ToolName, ToolWithdrawalReason>();
  const withdrawn: ToolWithdrawal[] = [];
  const restored: ToolName[] = [];
  const nestedDecisions = new WeakMap<ToolDefinition, true | Promise<boolean>>();

  async function onFailure(name: ToolName, error: unknown): Promise<false> {
    try {
      await onPredicateError?.(name, error);
    } catch {
      // A reporting failure does not change the availability decision.
    }
    return false;
  }

  async function checkPredicate(name: ToolName, predicate: NonNullable<ToolDefinition["isAvailable"]>): Promise<boolean> {
    try {
      return await predicate(Object.freeze({ runId, agentId, turn })) === true;
    } catch (error) {
      return onFailure(name, error);
    }
  }

  function evaluate(name: ToolName, def: ToolDefinition | undefined, trackOffer = false): true | Promise<boolean> {
    try {
      if (def === undefined || !Object.hasOwn(def, "isAvailable")) return true;
      if (trackOffer) predicateNames.add(name);
      const predicate = ownField(def, "isAvailable");
      return typeof predicate === "function" ? checkPredicate(name, predicate) : true;
    } catch (error) {
      return onFailure(name, error);
    }
  }

  function checkNestedAvailability(tool: ToolDefinition): true | Promise<boolean> {
    const existing = nestedDecisions.get(tool);
    if (existing !== undefined) return existing;
    // Share pending decisions across parallel steps without adding nested-only names to model offers or notices.
    const decision = evaluate(tool.name, tool);
    nestedDecisions.set(tool, decision);
    return decision;
  }

  for (const schema of schemas) {
    const name = ownField(schema, "name")!;
    const firstEntry = !present.has(name);
    present.add(name);
    if (firstEntry && !exempt?.has(name)) {
      const def = defs(name);
      const decision = evaluate(name, def, true);
      const available = decision === true || await decision;
      if (!available) withheld.set(name, "unavailable");
      if (def !== undefined) nestedDecisions.set(def, available ? true : decision);
    }
    if (!withheld.has(name)) {
      offered.push(schema);
      if (firstEntry && previouslyWithdrawn.has(name)) restored.push(name);
    }
  }

  // Emit withdrawals in the prior offer order, including names without a current schema.
  for (const name of prevOffered) {
    if (!present.has(name) && !exempt?.has(name)) withheld.set(name, "removed");
    const reason = withheld.get(name);
    if (reason !== undefined && !previouslyWithdrawn.has(name)) withdrawn.push({ name, reason });
  }
  for (const name of previouslyWithdrawn.keys()) {
    if (!present.has(name) && !exempt?.has(name)) withheld.set(name, "removed");
  }
  return { offered, predicateNames, withheld, withdrawn, restored, checkNestedAvailability };
}

/** Format one turn's withdrawal and restoration lines, or omit the notice if neither occurred. */
export function toolWithdrawalNotice(entries: { withdrawn: readonly ToolWithdrawal[]; restored: readonly ToolName[] }): string | undefined {
  const lines = entries.withdrawn.map(({ name, reason }) =>
    `Tool ${name} is no longer available (${reason}); it has been removed from your tools. Do not call it.`);
  for (const name of entries.restored) lines.push(`Tool ${name} is available again.`);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** Return the refusal for a call to a tool withheld for the turn. */
export function withdrawnToolResult(
  call: { id: string; name: string }, reason: ToolWithdrawalReason
): ToolResult & { ok: false; error: string } {
  const id = ownField(call, "id")!;
  const name = ownField(call, "name")!;
  const error = "tool withdrawn";
  return { id, name, ok: false, content: { error, tool: name, reason }, error, metadata: { toolWithdrawn: true } };
}

/**
 * Drop absent names that may be missing; keep other names so the registry can report unknown tools.
 * If a nonempty list becomes empty, use zero schemas directly: `registry.schemas([])` lists all tools.
 */
export function presentToolNames(
  registry: ToolRegistry,
  names: readonly ToolName[] | undefined,
  mayBeMissing: ReadonlySet<ToolName>
): readonly ToolName[] | undefined {
  if (!names?.length || mayBeMissing.size === 0) return names;
  return names.filter((name) => !mayBeMissing.has(name) || registry.get(name) !== undefined);
}

const CHECKPOINT_OFFERED_KEY = "omegaRuntimeToolAvailabilityOffered";
const MAX_CHECKPOINT_TOOL_NAMES = 1024;
const MAX_CHECKPOINT_TOOL_NAME_LENGTH = 256;

function checkpointToolName(value: unknown, exempt?: ReadonlySet<ToolName>): value is ToolName {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_CHECKPOINT_TOOL_NAME_LENGTH && !exempt?.has(value);
}

function ownCheckpointData(value: unknown, key: PropertyKey): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function checkpointToolListLength(value: readonly unknown[]): number {
  const length = ownCheckpointData(value, "length");
  return typeof length === "number" && Number.isSafeInteger(length) && length >= 0 ? Math.min(length, MAX_CHECKPOINT_TOOL_NAMES) : 0;
}

/** Record the offer set on the pending assistant checkpoint, separate from the live transcript. */
export function checkpointToolAvailabilityOffers(
  messages: readonly Message[], names: Iterable<ToolName>, exempt: ReadonlySet<ToolName>
): Message[] {
  const assistant = messages.at(-1);
  if (assistant?.role !== "assistant") return [...messages];
  const offered = new Set<ToolName>();
  for (const name of names) {
    if (checkpointToolName(name, exempt)) offered.add(name);
    if (offered.size === MAX_CHECKPOINT_TOOL_NAMES) break;
  }
  return [
    ...messages.slice(0, -1),
    { ...assistant, metadata: { ...assistant.metadata, [CHECKPOINT_OFFERED_KEY]: [...offered] } }
  ];
}

function readCheckpointToolNames(value: unknown, exempt: ReadonlySet<ToolName>): Set<ToolName> | undefined {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
  const length = ownCheckpointData(value, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > MAX_CHECKPOINT_TOOL_NAMES) return undefined;
  const names = new Set<ToolName>();
  for (let i = 0; i < length; i += 1) {
    const name = ownCheckpointData(value, i);
    if (!checkpointToolName(name)) return undefined;
    if (!exempt.has(name)) names.add(name);
  }
  return names;
}

function toolAvailabilityCheckpointMetadata(messages: readonly Message[]): unknown {
  const assistant = messages.at(-1);
  return ownCheckpointData(assistant, "role") === "assistant" ? ownCheckpointData(assistant, "metadata") : undefined;
}

/** Infer prior offers from assistant calls when the transcript does not carry explicit offers. */
export function priorToolCallNames(
  messages: readonly Message[], exempt: ReadonlySet<ToolName>, evidence?: { pending: boolean }
): Set<ToolName> {
  const offered = new Set<ToolName>();
  if (!Array.isArray(messages)) return offered;
  for (let i = 0; i < messages.length; i += 1) {
    const message = ownCheckpointData(messages, i);
    if (ownCheckpointData(message, "role") !== "assistant") continue;
    const calls = ownCheckpointData(message, "toolCalls");
    if (!Array.isArray(calls)) continue;
    const results = new Map<string, unknown>();
    const needsResult = evidence !== undefined && !(evidence.pending && i === messages.length - 1);
    if (needsResult) {
      for (let k = i + 1; k < messages.length; k += 1) {
        const result = ownCheckpointData(messages, k);
        const role = ownCheckpointData(result, "role");
        if (role === "assistant" || role === "user") break;
        if (role !== "tool") continue;
        const id = ownCheckpointData(result, "toolCallId");
        const name = ownCheckpointData(result, "name");
        if (typeof id === "string" && (typeof name === "string" || name === undefined)) {
          results.set(JSON.stringify(name === undefined ? [id] : [id, name]), ownCheckpointData(result, "content"));
        }
      }
    }
    const limit = checkpointToolListLength(calls);
    for (let j = 0; j < limit; j += 1) {
      const call = ownCheckpointData(calls, j);
      const name = ownCheckpointData(call, "name");
      if (!checkpointToolName(name, exempt)) continue;
      if (needsResult) {
        const id = ownCheckpointData(call, "id");
        if (typeof id !== "string") continue;
        const content = results.get(JSON.stringify([id, name])) ?? results.get(JSON.stringify([id]));
        if (!resultSupportsPriorOffer(content, name)) continue;
      }
      offered.add(name);
      if (offered.size === MAX_CHECKPOINT_TOOL_NAMES) return offered;
    }
  }
  return offered;
}

function resultSupportsPriorOffer(content: unknown, name: string): boolean {
  // The runtime serializes these refusals without executing the named tool. Other tool errors
  // can come from an offered tool and do not disqualify the call as legacy replay evidence.
  return Array.isArray(content) || (typeof content === "string" &&
    content !== JSON.stringify({ ok: false, error: `Unknown tool: ${name}` }) && !content.startsWith(JSON.stringify({ ok: false, error: `Unknown tool: ${name}. Did you mean ` }).slice(0, -2)) &&
    !content.startsWith('{"error":"runtime tool allowlist denied",') &&
    !content.startsWith('{"error":"tool withdrawn",') &&
    !content.startsWith('{"ok":false,"error":"runtime tool call budget exhausted"') &&
    !content.startsWith('{"ok":false,"error":"not run:')
  );
}

/** Recover prior offers from a pending checkpoint, with tool calls as a best-effort legacy fallback. */
export function resumeToolAvailabilityOffers(messages: readonly Message[], exempt: ReadonlySet<ToolName>): Set<ToolName> {
  const metadata = toolAvailabilityCheckpointMetadata(messages);
  return readCheckpointToolNames(ownCheckpointData(metadata, CHECKPOINT_OFFERED_KEY), exempt) ?? priorToolCallNames(messages, exempt);
}

/** Carry availability state across approval checkpoints only for runs that use it. */
export function checkpointToolAvailabilityState(
  messages: Message[], latest: ReadonlySet<ToolName>, history: ReadonlySet<ToolName>,
  withdrawn: ReadonlyMap<ToolName, ToolWithdrawalReason>, exempt: ReadonlySet<ToolName>, carryOffers: boolean
): Message[] {
  if (!carryOffers && withdrawn.size === 0) return messages;
  const checkpoint = checkpointToolAvailabilityOffers(messages, latest, exempt);
  const assistant = checkpoint.at(-1);
  if (assistant?.role !== "assistant") return checkpoint;
  const carriedHistory: ToolName[] = [];
  for (const name of history) {
    if (checkpointToolName(name, exempt)) carriedHistory.push(name);
    if (carriedHistory.length === MAX_CHECKPOINT_TOOL_NAMES) break;
  }
  const carriedWithdrawn: [ToolName, ToolWithdrawalReason][] = [];
  for (const [name, reason] of withdrawn) {
    if (checkpointToolName(name, exempt)) carriedWithdrawn.push([name, reason]);
    if (carriedWithdrawn.length === MAX_CHECKPOINT_TOOL_NAMES) break;
  }
  checkpoint[checkpoint.length - 1] = {
    ...assistant,
    metadata: {
      ...assistant.metadata,
      omegaRuntimeToolAvailabilityHistory: carriedHistory,
      omegaRuntimeToolAvailabilityWithdrawn: carriedWithdrawn
    }
  };
  return checkpoint;
}

/** Read approval checkpoint state, keeping inferred legacy calls separate from explicit offer history. */
export function resumeToolAvailabilityState(
  messages: readonly Message[], exempt: ReadonlySet<ToolName>, legacyOffers: Set<ToolName>
): { latest: Set<ToolName>; history: Set<ToolName>; withdrawn: Map<ToolName, ToolWithdrawalReason>; hasCarriedOffers: boolean } {
  const metadata = toolAvailabilityCheckpointMetadata(messages);
  const latest = readCheckpointToolNames(ownCheckpointData(metadata, CHECKPOINT_OFFERED_KEY), exempt);
  const history = readCheckpointToolNames(ownCheckpointData(metadata, "omegaRuntimeToolAvailabilityHistory"), exempt) ?? new Set<ToolName>();
  for (const name of latest ?? []) history.add(name);
  const withdrawn = new Map<ToolName, ToolWithdrawalReason>();
  const entries = ownCheckpointData(metadata, "omegaRuntimeToolAvailabilityWithdrawn");
  if (Array.isArray(entries) && Object.getPrototypeOf(entries) === Array.prototype) {
    const limit = ownCheckpointData(entries, "length");
    if (typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0 && limit <= MAX_CHECKPOINT_TOOL_NAMES) {
      for (let i = 0; i < limit; i += 1) {
        const pair = ownCheckpointData(entries, i);
        const name = ownCheckpointData(pair, 0);
        const reason = ownCheckpointData(pair, 1);
        if (!Array.isArray(pair) || Object.getPrototypeOf(pair) !== Array.prototype || ownCheckpointData(pair, "length") !== 2 ||
          !checkpointToolName(name) || (reason !== "removed" && reason !== "unavailable")) {
          withdrawn.clear();
          break;
        }
        if (!exempt.has(name)) withdrawn.set(name, reason);
      }
    }
  }
  return { latest: latest ?? legacyOffers, history, withdrawn, hasCarriedOffers: latest !== undefined };
}
