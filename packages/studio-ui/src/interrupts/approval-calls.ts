// The guarded calls an approval lists (an Omega Agents suspension carries them in `input.requests`), and the per-call
// decision a person's checkboxes make. A call can ask a person instead (`ask`: a question and the schema of its answer): it
// is answered, never approved or denied, and the answers of one approval are one form. Pure; every field is read as an own field.

import type { StudioInterrupt } from "@omega/studio-protocol/client";

export interface ApprovalCall { readonly callId: string; readonly toolName: string; readonly arguments: unknown; readonly ask?: { readonly question: string; readonly schema: object } }

const own = (value: unknown, key: string): unknown => typeof value === "object" && value !== null && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;

export function approvalCalls(input: unknown): readonly ApprovalCall[] {
  if (input === null || typeof input !== "object" || Array.isArray(input) || !Object.hasOwn(input, "requests")) return [];
  const requests = (input as { requests: unknown }).requests;
  if (!Array.isArray(requests)) return [];
  const calls: ApprovalCall[] = [];
  for (const item of requests as unknown[]) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return [];
    if (!Object.hasOwn(item, "callId") || !Object.hasOwn(item, "toolName")) return [];
    const { callId, toolName } = item as { callId: unknown; toolName: unknown };
    if (typeof callId !== "string" || typeof toolName !== "string") return [];
    const question = own(own(item, "ask"), "question"), schema = own(own(item, "ask"), "schema");
    calls.push({ callId, toolName, arguments: own(item, "arguments"),
      ...(typeof schema === "object" && schema !== null && !Array.isArray(schema) ? { ask: { question: typeof question === "string" ? question : toolName, schema } } : {}) });
  }
  return calls;
}

/** One boolean per call, or undefined when every call is checked (the request is then today's plain approve). */
export function callsDecision(calls: readonly ApprovalCall[], checked: ReadonlySet<string>): Record<string, boolean> | undefined {
  if (calls.every((call) => checked.has(call.callId))) return undefined;
  return Object.fromEntries(calls.map((call) => [call.callId, checked.has(call.callId)]));
}

/** Whether an approval asks a person something beside, or instead of, its calls. */
export function asksQuestions(interrupt: Pick<StudioInterrupt, "kind" | "input">): boolean {
  return interrupt.kind === "approval" && approvalCalls(interrupt.input).some((call) => call.ask !== undefined);
}

/** An approval's questions as one wait: its answer holds one answer per asking call, by call id, as the server takes them. */
export function questionsAsWait(interrupt: StudioInterrupt): StudioInterrupt {
  const asking = approvalCalls(interrupt.input).flatMap(({ callId, ask }) => ask === undefined ? [] : [[callId, { ...ask.schema, title: ask.question }] as const]);
  const answerSchema = { type: "object", properties: Object.fromEntries(asking), required: asking.map(([callId]) => callId), additionalProperties: false };
  return { ...interrupt, kind: "wait", answerSchema: answerSchema as unknown as NonNullable<StudioInterrupt["answerSchema"]> };
}
