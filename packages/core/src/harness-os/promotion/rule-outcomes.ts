/**
 * harness-os/promotion/rule-outcomes.ts - the outcome constructors the built-in promotion rules share.
 *
 * Internal to the promotion kernel's rule modules (`rules.ts` and the rules split out of it); not
 * re-exported from the package.
 */

import type { JsonObject } from "../../types.js";
import type { PromotionPolicyViolationSeverity, PromotionRuleOutcome } from "./types.js";

/** The rule passed. */
export const PASS: PromotionRuleOutcome = { status: "pass", message: "ok" };

/** The rule does not apply to this decision. */
export const notApplicable = (message: string): PromotionRuleOutcome => ({ status: "not_applicable", message });

/** The rule failed with `severity`, optionally with structured `detail`. */
export const fail = (
  severity: PromotionPolicyViolationSeverity,
  message: string,
  detail?: JsonObject
): PromotionRuleOutcome => (detail !== undefined ? { status: "fail", severity, message, detail } : { status: "fail", severity, message });
