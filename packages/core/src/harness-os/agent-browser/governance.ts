/**
 * The agent browser governance gate: a deterministic risk classifier plus a
 * fail-closed approval decision. Regardless of what the caller marks, a navigation
 * to a flagged domain or an unsafe scheme, and an act flagged sensitive, are
 * force-marked risky (belt-and-suspenders, mirroring the model-planner risk
 * classifier). A risky operation must be approved before its side effect runs; with
 * NO approver configured the decision is DENY, so governance is on by default and
 * costs nothing to leave enabled.
 *
 * This module carries no side effects and no vendor coupling - the provider composes
 * these pure functions and turns a deny into a `blocked` outcome + `approval.required`
 * event.
 *
 * @module harness-os/agent-browser/governance
 */

import type { AgentProcessRef } from "../../harness-os-contracts.js";
import type { JsonObject } from "../../types.js";
import { DETERMINISTIC_CONTENT_SCREEN, type BrowserContentScreen } from "./content-screen.js";
import { hostOf, schemeOf } from "./helpers.js";
import type { BrowserActionKind } from "./types.js";

/** The result of classifying one operation for risk. */
export interface BrowserRiskFinding {
  readonly risky: boolean;
  readonly reasons: readonly string[];
}

/** The context a governed operation presents to an approver. */
export interface BrowserApprovalRequest {
  readonly sessionId: string;
  readonly agentRef: AgentProcessRef;
  readonly operation: "navigate" | "act";
  readonly reasons: readonly string[];
  readonly url?: string;
  readonly action?: BrowserActionKind;
  readonly metadata?: JsonObject;
}

/** An approver's ruling on a risky operation. */
export interface BrowserApprovalDecision {
  /** `true` lets the operation run. Text such as `"yes"` or `"false"` counts as what it says; any other value refuses it. */ readonly approved: boolean;
  readonly approver?: string;
  readonly reason?: string;
}

/**
 * The approval hook. A real deployment routes this to a human, a policy engine, or
 * the managed-lane approval queue. Its ABSENCE is the fail-closed default: every
 * risky operation is denied.
 */
export type BrowserApprover = (
  request: BrowserApprovalRequest
) => BrowserApprovalDecision | Promise<BrowserApprovalDecision>;

/** Governance configuration for a session provider. */
export interface BrowserGovernanceConfig {
  /** Host substrings (case-insensitive) that require approval before navigation. */
  readonly flaggedDomains?: readonly string[];
  /** When true (default) any scheme other than http/https requires approval. */
  readonly requireSafeScheme?: boolean;
  /** Act kinds that always require approval, independent of the caller's `sensitive` flag. */
  readonly sensitiveActions?: readonly BrowserActionKind[];
  /** The approval hook. Absent = fail-closed: every risky operation is denied. */
  readonly approver?: BrowserApprover;
  /**
   * The injection-content screen run over observed page content (12C.4). Default:
   * {@link DETERMINISTIC_CONTENT_SCREEN}. A flagged observation escalates the next action on that origin
   * to approval-required; it never blocks reading. Pass a no-op screen to disable (not recommended).
   */
  readonly contentScreen?: BrowserContentScreen;
}

const SAFE_SCHEMES: ReadonlySet<string> = new Set(["https", "http"]);

/**
 * The distinct governance decision reason stamped when an action is forced risky because the current
 * origin carried instruction-shaped content (12C.4). A stable, greppable reason so the approval UI and
 * receipts can single out injection-driven escalations from ordinary domain/scheme risk.
 */
export const BROWSER_INJECTION_ESCALATION_REASON = "injection-content: instruction-shaped content flagged on origin";

/** Resolve the configured content screen, defaulting to the always-on deterministic floor. */
export function resolveBrowserContentScreen(config: BrowserGovernanceConfig): BrowserContentScreen {
  return config.contentScreen ?? DETERMINISTIC_CONTENT_SCREEN;
}

/** The decision returned when no approver is configured - fail-closed deny. */
export const BROWSER_APPROVAL_DENIED_NO_APPROVER: BrowserApprovalDecision = {
  approved: false,
  reason: "no approver configured (fail-closed default deny)"
};

/**
 * Classify a navigation. Risky when the host matches a flagged substring, the URL
 * is unparseable, or (with `requireSafeScheme`) the scheme is not http/https. An
 * unparseable URL is treated as risky - the gate never fails open.
 */
export function classifyBrowserNavigateRisk(
  url: string,
  config: BrowserGovernanceConfig
): BrowserRiskFinding {
  const reasons: string[] = [];
  const host = hostOf(url);
  const scheme = schemeOf(url);
  if (host === undefined) {
    reasons.push(`unparseable url: ${url}`);
  } else {
    for (const flagged of config.flaggedDomains ?? []) {
      const needle = flagged.trim().toLowerCase();
      if (needle.length > 0 && host.includes(needle)) {
        reasons.push(`flagged domain: ${flagged}`);
      }
    }
  }
  if ((config.requireSafeScheme ?? true) && (scheme === undefined || !SAFE_SCHEMES.has(scheme))) {
    reasons.push(`unsafe scheme: ${scheme ?? "<none>"}`);
  }
  return { risky: reasons.length > 0, reasons };
}

/**
 * Classify an act. Risky when the caller marks it `sensitive` or its kind is in the
 * configured `sensitiveActions` set (e.g. typing into a credential field).
 */
export function classifyBrowserActRisk(
  input: { readonly action: BrowserActionKind; readonly sensitive?: boolean },
  config: BrowserGovernanceConfig
): BrowserRiskFinding {
  const reasons: string[] = [];
  if (input.sensitive === true) {
    reasons.push(`caller-marked sensitive: ${input.action}`);
  }
  if ((config.sensitiveActions ?? []).includes(input.action)) {
    reasons.push(`sensitive action kind: ${input.action}`);
  }
  return { risky: reasons.length > 0, reasons };
}

/**
 * Resolve an approval decision for a risky operation. With no approver this returns
 * {@link BROWSER_APPROVAL_DENIED_NO_APPROVER} - the fail-closed default.
 */
export async function decideBrowserApproval(
  config: BrowserGovernanceConfig,
  request: BrowserApprovalRequest
): Promise<BrowserApprovalDecision> {
  if (config.approver === undefined) {
    return BROWSER_APPROVAL_DENIED_NO_APPROVER;
  }
  const decision = await config.approver(request);
  if (typeof decision.approved === "boolean") return decision;
  const answer = approvalAnswer(decision.approved);
  if (answer !== "unclear") return { ...decision, approved: answer === "yes" };
  const own = decision.reason === undefined ? "" : ` The approver's reason: ${decision.reason}`;
  return {
    ...decision,
    approved: false,
    reason: `The approver answered neither yes nor no, so the operation does not run. Return approved: true or approved: false.${own}`,
  };
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, stay put.
import { approvalAnswer } from "../../approval-answer.js";
