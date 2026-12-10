import { createHash } from "node:crypto";
import type { JsonObject, JsonValue, ToolCall } from "./types.js";

/** Stable identity format for memoized tool steps in the runtime journal. */
export const OMEGA_RUNTIME_TOOL_JOURNAL_STEP_PROTOCOL =
  "omega-runtime-tool-journal-step/v1" as const;

export interface RuntimeToolJournalStepIdentity {
  /** Content-addressed step id. The occurrence suffix distinguishes intentional repeated calls. */
  readonly stepId: string;
  /** SHA-256 of the protocol, exact tool name, and canonicalized arguments. */
  readonly fingerprint: string;
  /** One-based occurrence of this exact tool invocation in the logical run. */
  readonly occurrence: number;
  /** Stable journal input; provider-generated call ids are deliberately excluded. */
  readonly input: JsonObject;
  /** Stable diagnostic metadata stored with both the started and succeeded records. */
  readonly metadata: JsonObject;
}

/**
 * Assigns replay-safe identities in model-output order. Create one sequencer per logical runtime
 * run and seed it with committed checkpoint calls on a resumed invocation. Provider call ids are
 * intentionally ignored: several adapters emit positional ids such as `call_0` that reset on every
 * model response.
 */
export class RuntimeToolJournalSequencer {
  private readonly occurrences = new Map<string, number>();

  /** Restore allocated counts first, then consume any additional historical calls. */
  constructor(
    priorCalls: readonly ToolCall[] = [],
    priorOccurrences: readonly (readonly [string, number])[] = []
  ) {
    for (const [fingerprint, occurrence] of priorOccurrences) this.occurrences.set(fingerprint, occurrence);
    for (const call of priorCalls) this.identify(call);
  }

  /** Detached counts of actual allocations, captured before a pending turn is identified. */
  snapshotOccurrences(): [string, number][] {
    return [...this.occurrences];
  }

  identify(call: ToolCall): RuntimeToolJournalStepIdentity {
    const input: JsonObject = {
      protocol: OMEGA_RUNTIME_TOOL_JOURNAL_STEP_PROTOCOL,
      name: call.name,
      arguments: call.arguments
    };
    const fingerprint = createHash("sha256")
      .update(stableJson(input))
      .digest("hex");
    const occurrence = (this.occurrences.get(fingerprint) ?? 0) + 1;
    this.occurrences.set(fingerprint, occurrence);
    return {
      stepId: `tool-${fingerprint}-${occurrence}`,
      fingerprint,
      occurrence,
      input,
      metadata: {
        protocol: OMEGA_RUNTIME_TOOL_JOURNAL_STEP_PROTOCOL,
        fingerprint,
        occurrence
      }
    };
  }
}

function stableJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
