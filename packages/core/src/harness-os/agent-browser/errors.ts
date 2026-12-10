/**
 * Typed error codes for the agent browser session contract. These are the
 * STRUCTURAL failures (bad input, unknown session, illegal lifecycle) - a vendor
 * adapter MUST reject the same operations with the same codes so callers can
 * branch on `error.code` regardless of provider.
 *
 * Governance is NOT modeled as an error here: a risky navigate/act that fails the
 * approval gate returns a `blocked` outcome plus an `approval.required` event (a
 * renderable, fail-closed state), never a throw. Throws are reserved for the
 * structural codes below.
 *
 * @module harness-os/agent-browser/errors
 */

import type { JsonObject } from "../../types.js";

/** Stable error codes for every precondition/lifecycle failure. */
export type AgentBrowserErrorCode =
  | "invalid_input"
  | "session_not_found"
  | "session_already_exists"
  | "session_not_open"
  | "session_already_closed"
  | "browser_busy" // another logical session owns the shared browser during human takeover
  | "observation_suspended" // an agent op was refused because a credential-takeover window is active (12C.4)
  | "takeover_active" // startTakeover called while a takeover is already active
  | "takeover_not_active" // endTakeover called with no active takeover
  | "browser_unavailable"; // no real browser driver is configured (fail-closed default)

/** Error thrown by every structural guard; carries a stable {@link AgentBrowserErrorCode}. */
export class AgentBrowserError extends Error {
  readonly code: AgentBrowserErrorCode;
  readonly details?: JsonObject;

  constructor(code: AgentBrowserErrorCode, message: string, details?: JsonObject) {
    super(message);
    this.name = "AgentBrowserError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/** Type guard for {@link AgentBrowserError}. */
export function isAgentBrowserError(value: unknown): value is AgentBrowserError {
  return value instanceof AgentBrowserError;
}
