// The guarded calls an approval lists (an Omega Agents suspension carries them in `input.requests`), and the per-call
// decision a person's checkboxes make. Pure; every field is read as an own field.

export interface ApprovalCall { readonly callId: string; readonly toolName: string; readonly arguments: unknown }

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
    calls.push({ callId, toolName, arguments: Object.hasOwn(item, "arguments") ? (item as { arguments: unknown }).arguments : undefined });
  }
  return calls;
}

/** One boolean per call, or undefined when every call is checked (the request is then today's plain approve). */
export function callsDecision(calls: readonly ApprovalCall[], checked: ReadonlySet<string>): Record<string, boolean> | undefined {
  if (calls.every((call) => checked.has(call.callId))) return undefined;
  return Object.fromEntries(calls.map((call) => [call.callId, checked.has(call.callId)]));
}
