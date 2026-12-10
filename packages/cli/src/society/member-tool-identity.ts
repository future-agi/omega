import type { ToolCall, ToolResult } from "@omega/core";

/** Host plan/result correlation only: a result may be refused or replayed without physical execution. */
export interface MemberToolIdentity {
  readonly runId: string;
  readonly turn: number;
  readonly callIndex: number;
  readonly callId: string;
}

export interface MemberToolPlanContext {
  /** Legacy/custom runtimes may omit context; never invent a replacement run ID. */
  readonly runId?: string;
  readonly turn: number;
}

export interface MemberToolResultContext extends MemberToolPlanContext {
  readonly call: ToolCall;
}

function scoped(context: MemberToolPlanContext | undefined): context is MemberToolPlanContext & { readonly runId: string } {
  return typeof context?.runId === "string" && context.runId.length > 0
    && Number.isSafeInteger(context.turn) && context.turn >= 0;
}

/** Preserve actual Core callback coordinates; do not derive identity from callback counts or content. */
export function createMemberToolIdentityTracker() {
  let planned = new Map<ToolCall, MemberToolIdentity | undefined>();
  return {
    plan(calls: readonly ToolCall[], context: MemberToolPlanContext | undefined): void {
      planned = new Map();
      if (!scoped(context)) return;
      for (const [callIndex, call] of calls.entries()) {
        // The same object repeated within a plan cannot be uniquely matched by context.call.
        // Distinct call objects sharing a provider ID remain distinct entries.
        if (planned.has(call)) { planned.set(call, undefined); continue; }
        planned.set(call, Object.freeze({ runId: context.runId, turn: context.turn, callIndex, callId: call.id }));
      }
    },
    call(call: ToolCall): MemberToolIdentity | undefined {
      return planned.get(call);
    },
    result(result: ToolResult, context: MemberToolResultContext | undefined): MemberToolIdentity | undefined {
      if (!scoped(context) || context.call === undefined) return undefined;
      const identity = planned.get(context.call);
      return identity !== undefined && identity.runId === context.runId && identity.turn === context.turn
        && identity.callId === context.call.id && identity.callId === result.id ? identity : undefined;
    },
  };
}
