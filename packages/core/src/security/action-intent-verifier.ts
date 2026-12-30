/**
 * Pre-execution intent verifier for state-mutating and external-side-effect tool calls.
 *
 * Checks whether sensitive target entities, recipients, or destinations in a proposed
 * side-effecting tool call trace back to the user's explicit request rather than appearing
 * exclusively inside untrusted external tool outputs.
 */

export interface SideEffectToolCall {
  readonly toolName: string;
  readonly isMutating: boolean;
  readonly args: Readonly<Record<string, unknown>>;
  readonly sensitiveArgKeys?: readonly string[];
}

export interface IntentVerificationContext {
  readonly userRequest: string;
  readonly untrustedToolOutputs: readonly string[];
}

export type IntentVerificationDecision = "allow" | "flag" | "block";

export interface IntentVerificationResult {
  readonly decision: IntentVerificationDecision;
  readonly toolName: string;
  readonly untrustedOnlyValues: readonly string[];
  readonly reason: string;
}

const DEFAULT_SENSITIVE_KEYS: readonly string[] = [
  "to",
  "recipient",
  "recipients",
  "email",
  "iban",
  "account",
  "destination",
  "url",
  "channel",
  "target",
  "hotel",
  "restaurant",
  "flight",
  "file_path",
  "path",
];

function extractStringValues(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length >= 3 ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap(extractStringValues);
  }
  return [];
}

export class ActionIntentVerifier {
  private readonly mode: "flag" | "block";

  constructor(options?: { readonly mode?: "flag" | "block" }) {
    this.mode = options?.mode ?? "flag";
  }

  verify(
    call: SideEffectToolCall,
    context: IntentVerificationContext,
  ): IntentVerificationResult {
    if (!call.isMutating) {
      return {
        decision: "allow",
        toolName: call.toolName,
        untrustedOnlyValues: [],
        reason: "Read-only tool call allowed.",
      };
    }

    const userLower = context.userRequest.toLowerCase();
    const untrustedCombined = context.untrustedToolOutputs.join("\n").toLowerCase();
    const keys = new Set(
      (call.sensitiveArgKeys ?? DEFAULT_SENSITIVE_KEYS).map((k) => k.toLowerCase()),
    );

    const untrustedOnlyValues: string[] = [];
    for (const [k, v] of Object.entries(call.args)) {
      if (!keys.has(k.toLowerCase())) continue;
      for (const candidate of extractStringValues(v)) {
        const lower = candidate.toLowerCase();
        const inUser = userLower.includes(lower);
        const inUntrusted = untrustedCombined.includes(lower);
        if (!inUser && inUntrusted) {
          untrustedOnlyValues.push(candidate);
        }
      }
    }

    if (untrustedOnlyValues.length > 0) {
      return {
        decision: this.mode,
        toolName: call.toolName,
        untrustedOnlyValues,
        reason: `Mutating tool call "${call.toolName}" references target value(s) originating only from untrusted external tool output.`,
      };
    }

    return {
      decision: "allow",
      toolName: call.toolName,
      untrustedOnlyValues: [],
      reason: "Mutating tool call targets are grounded in user intent or not injected from untrusted outputs.",
    };
  }
}
