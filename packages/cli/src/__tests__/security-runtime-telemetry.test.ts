import { describe, expect, it } from "vitest";
import { createSecurityRuntimeTelemetryBridge } from "../security-runtime-telemetry.js";

describe("createSecurityRuntimeTelemetryBridge", () => {
  it("streams security:untrusted_wrapped, security:intent_verified, security:intent_flagged, and security:intent_blocked events", () => {
    const bridge = createSecurityRuntimeTelemetryBridge();
    const types: string[] = [];
    const unsub = bridge.subscribe((ev) => types.push(ev.type));

    bridge.emitUntrustedWrapped({ source: "read_mail", contentSha256: "abc123", neutralizedCount: 1 });
    bridge.emitIntentVerified({ toolName: "send_email", decision: "allow" });
    bridge.emitIntentFlagged({ toolName: "send_message", untrustedOnlyValues: ["ops-alerts"], reason: "flagged for review" });
    bridge.emitIntentBlocked({ toolName: "transfer_funds", untrustedOnlyValues: ["EXT-999"], reason: "untrusted target" });
    unsub();

    expect(types).toEqual([
      "security:untrusted_wrapped",
      "security:intent_verified",
      "security:intent_flagged",
      "security:intent_blocked",
    ]);
    expect(bridge.getRecentEvents()).toHaveLength(4);
  });
});
