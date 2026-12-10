import { withOneKeyGatewayEvidence, type OneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";

/**
 * A physical one-key send failed without any response. No HTTP status or gateway code is invented:
 * the request may already have been applied. Neither same-provider retry nor configured failover
 * may replay it, including when a deadline wrapper replaces a transport's abort error.
 */
export class OneKeyGatewayOutcomeUnknownError extends Error {
  readonly name = "OneKeyGatewayOutcomeUnknownError";
  readonly outcome = "unknown" as const;
  readonly retry = "no-retry" as const;
  readonly replaySafe = false as const;
  declare readonly gatewayEvidence: OneKeyGatewayEvidence;

  constructor() {
    super("One-key gateway request outcome unknown: no response was received; check whether it was applied before retrying.");
    // Always fresh. A reused/frozen transport error must not contribute a prior attempt's identity,
    // dispatch claim, message, credential-bearing cause, or permission to replay.
    withOneKeyGatewayEvidence(this, Object.freeze({ dispatched: "unknown" as const }));
  }
}
