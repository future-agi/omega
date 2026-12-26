// The meta column of a step row (STUDIO-10X §6.4 item 3): one concern, pure. A tool step reads as its call with its
// arguments ("lookup_order(message: "My order A-1001 never arrived")"); an agent step as the models it called and the
// tokens its calls reported ("gemini-3.5-flash · 209 tok", the step's own figure from the run totals). The column may
// shorten a long argument, because the full call is one hover away (its title) and in full at the Steps level.

import { STUDIO_TESTS_REVIEWER_ID, type StudioNodeCall, type StudioNodeToolCall } from "@omega/studio-protocol/client";
import type { TurnStepTotals } from "../run/run-totals.js";

const SHORT = 36;

function short(text: string): string {
  const flat = text.replace(/\s+/g, " ");
  return flat.length <= SHORT ? flat : `${flat.slice(0, SHORT - 1)}…`;
}

function argText(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}

/** The first part of arguments that were too long to be kept whole, with how long they were: `{"body": "… 37,856 characters`. */
export function cutArguments(value: StudioNodeToolCall["arguments"] | undefined): string | undefined {
  if (value === null || value === undefined || !Object.hasOwn(value, "studioTruncated") || value.studioTruncated !== true || typeof value.preview !== "string") return undefined;
  return `${value.preview}… ${typeof value.characters === "number" ? `${value.characters.toLocaleString("en-US")} characters` : ""}`.trim();
}

/** `name(key: value, …)` in full (the title) and shortened (the column). */
export function toolCallText(call: Pick<StudioNodeToolCall, "toolName" | "arguments">): { readonly full: string; readonly short: string } {
  const cut = cutArguments(call.arguments);
  if (cut !== undefined) return { full: `${call.toolName}(${cut})`, short: `${call.toolName}(${short(cut)})` };
  const entries = Object.entries(call.arguments ?? {});
  const full = `${call.toolName}(${entries.map(([key, value]) => `${key}: ${argText(value)}`).join(", ")})`;
  const shortened = `${call.toolName}(${entries.map(([key, value]) => `${key}: ${short(argText(value))}`).join(", ")})`;
  return { full, short: shortened };
}

export interface RowMeta {
  readonly text: string;
  readonly title: string;
}

/** The meta of a step's row from the calls of that run of it; undefined when it has none to say. */
export function rowMeta(nodeKind: string, calls: readonly StudioNodeCall[] | undefined, totals: TurnStepTotals | undefined): RowMeta | undefined {
  if (calls === undefined) return undefined;
  if (nodeKind === "tool") {
    const call = calls.find((item): item is Extract<StudioNodeCall, { kind: "tool" }> => item.kind === "tool")?.call;
    if (call === undefined) return undefined;
    const text = toolCallText(call);
    return call.arguments === null ? { text: call.toolName, title: call.toolName } : { text: text.short, title: text.full };
  }
  const models = [...new Set(calls.flatMap((item) => (item.kind === "model" && item.call.model !== "" ? [item.call.model] : [])))];
  if (models.length === 0) return undefined;
  const model = models.map((name) => name.replace(/^[a-z-]+:/, "")).join(", ");
  const reported = totals !== undefined && totals.tokens.reportedCalls > 0 ? ` · ${totals.tokens.total} tok` : "";
  return { text: `${model}${reported}`, title: `${models.join(", ")}${reported}` };
}

/** The tool calls a step's model made (by the person's decision or not), in the order they began. */
export function toolCallsOf(calls: readonly StudioNodeCall[] | undefined): readonly StudioNodeToolCall[] {
  return (calls ?? []).flatMap((item) => (item.kind === "tool" ? [item.call] : []));
}

/**
 * The tool calls of a step the tests approved (a test's run approves every tool call that asks first). A person's
 * approval has its own wait row; these have none, so the story shows them as a row of their own before the step.
 */
export function testApprovalsOf(calls: readonly StudioNodeCall[] | undefined): readonly StudioNodeToolCall[] {
  return toolCallsOf(calls).filter((call) => call.approval?.reviewerId === STUDIO_TESTS_REVIEWER_ID);
}
