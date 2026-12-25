import { ownField, regExpTest } from "./own-fields.js";
import type {
  OmegaCommandRiskLevel,
  OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

const LEVELS: readonly unknown[] = ["low", "moderate", "high", "critical"];

/** The highest risk that needs no approval, and what the reason of a held line adds when the policy's value is no level. */
export interface CommandRiskLimit {
  readonly level: OmegaCommandRiskLevel;
  readonly note: string;
}

/**
 * The policy's `autoApproveMaxRisk`: `"moderate"` when it is not set. A value that is no level (`"medium"`, `"High"`, a
 * number) counts as `"low"`, the strictest one: compared as it is, no risk would be above it.
 */
export function commandRiskLimit(
  policy: OmegaWorkerCommandApprovalPolicy | undefined,
): CommandRiskLimit {
  const value: unknown = policy === undefined ? undefined : ownField(policy, "autoApproveMaxRisk");
  if (value === undefined || value === null) return { level: "moderate", note: "" };
  if (LEVELS.includes(value)) return { level: value as OmegaCommandRiskLevel, note: "" };
  // The value may come from a file of the project, so only a plain word is repeated.
  const shown =
    typeof value === "string" && regExpTest(/^[\w .-]{1,40}$/u, value) ? `"${value}"` : "a value";
  return {
    level: "low",
    note: ` (autoApproveMaxRisk is ${shown}, which is no level: use "low", "moderate", "high" or "critical")`,
  };
}
