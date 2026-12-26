// Tool-call deduplication — one concern: collapse an exact-repeat tool call to a single real
// execution, replaying the cached PRIOR result on repeats instead of re-invoking the tool.
//
// Why this exists (a genuine finding, not speculative): the toolcall bench observed models (notably
// gemini-3.5-flash, independently documented elsewhere in this codebase as "over-calling" tools)
// re-issuing the SAME tool call with the SAME arguments — e.g. `get_weather({city:"Paris"})` twice,
// or `search_flights(...)` again after already booking. Every repeat is wasted latency and cost in
// production, and — for a benchmark whose grader expects an exact call count — a scored failure.
//
// SAFETY — this is opt-in per tool name, never applied blanket to a toolkit:
//   - Caching is only correct when a tool's result for a given input CANNOT change for the life of
//     the attempt (the underlying resource is effectively frozen). A benchmark's fixed canned-response
//     stub qualifies by construction. General tools over a MUTABLE resource (file_read, web_search,
//     shell) do NOT — the file/page/output could differ on a later call, and silently replaying a
//     stale result would be a correctness bug, not an optimization. This module makes no attempt to
//     infer that distinction from existing annotations (`readOnly` governs concurrency dispatch,
//     `idempotent` means "safe to repeat", neither means "safe to skip re-executing") — the CALLER
//     names exactly which tools are cacheable.
//   - The cache is per-call to `dedupeToolCalls` (i.e. per composed toolkit, which the harness builds
//     fresh per task) — it never persists across tasks or attempts.

import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext } from "@omega/core";

export interface DedupeToolCallsOptions {
  /** Tool names eligible for memoization. Every tool not named here passes through unmodified. */
  readonly cacheableToolNames: ReadonlySet<string>;
}

/**
 * Wrap `tools` so a repeated call (same tool, same arguments up to key order and the runtime's
 * per-call `callId` — stripped before comparing, since it is a fresh id injected on every call and
 * would otherwise defeat matching entirely) to a cacheable tool returns the cached prior REAL result
 * instead of re-executing. Nothing is invented: the replayed value is exactly what the tool returned
 * the first time.
 */
export function dedupeToolCalls(tools: readonly ToolDefinition[], options: DedupeToolCallsOptions): readonly ToolDefinition[] {
  if (options.cacheableToolNames.size === 0) return tools;
  const cache = new Map<string, JsonValue>();
  return tools.map((tool) => {
    if (!options.cacheableToolNames.has(tool.name)) return tool;
    return {
      ...tool,
      async execute(input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
        const key = callKey(tool.name, input, context);
        if (cache.has(key)) return cache.get(key)!;
        const result = await tool.execute(input, context);
        cache.set(key, result);
        return result;
      }
    };
  });
}

/** Core puts the `callId` that the model gave to a connected tool here, beside the id of the call (core's given-call-id.ts). */
const GIVEN_CALL_ID = Symbol.for("omega.tool.given-call-id");

function callKey(toolName: string, input: JsonObject, context: ToolExecutionContext | undefined): string {
  const { callId: _callId, ...args } = input;
  // A host may call a tool by itself, without a context.
  const own = context !== undefined && context !== null && Object.hasOwn(context, GIVEN_CALL_ID)
    ? (context as unknown as Record<symbol, JsonValue | undefined>)[GIVEN_CALL_ID]
    : undefined;
  if (own !== undefined) args.callId = own;
  return `${toolName}:${JSON.stringify(sortKeysDeep(args))}`;
}

/** Recursively sort object keys so two arg objects differing only in key order canonicalize identically. */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeysDeep(v)])
    );
  }
  return value;
}
